import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/database';
import { asyncHandler, HttpError } from '../../middleware/error';
import { ok, paginated, parsePagination } from '../../utils/response';
import {
  listResellers,
  resellerPricing,
  saveResellerPricing,
  setApiEnabled,
} from '../../services/reseller.service';

const router = Router();

// GET /api/admin/resellers?search=&page=
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { page, perPage, skip, take } = parsePagination(req.query);
    const search = String(req.query.search ?? '').trim();
    const { items, total } = await listResellers({ search, skip, take });
    return paginated(res, items, { page, perPage, total });
  }),
);

// GET /api/admin/resellers/:id/pricing — সব প্যাকেজের দাম ও প্রসেসিং ফি
router.get(
  '/:id/pricing',
  asyncHandler(async (req, res) => ok(res, await resellerPricing(Number(req.params.id)))),
);

const taka = z.number().min(0).max(1_000_000).multipleOf(0.01);
const pricingSchema = z.object({
  processing_fee: taka,
  prices: z
    .array(z.object({ variation_id: z.number().int().positive(), price: taka.positive().nullable() }))
    .max(2000),
});

// PUT /api/admin/resellers/:id/pricing — শুধু বদলানো দামগুলো পাঠালেই হয়
router.put(
  '/:id/pricing',
  asyncHandler(async (req, res) => {
    const body = pricingSchema.parse(req.body);
    const id = Number(req.params.id);
    await saveResellerPricing(id, body.processing_fee, body.prices);
    return ok(res, await resellerPricing(id), 'Saved.');
  }),
);

// PUT /api/admin/resellers/:id — API চালু/বন্ধ
router.put(
  '/:id',
  asyncHandler(async (req, res) => {
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    const id = Number(req.params.id);
    const user = Number.isInteger(id)
      ? await prisma.user.findFirst({ where: { id, role: 'reseller' } })
      : null;
    if (!user) throw new HttpError(404, 'Reseller not found.');
    await setApiEnabled(id, enabled);
    return ok(res, null, enabled ? 'API access enabled.' : 'API access disabled.');
  }),
);

export default router;
