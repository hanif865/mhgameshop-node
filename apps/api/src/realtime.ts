import { prisma } from './config/database';
import { getIO } from './config/socket';
import { logger } from './utils/logger';
import { maybeRewardReferral } from './services/referral.service';
import { notifyOrderResult } from './services/notification.service';

/**
 * Realtime broadcasts. Safe no-ops when Socket.io isn't initialized (e.g. in
 * the worker process), so these can be called from anywhere.
 */

/** Notify a user that one of their orders changed status. */
export async function emitOrderStatus(orderId: number): Promise<void> {
  // এগুলো socket ছাড়াও চলা দরকার, তাই getIO() চেকের আগেই।
  // দুটোই ভেতরে নিজের এরর সামলায়।
  maybeRewardReferral(orderId).catch(() => {}); // রেফার বোনাস (একবারই)
  notifyOrderResult(orderId).catch(() => {}); // কাস্টমারের টেলিগ্রামে ফল

  const io = getIO();
  if (!io) return;
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        userId: true,
        status: true,
        voucherCode: true,
        deliveryMessage: true,
      },
    });
    if (!order) return;
    io.to(`user:${order.userId}`).emit('order:status', order);
    io.to('admins').emit('order:updated', { id: order.id, status: order.status });
    await emitPendingCount();
  } catch (e) {
    logger.error(`emitOrderStatus error: ${(e as Error).message}`);
  }
}

/** Push the live count of paid orders still being worked on to all admins. */
export async function emitPendingCount(): Promise<void> {
  const io = getIO();
  if (!io) return;
  try {
    const count = await prisma.order.count({
      where: { status: { in: ['processing', 'autoprocessing'] } },
    });
    io.to('admins').emit('orders:pending', { count });
  } catch (e) {
    logger.error(`emitPendingCount error: ${(e as Error).message}`);
  }
}
