import { prisma } from '../config/database';
import { HttpError } from '../middleware/error';
import { emitOrderStatus } from '../realtime';
import { logger } from '../utils/logger';
import { restorePoolCodes } from './pool.service';
import { refundOrder } from './order.service';

/**
 * ডেলিভারি ব্যর্থ হলে অর্ডার নিজে থেকে বাতিল হয় না — hold-এ যায়, টাকা কাটাই থাকে।
 * অ্যাডমিন দেখে হয় completed করে, নয় বাতিল করে; বাতিল করলেই টাকা ফেরত যায়।
 */

/** orders.hold_reason কলাম না থাকলে বানায় (বুট-টাইমে, idempotent)। */
export async function ensureHoldReasonColumn(): Promise<void> {
  await prisma.$executeRawUnsafe('ALTER TABLE orders ADD COLUMN IF NOT EXISTS hold_reason TEXT');
}

export async function holdReasonOf(orderId: number): Promise<string | null> {
  const [row] = await prisma.$queryRaw<{ hold_reason: string | null }[]>`
    SELECT hold_reason FROM orders WHERE id = ${orderId}`;
  return row?.hold_reason ?? null;
}

/** প্রোভাইডারের উত্তর থেকে পড়ার মতো কারণ। */
export function providerReason(data: any, fallback = 'Provider rejected the request.'): string {
  const text = data?.message ?? data?.error ?? data?.detail ?? data?.content;
  if (typeof text === 'string' && text.trim()) return text.trim();
  return data && Object.keys(data).length ? JSON.stringify(data) : fallback;
}

/**
 * চলমান অর্ডার hold-এ রাখে ও কারণ লিখে রাখে। শেষ হয়ে যাওয়া অর্ডার বদলায় না —
 * শুধু ভাগ করে পাঠানো অর্ডারের পরের ভাগ ব্যর্থ হলে evenCompleted দেওয়া হয়।
 */
export async function holdOrder(
  orderId: number,
  reason: unknown,
  { evenCompleted = false } = {},
): Promise<boolean> {
  const text = String(reason ?? '').trim().slice(0, 500) || 'No reason given.';
  const count = await prisma.$executeRaw`
    UPDATE orders SET status = 'hold', hold_reason = ${text}, updated_at = NOW()
     WHERE id = ${orderId}
       AND (status IN ('processing', 'autoprocessing') OR (${evenCompleted} AND status = 'completed'))`;
  if (count === 0) return false;
  logger.warn(`⏸️ Order ${orderId} on hold: ${text}`);
  await emitOrderStatus(orderId);
  return true;
}

const USED_CODE = /consumed|already.*(used|redeem)|invalid voucher/i;
// কাস্টমার/রিসেলারকে দেখানো যায় এমন কারণ; বাকিগুলো ভেতরের বার্তা।
const PUBLIC_REASON = /player\s*id|\buid\b|region/i;

/**
 * অ্যাডমিনের বাতিল: টাকা নেওয়া হয়ে থাকলে একবারই ফেরত দেয়, আর যে কোড কাস্টমার
 * পায়নি সেগুলো স্টকে ফেরায়। একসাথে দুবার চাপলে দ্বিতীয়টা 409 পায়।
 */
export async function cancelAndRefundOrder(orderId: number): Promise<{ refunded: number }> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { product: true } });
  if (!order) throw new HttpError(404, 'Order not found.');
  if (order.status === 'cancelled') throw new HttpError(409, 'This order is already cancelled.');

  const reason = await holdReasonOf(orderId);
  const delivered = order.status === 'completed';

  const refunded = await prisma.$transaction(async (tx) => {
    const { count } = await tx.order.updateMany({
      where: { id: orderId, status: order.status },
      data: {
        status: 'cancelled',
        ...(delivered ? {} : { voucherCode: reason && PUBLIC_REASON.test(reason) ? reason : null }),
      },
    });
    if (count === 0) throw new HttpError(409, 'This order has just changed. Reload and try again.');

    // টাকা সত্যিই নেওয়া হয়েছিল কিনা লেনদেনের খাতা থেকে দেখি, স্ট্যাটাস থেকে নয়।
    const trx = await tx.transaction.findMany({ where: { orderId }, select: { trxType: true } });
    const paid = trx.some((t) => t.trxType === 'credit') && !trx.some((t) => t.trxType === 'debit');
    if (!paid) return 0;
    await refundOrder(tx, order);
    return Number(order.amount);
  });

  await releaseCodes(orderId, { delivered, used: USED_CODE.test(reason ?? '') });
  if (order.product?.type === 'autolike' && order.variationId && !delivered && order.status !== 'pending') {
    await prisma.variation.update({
      where: { id: order.variationId },
      data: { stock: { increment: 1 } },
    });
  }

  logger.warn(`⚠️ Order ${orderId} cancelled by admin, refunded ৳${refunded}`);
  await emitOrderStatus(orderId);
  return { refunded };
}

async function releaseCodes(orderId: number, { delivered, used }: { delivered: boolean; used: boolean }) {
  if (delivered) {
    // কোড কাস্টমারের হাতে — স্টকে ফেরানো যাবে না, "আটকে থাকা কোড" তালিকাতেও নয়।
    await prisma.$executeRaw`
      UPDATE voucher_pool SET order_id = NULL, note = ${`Order #${orderId} (cancelled after delivery)`}
       WHERE order_id = ${orderId}`;
    return;
  }
  await restorePoolCodes(orderId);
  if (!used) {
    await prisma.autoVoucher.updateMany({
      where: { orderId },
      data: { status: 'available', orderId: null },
    });
  }
  // কম্বোর যে কোডগুলো সফল হয়েছে বা ফল অজানা, সেগুলো আবার বিক্রি করা যাবে না।
  const failed = await prisma.comboOrderItem.findMany({
    where: { orderId, status: 'failed', comboPackageVoucherId: { not: null } },
    select: { comboPackageVoucherId: true, responseContent: true },
  });
  await prisma.comboPackageVoucher.updateMany({
    where: {
      orderId,
      id: {
        in: failed
          .filter((i) => !USED_CODE.test(i.responseContent ?? ''))
          .map((i) => i.comboPackageVoucherId!),
      },
    },
    data: { status: 'available', orderId: null },
  });
}
