import { Router, type Request } from 'express';
import { prisma } from '../config/database';
import { env } from '../config/env';
import { asyncHandler } from '../middleware/error';
import { logger } from '../utils/logger';
import { verifyPayment } from '../providers/uddoktapay.provider';
import {
  isNetliPaySignature,
  verifyPayment as verifyNetliPayment,
} from '../providers/netlipay.provider';
import { completeOrder } from '../services/order.service';
import { completeDeposit } from '../services/deposit.service';
import { settleNetliPayment } from '../services/netlipay.service';
import { maybeFinalize } from '../services/combo-order.service';
import { holdOrder } from '../services/order-hold.service';
import { markPoolCodesInvalid } from '../services/pool.service';
import { comboItemUpdate } from '../services/notification.service';
import { emitOrderStatus } from '../realtime';
import { isTopupSignature } from '../utils/topupWebhook';

const router = Router();

// Parse UddoktaPay metadata (may arrive as an object or a JSON string).
function parseMeta(m: unknown): Record<string, any> {
  if (!m) return {};
  if (typeof m === 'string') {
    try {
      return JSON.parse(m);
    } catch {
      return {};
    }
  }
  return m as Record<string, any>;
}

// Complete an order or deposit from verified payment metadata.
async function settlePayment(
  meta: Record<string, any>,
  paymentMethod: string,
  transactionId: string,
): Promise<'deposit' | 'order' | null> {
  if (meta.kind === 'deposit' && meta.deposit_id) {
    await completeDeposit(Number(meta.deposit_id), paymentMethod, transactionId);
    return 'deposit';
  }
  if (meta.order_id) {
    await completeOrder(Number(meta.order_id), paymentMethod, transactionId);
    return 'order';
  }
  logger.warn(`UddoktaPay: no resolvable metadata ${JSON.stringify(meta)}`);
  return null;
}

// ---------------------------------------------------------------------------
// POST /api/webhook/uddoktapay — server-to-server webhook.
// বডির status/metadata কখনো বিশ্বাস করি না — যে কেউ এই URL-এ "COMPLETED" পাঠাতে
// পারে। শুধু invoice_id নিয়ে UddoktaPay-এর Verify API থেকে আসল তথ্য আনি।
// ---------------------------------------------------------------------------
router.post(
  '/uddoktapay',
  asyncHandler(async (req, res) => {
    const invoiceId = String(req.body?.invoice_id ?? '').trim();
    logger.info(`📩 UddoktaPay webhook: invoice ${invoiceId || '(missing)'}`);
    if (!invoiceId) return res.status(400).json({ success: false, message: 'Missing invoice_id.' });

    let v;
    try {
      v = await verifyPayment(invoiceId); // throws unless COMPLETED
    } catch (e) {
      logger.warn(`UddoktaPay webhook not settled (${invoiceId}): ${(e as Error).message}`);
      return res.status(422).json({ success: false, message: 'Payment not verified.' });
    }
    await settlePayment(
      parseMeta(v.metadata),
      v.payment_method ?? 'UddoktaPay',
      String(v.transaction_id ?? invoiceId),
    );
    return res.json({ success: true });
  }),
);

/** পেমেন্ট সফল হওয়া অর্ডারের কাস্টমার কোন পেজে ফিরবে। */
async function paidOrderUrl(orderId: number): Promise<string> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { product: true },
  });
  const dest = order?.product?.type === 'voucher' ? 'codes' : 'orders';
  // ফেরত-পেজে order_id দিই — সেখানে ব্রাউজার Purchase একই event_id-তে ফায়ার
  // হবে, সার্ভার CAPI Purchase-এর সাথে Facebook dedup করবে।
  return `${env.WEB_URL}/user/${dest}?status=success&fb_purchase=${orderId}`;
}

// ---------------------------------------------------------------------------
// GET/POST /api/webhook/uddoktapay/callback — user redirect after payment.
// This is the primary completion path: verify, settle, then redirect to the web app.
// ---------------------------------------------------------------------------
async function handleCallback(req: Request, res: any) {
  const invoiceId = (req.query?.invoice_id as string) || req.body?.invoice_id;
  if (!invoiceId) return res.redirect(`${env.WEB_URL}/user/orders`);
  try {
    const v = await verifyPayment(String(invoiceId)); // throws unless COMPLETED
    const meta = parseMeta(v.metadata);
    const kind = await settlePayment(
      meta,
      v.payment_method ?? 'UddoktaPay',
      v.transaction_id ?? String(invoiceId),
    );
    if (kind === 'deposit') return res.redirect(`${env.WEB_URL}/user/add-funds?status=success`);
    if (kind === 'order') return res.redirect(await paidOrderUrl(Number(meta.order_id)));
    return res.redirect(`${env.WEB_URL}/user/orders?status=success`);
  } catch (e) {
    logger.error(`UddoktaPay callback error: ${(e as Error).message}`);
    return res.redirect(`${env.WEB_URL}/user/orders?status=failed`);
  }
}
router.get('/uddoktapay/callback', asyncHandler(handleCallback));
router.post('/uddoktapay/callback', asyncHandler(handleCallback));

// ---------------------------------------------------------------------------
// POST /api/webhook/netlipay — সই করা webhook। এখানেই অর্ডার/ডিপোজিট সম্পন্ন হয়,
// কাস্টমার ব্রাউজার বন্ধ করে দিলেও।
// ---------------------------------------------------------------------------
router.post(
  '/netlipay',
  asyncHandler(async (req, res) => {
    if (!(await isNetliPaySignature(req.rawBody, req.get('X-NetliPay-Signature') ?? ''))) {
      logger.warn('⛔ NetliPay webhook refused (bad signature) — Webhook Secret ঠিক আছে তো?');
      return res.status(401).json({ success: false, message: 'Invalid signature.' });
    }
    logger.info(`📩 NetliPay ${req.body?.event}: ${req.body?.order_id}`);
    if (req.body?.event === 'payment.completed') await settleNetliPayment(req.body);
    return res.json({ success: true });
  }),
);

// ---------------------------------------------------------------------------
// GET /api/webhook/netlipay/callback — পেমেন্ট শেষে কাস্টমার এখানে ফেরে।
// URL-এর status যে কেউ লিখতে পারে, তাই NetliPay থেকে আসল অবস্থা জেনে নিই।
// ---------------------------------------------------------------------------
router.get(
  '/netlipay/callback',
  asyncHandler(async (req, res) => {
    const failed = `${env.WEB_URL}/user/orders?status=failed`;
    try {
      const settled = await settleNetliPayment(
        await verifyNetliPayment(String(req.query.payment_id ?? '')),
      );
      if (!settled) return res.redirect(failed);
      if (settled.kind === 'deposit') {
        return res.redirect(`${env.WEB_URL}/user/add-funds?status=success`);
      }
      if (settled.kind === 'wallet') return res.redirect(`${env.WEB_URL}/user/transactions`);
      return res.redirect(await paidOrderUrl(settled.id));
    } catch (e) {
      logger.error(`NetliPay callback error: ${(e as Error).message}`);
      return res.redirect(failed);
    }
  }),
);

// ---------------------------------------------------------------------------
// POST /api/webhook/auto-topup/:signature — টপআপ প্রোভাইডারের ডেলিভারি ফলাফল।
// সই ছাড়া বা ভুল সইয়ের বার্তা কিছুই বদলায় না (utils/topupWebhook.ts)।
// ---------------------------------------------------------------------------
router.post(
  '/auto-topup/:signature?',
  asyncHandler(async (req, res) => {
    let rawOrderId = req.body?.orderid ?? req.body?.merchant_order_id;
    if (!rawOrderId) return res.status(400).json({ message: 'Missing order ID' });
    if (!isTopupSignature(rawOrderId, req.params.signature ?? '')) {
      logger.warn(`⛔ Top-up webhook refused (bad signature): ${JSON.stringify(req.body)}`);
      return res.status(401).json({ message: 'Unauthorized' });
    }
    logger.info(`📩 Top-up webhook: ${JSON.stringify(req.body)}`);

    let status = req.body?.status;
    // Nexa reports 'completed' for a fully-delivered order — treat it as
    // success (topupnet/pinbot only ever send success|failed|partial).
    if (String(status).toLowerCase() === 'completed') status = 'success';
    // Nexa may put `batch` at the top level instead of under `content`; fall
    // back to it so the flatten below still runs.
    let content =
      req.body?.content ??
      req.body?.message ??
      (Array.isArray(req.body?.batch) ? { batch: req.body.batch } : null);

    // PinBot sends content as { batch: [{ ok, detail, uc|package }] } and can
    // report 'partial'. Flatten it to the plain string / success|failed shape
    // the rest of this handler already understands.
    if (content && typeof content === 'object' && Array.isArray((content as any).batch)) {
      const batch = (content as any).batch as Array<{ ok?: boolean; detail?: string }>;
      const details = batch
        .map((b) => String(b.detail ?? '').replace(/[✅❌]/g, '').trim())
        .filter(Boolean);
      const failed = batch.find((b) => !b.ok);
      // Prefer the failing reason so the admin sees why it is on hold.
      content =
        (failed ? String(failed.detail ?? '').replace(/[✅❌]/g, '').trim() : details[0]) || null;
      if (String(status).toLowerCase() === 'partial') {
        status = batch.some((b) => b.ok) ? 'success' : 'failed';
      }
    }

    // ৫টার বেশি কোড লাগলে পুল অর্ডার ভাগ হয়ে যায় এবং orderid হয়
    // "{orderId}-b2"। সেটা কম্বো সাব-আইটেম নয় — মূল অর্ডারেরই ফল।
    const poolBatch = String(rawOrderId).match(/^(\d+)-b\d+$/i);
    const isPoolBatch = !!poolBatch;
    if (poolBatch) rawOrderId = poolBatch[1];

    // ---- Combo sub-item: "{orderId}-{itemIndex}" ----
    if (!isPoolBatch && String(rawOrderId).includes('-')) {
      const [orderIdStr, itemIndexStr] = String(rawOrderId).split('-');
      const orderId = Number(orderIdStr);
      const itemIndex = Number(itemIndexStr);

      const coi = await prisma.comboOrderItem.findFirst({ where: { orderId, itemIndex } });
      if (!coi) return res.status(404).json({ message: 'Combo item not found' });

      if (coi.status !== 'pending') {
        return res.json({ message: 'Already processed' });
      }

      if (status === 'success') {
        await prisma.comboOrderItem.update({
          where: { id: coi.id },
          data: { status: 'success', responseContent: content },
        });
        await comboItemUpdate(orderId, itemIndex, 'success', content);
        await maybeFinalize(orderId);
      } else {
        await prisma.comboOrderItem.update({
          where: { id: coi.id },
          data: { status: 'failed', responseContent: content },
        });
        await comboItemUpdate(orderId, itemIndex, 'failed', content);

        await maybeFinalize(orderId);
      }

      return res.json({ message: 'Combo item processed' });
    }

    // ---- Normal order ----
    const orderId = Number(rawOrderId);
    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) return res.status(404).json({ message: 'Order not found' });

    // ভাগ হওয়া পুল অর্ডারে একাধিক ফল আসে। আগের ভাগ সফল হয়ে completed
    // হয়ে গেলেও পরের ভাগ ব্যর্থ হলে সেটা আমলে নিতেই হবে — নইলে
    // কাস্টমার অর্ধেক পেয়ে পুরো টাকা দিত।
    const laterFailure = isPoolBatch && status !== 'success' && order.status === 'completed';
    if (!laterFailure && (order.status === 'completed' || order.status === 'cancelled')) {
      return res.json({ message: 'Already processed' });
    }

    if (status === 'success') {
      // hold-এর পরে সফল খবর এলে completed; তবে ভাগ করা অর্ডারের অন্য ভাগ ব্যর্থ
      // হয়ে hold হলে এক ভাগের সফলতায় পুরোটা completed হয় না।
      const { count } = await prisma.order.updateMany({
        where: {
          id: order.id,
          status: { in: ['processing', 'autoprocessing', ...(isPoolBatch ? [] : (['hold'] as const))] },
        },
        data: { status: 'completed' },
      });
      if (count === 0) return res.json({ message: 'Already processed' });
      await emitOrderStatus(order.id);
      logger.info(`✅ Order ${order.id} completed via webhook`);
      return res.json({ message: 'Order completed' });
    }

    if (status === 'failed' || status === 'error') {
      logger.warn(`⚠️ Order ${order.id} failed: ${content}`);

      // যে কোডগুলো নেওয়া হয়েছিল সেগুলো
      const usedCodes = String(order.voucherCode ?? '').split(',').map((c) => c.trim()).filter(Boolean);

      // নিজে থেকে বাতিল বা রিফান্ড নয় — কারণসহ hold, অ্যাডমিন দেখে ঠিক করবে।
      const held = await holdOrder(order.id, content, { evenCompleted: isPoolBatch });
      if (!held) return res.json({ message: 'Already processed' });

      // খরচ হয়ে যাওয়া পুল-কোড নষ্ট চিহ্ন পায়, যাতে পরে স্টকে না ফেরে
      if (/consumed|already.*(used|redeem)|invalid voucher/i.test(String(content ?? ''))) {
        await markPoolCodesInvalid(usedCodes);
      }
    }

    return res.json({ message: 'Processed' });
  }),
);

export default router;
