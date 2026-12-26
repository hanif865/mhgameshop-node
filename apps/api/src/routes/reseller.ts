import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../config/database';
import { requireApiKey } from '../middleware/apiKeyAuth';
import { resellerLimiter } from '../middleware/rateLimiter';
import { asyncHandler, HttpError } from '../middleware/error';
import { ok } from '../utils/response';
import {
  findByReference,
  findResellerOrder,
  listPackages,
  placeResellerOrder,
} from '../services/reseller.service';
import { processingFeeFor } from '../services/order.service';

/**
 * /api/v1/* — রিসেলারের ওয়েবসাইটের জন্য (সার্ভার থেকে সার্ভার)।
 * টাকা কাটে রিসেলারের ওয়ালেট থেকে। ডকুমেন্টেশন: apps/api/RESELLER_API.md
 */
const router = Router();
router.use(resellerLimiter, requireApiKey);

// GET /api/v1/balance
router.get(
  '/balance',
  asyncHandler(async (req, res) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.userId! } });
    return ok(res, {
      balance: Number(user.balance),
      currency: 'BDT',
      processing_fee: await processingFeeFor(req.userId!),
    });
  }),
);

// GET /api/v1/products
router.get(
  '/products',
  asyncHandler(async (req, res) => ok(res, await listPackages(req.userId!))),
);

const packageId = z.union([z.string(), z.number()]).transform(String);
const quantity = z.coerce.number().int().min(1).max(100).default(1);

// একটা প্যাকেজ (package_id), অথবা রিসেলারের নিজের সাজানো একাধিক প্যাকেজ (items)
const orderSchema = z
  .object({
    reference: z.string().trim().min(1).max(64),
    package_id: packageId.optional(),
    quantity,
    items: z.array(z.object({ package_id: packageId, quantity })).min(1).max(10).optional(),
    account_info: z
      .record(z.union([z.string().max(500), z.number()]).transform((v) => String(v).trim()))
      .nullish(),
  })
  .refine((b) => (b.package_id === undefined) !== (b.items === undefined), {
    message: 'Send either package_id or items.',
    path: ['items'],
  });

// POST /api/v1/orders
router.post(
  '/orders',
  asyncHandler(async (req, res) => {
    const body = orderSchema.parse(req.body);
    const { order, duplicate } = await placeResellerOrder(req.userId!, {
      reference: body.reference,
      items: (body.items ?? [{ package_id: body.package_id!, quantity: body.quantity }]).map((i) => ({
        packageId: i.package_id,
        quantity: i.quantity,
      })),
      bundle: !!body.items,
      accountInfo: body.account_info ?? {},
    });
    return res.status(duplicate ? 200 : 201).json({ success: true, duplicate, data: order });
  }),
);

// GET /api/v1/orders?reference=…
router.get(
  '/orders',
  asyncHandler(async (req, res) => {
    const reference = String(req.query.reference ?? '').trim();
    if (!reference) throw new HttpError(422, 'reference is required.');
    const order = await findByReference(req.userId!, reference);
    if (!order) throw new HttpError(404, 'Order not found.');
    return ok(res, order);
  }),
);

// GET /api/v1/orders/:id
router.get(
  '/orders/:id',
  asyncHandler(async (req, res) => {
    const orderId = Number(req.params.id);
    const valid = Number.isInteger(orderId) && orderId > 0 && orderId < 2 ** 31;
    const order = valid ? await findResellerOrder(req.userId!, orderId) : null;
    if (!order) throw new HttpError(404, 'Order not found.');
    return ok(res, order);
  }),
);

export default router;
