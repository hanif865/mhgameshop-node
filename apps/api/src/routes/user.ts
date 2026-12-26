import { processingFeeFor } from '../services/order.service';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../config/database';
import { requireAuth } from '../middleware/auth';
import { asyncHandler, HttpError } from '../middleware/error';
import { ok, paginated, parsePagination } from '../utils/response';
import { referralStats, applyReferralCode } from '../services/referral.service';
import { submitVideo, mySubmissions } from '../services/creator.service';
import { spinStatus, doSpin } from '../services/spin.service';
import { listSavedAccounts, saveAccount, removeSavedAccount } from '../services/savedAccount.service';
import { listUserLikeSubscriptions } from '../services/like-subscription.service';
import {
  issueApiKey,
  listPackages,
  resellerConfig,
  sendTestWebhook,
  setWebhook,
} from '../services/reseller.service';
import { gs } from '../utils/settings';
import { levelFor, levelLadder } from '../utils/levels';

const router = Router();
router.use(requireAuth);

function publicUser(u: any) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    phone: u.phone,
    avatar: u.avatar,
    balance: u.balance,
    role: u.role,
    createdAt: u.createdAt,
  };
}

// GET /api/user/profile
router.get(
  '/profile',
  asyncHandler(async (req, res) => {
    const user = await prisma.user.findUnique({ where: { id: req.userId! } });
    if (!user) throw new HttpError(404, 'User not found.');
    // My Bonus & Level কার্ডের ডেটা — ইউজারের lifetime completed খরচ থেকে লেভেল + ৫-ধাপ ল্যাডার
    const s = await gs();
    const agg = await prisma.order.aggregate({
      where: { userId: req.userId!, status: 'completed' },
      _sum: { amount: true },
    });
    const totalSpent = Number(agg._sum.amount ?? 0);
    return ok(res, { ...publicUser(user), totalSpent, level: levelFor(totalSpent, s), levels: levelLadder(s) });
  }),
);

// PUT /api/user/profile
const updateSchema = z.object({
  name: z.string().min(2).max(255),
  phone: z.string().max(20).nullable().optional(),
  avatar: z.string().max(1024).nullable().optional(),
  password: z.string().min(6).max(100).optional(),
});

router.put(
  '/profile',
  asyncHandler(async (req, res) => {
    const body = updateSchema.parse(req.body);
    const data: Record<string, unknown> = {
      name: body.name,
      phone: body.phone ?? undefined,
      avatar: body.avatar ?? undefined,
    };
    if (body.password) data.password = await bcrypt.hash(body.password, 10);

    const user = await prisma.user.update({ where: { id: req.userId! }, data });
    return ok(res, publicUser(user), 'Profile updated successfully.');
  }),
);

// GET /api/user/prices
// এই ইউজারের জন্য অ্যাডমিন-সেট করা স্পেশাল দাম (user_prices) — বট যেভাবে দাম
// বসায় ঠিক সেভাবে ওয়েবসাইটেও প্যাকেজের দামে বসানোর জন্য। শুধু ভ্যারিয়েশন override
// (কম্বোতে user_prices override নেই)। কোনো override না থাকলে খালি ম্যাপ।
router.get(
  '/prices',
  asyncHandler(async (req, res) => {
    const rows = await prisma.$queryRaw<{ variation_id: number; price: unknown }[]>`
      SELECT variation_id, price FROM user_prices WHERE user_id = ${req.userId!}`;
    const overrides: Record<number, number> = {};
    for (const r of rows) overrides[Number(r.variation_id)] = Number(r.price);
    return ok(res, { overrides, processing_fee: await processingFeeFor(req.userId!) });
  }),
);

// GET /api/user/orders
router.get(
  '/orders',
  asyncHandler(async (req, res) => {
    const { page, perPage, skip, take } = parsePagination(req.query);
    // পেমেন্ট না হওয়া অর্ডারও থাকে — কাস্টমার "Payment pending" দেখে।
    const where = { userId: req.userId! };
    const [items, total] = await Promise.all([
      prisma.order.findMany({
        where,
        orderBy: { id: 'desc' },
        skip,
        take,
        include: { product: true, variation: true, comboPackage: true },
      }),
      prisma.order.count({ where }),
    ]);
    return paginated(res, items, { page, perPage, total });
  }),
);

// GET /api/user/codes — voucher orders that are completed and have a code.
router.get(
  '/codes',
  asyncHandler(async (req, res) => {
    const { page, perPage, skip, take } = parsePagination(req.query);
    const where = {
      userId: req.userId!,
      status: 'completed' as const,
      voucherCode: { not: null },
      product: { type: 'voucher' as const },
    };
    const [items, total] = await Promise.all([
      prisma.order.findMany({
        where,
        orderBy: { id: 'desc' },
        skip,
        take,
        include: { product: true, variation: true },
      }),
      prisma.order.count({ where }),
    ]);
    return paginated(res, items, { page, perPage, total });
  }),
);

// GET /api/user/transactions
router.get(
  '/transactions',
  asyncHandler(async (req, res) => {
    const { page, perPage, skip, take } = parsePagination(req.query);
    const where = { userId: req.userId! };
    const [items, total] = await Promise.all([
      prisma.transaction.findMany({ where, orderBy: { id: 'desc' }, skip, take }),
      prisma.transaction.count({ where }),
    ]);
    return paginated(res, items, { page, perPage, total });
  }),
);

// GET /api/user/referral — আমার রেফার কোড, কতজন এসেছে, কত আয়
router.get(
  '/referral',
  asyncHandler(async (req, res) => {
    const stats = await referralStats(req.userId!);
    const invitees = await prisma.$queryRaw<{ id: number; name: string; created_at: Date }[]>`
      SELECT id, name, created_at FROM users WHERE referred_by = ${req.userId!} ORDER BY id DESC LIMIT 50`;
    return ok(res, { ...stats, invitees });
  }),
);

// POST /api/user/referral — কারো রেফার কোড বসানো
router.post(
  '/referral',
  asyncHandler(async (req, res) => {
    const { code } = z.object({ code: z.string().min(1).max(32) }).parse(req.body);
    try {
      return ok(res, await applyReferralCode(req.userId!, code), 'Referral applied.');
    } catch (e) {
      throw new HttpError(422, (e as Error).message);
    }
  }),
);

// GET /api/user/creator — আমার জমা ও শর্তাবলি
router.get(
  '/creator',
  asyncHandler(async (req, res) => ok(res, await mySubmissions(req.userId!))),
);

// POST /api/user/creator — নতুন ভিডিও জমা
router.post(
  '/creator',
  asyncHandler(async (req, res) => {
    const b = z
      .object({
        url: z.string().min(5).max(500),
        views: z.coerce.number().int().min(0).nullable().optional(),
        note: z.string().max(500).nullable().optional(),
      })
      .parse(req.body);
    try {
      return ok(res, await submitVideo(req.userId!, b), 'Submitted for review.');
    } catch (e) {
      throw new HttpError(422, (e as Error).message);
    }
  }),
);

// GET /api/user/spin — স্পিন অবস্থা (চালু?, পুরস্কার, স্পিন করা যাবে?)
router.get(
  '/spin',
  asyncHandler(async (req, res) => ok(res, await spinStatus(req.userId!))),
);

// POST /api/user/spin — স্পিন করে বোনাস নেওয়া
router.post(
  '/spin',
  asyncHandler(async (req, res) => {
    try {
      return ok(res, await doSpin(req.userId!), 'Spin complete!');
    } catch (e) {
      throw new HttpError(422, (e as Error).message);
    }
  }),
);

// GET /api/user/saved-accounts?product_id= — এই গেমে সেভ করা Player ID
router.get(
  '/saved-accounts',
  asyncHandler(async (req, res) => {
    const productId = Number(req.query.product_id);
    if (!Number.isInteger(productId)) return ok(res, []);
    return ok(res, await listSavedAccounts(req.userId!, productId));
  }),
);

// POST /api/user/saved-accounts — টপ-আপের সময় আইডি সেভ/আপডেট
router.post(
  '/saved-accounts',
  asyncHandler(async (req, res) => {
    const b = z
      .object({
        product_id: z.coerce.number().int().positive(),
        player_id: z.string().min(1).max(64),
        nickname: z.string().max(120).nullable().optional(),
      })
      .parse(req.body);
    await saveAccount(req.userId!, b.product_id, b.player_id, b.nickname ?? null);
    return ok(res, null, 'Saved.');
  }),
);

// POST /api/user/saved-accounts/remove — সেভ করা আইডি মুছুন
router.post(
  '/saved-accounts/remove',
  asyncHandler(async (req, res) => {
    const b = z
      .object({
        product_id: z.coerce.number().int().positive(),
        player_id: z.string().min(1).max(64),
      })
      .parse(req.body);
    await removeSavedAccount(req.userId!, b.product_id, b.player_id);
    return ok(res, null, 'Removed.');
  }),
);

// GET /api/user/like-subscriptions — কাস্টমারের নিজের অটো-লাইক সাবস্ক্রিপশন
router.get(
  '/like-subscriptions',
  asyncHandler(async (req, res) => {
    const items = await listUserLikeSubscriptions(req.userId!);
    return ok(res, { items });
  }),
);

// ---------------------------------------------------------------------------
// রিসেলারের API সেটিংস (key ও webhook)
// ---------------------------------------------------------------------------
router.use('/reseller-api', (req, _res, next) =>
  next(req.userRole === 'reseller' ? undefined : new HttpError(403, 'Reseller account required.')),
);

// GET /api/user/reseller-api
router.get(
  '/reseller-api',
  asyncHandler(async (req, res) => ok(res, await resellerConfig(req.userId!))),
);

// POST /api/user/reseller-api/key — নতুন key (আগেরটা অচল হয়ে যায়)
router.post(
  '/reseller-api/key',
  asyncHandler(async (req, res) => ok(res, await issueApiKey(req.userId!), 'API key created.')),
);

// GET /api/user/reseller-api/packages — সব প্যাকেজের কোড, রিসেলারের নিজের দামে
router.get(
  '/reseller-api/packages',
  asyncHandler(async (req, res) => ok(res, await listPackages(req.userId!))),
);

// PUT /api/user/reseller-api/webhook
router.put(
  '/reseller-api/webhook',
  asyncHandler(async (req, res) => {
    const { url } = z.object({ url: z.string().trim().url().max(500).nullable() }).parse(req.body);
    return ok(res, await setWebhook(req.userId!, url), 'Webhook saved.');
  }),
);

// POST /api/user/reseller-api/webhook/test
router.post(
  '/reseller-api/webhook/test',
  asyncHandler(async (req, res) => ok(res, await sendTestWebhook(req.userId!))),
);

export default router;
