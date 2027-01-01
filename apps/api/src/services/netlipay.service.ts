import { prisma, Prisma } from '@mhgs/database';
import { logger } from '../utils/logger';
import { lockTransactionId } from '../utils/paymentLock';
import { parseNetliRef } from '../providers/payment';
import type { NetliPayment } from '../providers/netlipay.provider';
import { completeOrder } from './order.service';
import { completeDeposit } from './deposit.service';
import { newDeposit } from './notification.service';

export interface Settled {
  /** wallet = অর্ডারে না লেগে টাকা ওয়ালেটে গেছে */
  kind: 'order' | 'deposit' | 'wallet';
  id: number;
}

/**
 * যাচাই করা (সই মিলেছে বা status API থেকে আনা) NetliPay পেমেন্ট কার্যকর করে।
 * webhook ও callback একসাথে বা বারবার এলেও ফল একবারই হয়।
 */
export async function settleNetliPayment(p: NetliPayment): Promise<Settled | null> {
  const ref = parseNetliRef(p.order_id);
  if (!ref) {
    logger.warn(`NetliPay: unknown order_id ${p.order_id}`);
    return null;
  }

  const target =
    ref.kind === 'order'
      ? await prisma.order.findUnique({ where: { id: ref.id }, include: { user: true } })
      : await prisma.deposit.findUnique({
          where: { id: ref.id },
          include: { user: true },
        });
  if (!target) {
    logger.warn(`NetliPay: ${p.order_id} not found`);
    return null;
  }
  if (p.test && target.user.role !== 'admin') {
    logger.warn(`⛔ NetliPay test payment ignored (${p.order_id})`);
    return null;
  }

  const method = `NetliPay ${p.provider ?? ''}`.trim();
  // টেস্টে একই TrxID বারবার দেওয়া যায়, তাই সেখানে payment_id ধরি
  const trxId = p.test || !p.trx_id ? `netlipay-${p.payment_id}` : p.trx_id;
  // অ্যাডমিন NetliPay-তে আলাদা অঙ্কের SMS মিলিয়ে দিলে দুটো আলাদা হতে পারে
  const received = new Prisma.Decimal(p.received_amount ?? p.amount);

  if (ref.kind === 'deposit') {
    await completeDeposit(ref.id, method, trxId, received);
    return ref;
  }

  if (received.gte(target.amount) && (await completeOrder(ref.id, method, trxId)))
    return ref;
  return creditUnusedPayment(ref.id, target.user, received, method, trxId);
}

/**
 * যে টাকা অর্ডারে লাগল না (কম এসেছে, বা অর্ডার আগেই বাতিল) তা কাস্টমারের ওয়ালেটে
 * দেয়। অর্ডারটার পেমেন্ট আগেই হিসাবে উঠে থাকলে কিছু করে না।
 */
async function creditUnusedPayment(
  orderId: number,
  user: { id: number; name: string },
  amount: Prisma.Decimal,
  paymentMethod: string,
  transactionId: string,
): Promise<Settled> {
  const result = await prisma.$transaction(async (tx) => {
    await lockTransactionId(tx, transactionId);
    await lockTransactionId(tx, `netlipay-order-${orderId}`);
    const known = await tx.transaction.findFirst({
      where: {
        OR: [
          { orderId },
          { transactionId: { equals: transactionId, mode: 'insensitive' } },
        ],
      },
    });
    if (known) return { deposit: null, toWallet: known.trxType === 'debit' };

    await tx.user.update({
      where: { id: user.id },
      data: { balance: { increment: amount } },
    });
    const deposit = await tx.deposit.create({
      data: { userId: user.id, amount, paymentMethod, transactionId, status: 'paid' },
    });
    await tx.transaction.create({
      data: {
        userId: user.id,
        orderId,
        trxType: 'debit',
        amount,
        paymentMethod,
        transactionId,
        remarks: `Payment for order #${orderId} added to wallet`,
      },
    });
    return { deposit, toWallet: true };
  });

  if (result.deposit) {
    logger.warn(`⚠️ NetliPay: ৳${amount} for order ${orderId} went to the wallet`);
    await newDeposit({ ...result.deposit, user });
  }
  return { kind: result.toWallet ? 'wallet' : 'order', id: orderId };
}
