import { prisma } from '../config/database';
import { logger } from '../utils/logger';
import { placeComboVoucherOrder } from '../providers/topup';
import { holdOrder } from './order-hold.service';
import { tryPoolTopup } from './pool.service';
import { emitOrderStatus } from '../realtime';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Fan out a combo order into per-item TopupNet calls.
 *
 * Each unit of each ComboPackageItem becomes one ComboOrderItem with a unique
 * item_index. The TopupNet call uses orderid = "{orderId}-{itemIndex}", so the
 * webhook can resolve each sub-item independently. The order stays in
 * `autoprocessing` until every sub-item is resolved by maybeFinalize().
 */
export async function processComboTopup(order: any): Promise<void> {
  // কম্বোতে UC-রেসিপি বসানো থাকলে পুল থেকেই যাবে (একটাই ব্যাচ কল, per-item নয়)
  if (await tryPoolTopup(order)) return;

  const items = await prisma.comboPackageItem.findMany({
    where: { comboPackageId: order.comboPackageId },
    orderBy: { orderColumn: 'asc' },
  });

  if (items.length === 0) {
    logger.error(`Combo: no items found (combo ${order.comboPackageId})`);
    await holdOrder(order.id, 'This combo has no items set up.');
    return;
  }

  await prisma.order.update({ where: { id: order.id }, data: { status: 'autoprocessing' } });

  let itemIndex = 0;

  for (const item of items) {
    // Pull the available codes for this item up-front, consume as we go.
    const available = await prisma.comboPackageVoucher.findMany({
      where: { comboPackageItemId: item.id, status: 'available' },
      take: item.quantity,
    });

    for (let q = 0; q < item.quantity; q++) {
      const voucher = available[q];

      if (!voucher) {
        await prisma.comboOrderItem.create({
          data: {
            orderId: order.id,
            comboPackageItemId: item.id,
            itemIndex,
            status: 'failed',
            responseContent: 'No voucher code available for this item.',
          },
        });
        logger.error(`Combo: no voucher for item ${item.id} (order ${order.id})`);
        itemIndex++;
        continue;
      }

      // Reserve the voucher + create the tracking row.
      await prisma.comboPackageVoucher.update({
        where: { id: voucher.id },
        data: { status: 'sold', orderId: order.id },
      });
      const coi = await prisma.comboOrderItem.create({
        data: {
          orderId: order.id,
          comboPackageItemId: item.id,
          comboPackageVoucherId: voucher.id,
          itemIndex,
          status: 'pending',
        },
      });

      const result = await placeComboVoucherOrder(order, voucher.code, itemIndex);
      if (!result.ok) {
        await prisma.comboOrderItem.update({
          where: { id: coi.id },
          data: {
            status: 'failed',
            responseContent: result.data ? JSON.stringify(result.data).slice(0, 500) : 'Provider rejected the request.',
          },
        });
      }

      itemIndex++;
      await sleep(1000); // rate limit — one call per second (matches Laravel)
    }
  }

  await maybeFinalize(order.id);
}

/**
 * Check whether every ComboOrderItem is resolved and set the order's final
 * status. Called both after the initial fan-out and from each webhook.
 */
export async function maybeFinalize(orderId: number): Promise<void> {
  const items = await prisma.comboOrderItem.findMany({ where: { orderId } });
  if (items.length === 0) return;

  const pending = items.filter((i) => i.status === 'pending').length;
  if (pending > 0) return; // still waiting on webhooks

  const failed = items.filter((i) => i.status !== 'success');
  if (failed.length > 0) {
    await holdOrder(
      orderId,
      `${failed.length} of ${items.length} items failed: ${failed[0].responseContent ?? 'no reason'}`,
    );
    return;
  }

  // hold-এর পরে বাকি সব সফল হলেও completed; অ্যাডমিন বাতিল করে থাকলে নয়।
  const { count } = await prisma.order.updateMany({
    where: { id: orderId, status: { in: ['processing', 'autoprocessing', 'hold'] } },
    data: { status: 'completed' },
  });
  if (count === 0) return;
  logger.info(`✅ Combo order ${orderId} completed (${items.length} items)`);
  await emitOrderStatus(orderId);
}
