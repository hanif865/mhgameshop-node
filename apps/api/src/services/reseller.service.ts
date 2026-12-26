import { createHash, createHmac, randomBytes } from 'crypto';
import { Prisma } from '@mhgs/database';
import { prisma } from '../config/database';
import { env } from '../config/env';
import { HttpError } from '../middleware/error';
import { logger } from '../utils/logger';
import { money } from '../utils/helpers';
import { assertPublicHttpsUrl, safePost } from '../utils/safePost';
import {
  addOrder,
  finalUnitPrice,
  levelDiscountPercentFor,
  payOrdersWithWallet,
  processingFeeFor,
} from './order.service';

/**
 * রিসেলার API — রিসেলার ওয়ালেটে টাকা রেখে নিজের ওয়েবসাইট থেকে অর্ডার পাঠায়।
 * অর্ডার সাইটের একই addOrder() পথে যায়; এখানে শুধু key, reference (ডাবল অর্ডার
 * ঠেকানো) আর ফলাফলের webhook। দুটো টেবিলই schema.prisma-র বাইরে (raw SQL)।
 */

export async function ensureResellerTables(): Promise<void> {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS reseller_api (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      key_hash TEXT UNIQUE,          -- SHA-256; আসল key কোথাও রাখা হয় না
      key_hint TEXT,
      enabled BOOLEAN NOT NULL DEFAULT true,
      webhook_url TEXT,
      webhook_secret TEXT,
      last_used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS reseller_orders (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reference TEXT NOT NULL,       -- রিসেলারের নিজের অর্ডার নম্বর
      order_id INTEGER UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      notified_status TEXT,          -- শেষ যে অবস্থা webhook-এ জানানো হয়েছে
      notify_attempts INTEGER NOT NULL DEFAULT 0,
      next_notify_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  await prisma.$executeRawUnsafe(
    'CREATE INDEX IF NOT EXISTS reseller_orders_created_idx ON reseller_orders (created_at)',
  );
  // এক reference-এ একাধিক অর্ডার (রিসেলারের সাজানো প্যাকেজ) — item_no ১, ২, ৩…
  await prisma.$executeRawUnsafe(
    `ALTER TABLE reseller_orders ADD COLUMN IF NOT EXISTS item_no INTEGER NOT NULL DEFAULT 1,
                                 ADD COLUMN IF NOT EXISTS bundle BOOLEAN NOT NULL DEFAULT false`,
  );
  await prisma.$executeRawUnsafe(
    'CREATE UNIQUE INDEX IF NOT EXISTS reseller_orders_item_key ON reseller_orders (user_id, reference, item_no)',
  );
  await prisma.$executeRawUnsafe(
    'ALTER TABLE reseller_orders DROP CONSTRAINT IF EXISTS reseller_orders_user_id_reference_key',
  );
  await prisma.$executeRawUnsafe(
    'ALTER TABLE reseller_api ADD COLUMN IF NOT EXISTS processing_fee NUMERIC(16,2) NOT NULL DEFAULT 0',
  );
  await prisma.$executeRawUnsafe(
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS processing_fee NUMERIC(16,2) NOT NULL DEFAULT 0',
  );
}

// ---------------------------------------------------------------------------
// API key
// ---------------------------------------------------------------------------
const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');

export interface ApiKeyUser {
  user_id: number;
  enabled: boolean;
  status: number;
  role: string;
}

export async function userForApiKey(key: string): Promise<ApiKeyUser | null> {
  const [row] = await prisma.$queryRaw<ApiKeyUser[]>`
    SELECT a.user_id, a.enabled, u.status, u.role::text AS role
      FROM reseller_api a JOIN users u ON u.id = a.user_id
     WHERE a.key_hash = ${hashKey(key)}`;
  if (!row) return null;
  await prisma.$executeRaw`
    UPDATE reseller_api SET last_used_at = now()
     WHERE user_id = ${row.user_id}
       AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`;
  return row;
}

/** নতুন key বানায়; আগেরটা সাথে সাথে অচল। আসল key শুধু এই একবারই দেখা যায়। */
export async function issueApiKey(userId: number): Promise<{ api_key: string }> {
  const key = `mhgs_${randomBytes(24).toString('hex')}`;
  const hint = `mhgs_…${key.slice(-4)}`;
  const count = await prisma.$executeRaw`
    INSERT INTO reseller_api (user_id, key_hash, key_hint) VALUES (${userId}, ${hashKey(key)}, ${hint})
    ON CONFLICT (user_id) DO UPDATE SET key_hash = EXCLUDED.key_hash, key_hint = EXCLUDED.key_hint
     WHERE reseller_api.enabled`;
  if (count === 0) throw new HttpError(403, 'API access is disabled for this account.');
  return { api_key: key };
}

export async function setApiEnabled(userId: number, enabled: boolean): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO reseller_api (user_id, enabled) VALUES (${userId}, ${enabled})
    ON CONFLICT (user_id) DO UPDATE SET enabled = EXCLUDED.enabled`;
}

export interface ResellerConfig {
  key_hint: string | null;
  enabled: boolean;
  webhook_url: string | null;
  webhook_secret: string | null;
  last_used_at: Date | null;
  processing_fee: number;
}

export async function resellerConfig(userId: number): Promise<ResellerConfig> {
  const [row] = await prisma.$queryRaw<ResellerConfig[]>`
    SELECT key_hint, enabled, webhook_url, webhook_secret, last_used_at, processing_fee::float8 AS processing_fee
      FROM reseller_api WHERE user_id = ${userId}`;
  return (
    row ?? {
      key_hint: null,
      enabled: true,
      webhook_url: null,
      webhook_secret: null,
      last_used_at: null,
      processing_fee: 0,
    }
  );
}

export async function listResellers(opts: { search: string; skip: number; take: number }) {
  const like = `%${opts.search}%`;
  const where = Prisma.sql`u.role = 'reseller' AND (u.name ILIKE ${like} OR u.email ILIKE ${like})`;
  const items = await prisma.$queryRaw<unknown[]>`
    SELECT u.id, u.name, u.email, u.balance, u.status, a.key_hint, COALESCE(a.enabled, true) AS enabled,
           a.webhook_url, a.last_used_at, COALESCE(a.processing_fee, 0)::float8 AS processing_fee,
           (SELECT COUNT(*)::int FROM user_prices p WHERE p.user_id = u.id) AS custom_prices,
           (SELECT COUNT(*)::int FROM reseller_orders r WHERE r.user_id = u.id) AS orders
      FROM users u LEFT JOIN reseller_api a ON a.user_id = u.id
     WHERE ${where}
     ORDER BY u.id DESC LIMIT ${opts.take} OFFSET ${opts.skip}`;
  const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM users u WHERE ${where}`;
  return { items, total: n };
}

// ---------------------------------------------------------------------------
// অ্যাডমিন: রিসেলারের দাম ও প্রসেসিং ফি
// ---------------------------------------------------------------------------
async function findReseller(id: number) {
  const user = Number.isInteger(id)
    ? await prisma.user.findFirst({
        where: { id, role: 'reseller' },
        select: { id: true, name: true, email: true },
      })
    : null;
  if (!user) throw new HttpError(404, 'Reseller not found.');
  return user;
}

/** সব প্যাকেজ — সাধারণ দাম, কেনা দাম ও এই রিসেলারের আলাদা দাম পাশাপাশি। */
export async function resellerPricing(id: number) {
  const user = await findReseller(id);
  const order = [{ orderColumn: 'asc' as const }, { id: 'asc' as const }];
  const [products, rows, fee] = await Promise.all([
    prisma.product.findMany({ orderBy: order, include: { variations: { orderBy: order } } }),
    prisma.$queryRaw<{ variation_id: number; price: unknown }[]>`
      SELECT variation_id, price FROM user_prices WHERE user_id = ${id}`,
    processingFeeFor(id),
  ]);
  const own = new Map(rows.map((r) => [Number(r.variation_id), Number(r.price)]));
  return {
    user,
    processing_fee: fee,
    packages: products.flatMap((p) =>
      p.variations.map((v) => ({
        id: v.id,
        product: p.title,
        title: v.title,
        price: Number(v.price),
        buy_rate: Number(v.buyRate),
        reseller_price: own.get(v.id) ?? null,
        active: p.status === 1 && v.status === 1,
      })),
    ),
  };
}

export interface ResellerPriceChange {
  variation_id: number;
  price: number | null; // null = আলাদা দাম সরাও
}

/** ফি ও বদলানো দামগুলো একসাথে সেভ করে — একটা ভুল হলে কোনোটাই হয় না। */
export async function saveResellerPricing(
  id: number,
  fee: number,
  prices: ResellerPriceChange[],
): Promise<void> {
  await findReseller(id);
  const variations = await prisma.variation.findMany({
    where: { id: { in: prices.map((p) => p.variation_id) } },
    select: { id: true, title: true, buyRate: true },
  });
  const byId = new Map(variations.map((v) => [v.id, v]));
  for (const { variation_id, price } of prices) {
    const v = byId.get(variation_id);
    if (!v) throw new HttpError(404, `Package ${variation_id} not found.`);
    // অর্ডারে এমনিতেই কেনা দামের নিচে নামে না (finalUnitPrice), তাই চুপচাপ বেশি না কেটে জানাই।
    if (price !== null && price < Number(v.buyRate)) {
      throw new HttpError(422, `${v.title}: দাম কেনা দামের (৳${Number(v.buyRate)}) কম হতে পারবে না।`);
    }
  }
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`
      INSERT INTO reseller_api (user_id, processing_fee) VALUES (${id}, ${fee})
      ON CONFLICT (user_id) DO UPDATE SET processing_fee = EXCLUDED.processing_fee`;
    const removed = prices.filter((p) => p.price === null).map((p) => p.variation_id);
    if (removed.length > 0) {
      await tx.$executeRaw`
        DELETE FROM user_prices WHERE user_id = ${id} AND variation_id IN (${Prisma.join(removed)})`;
    }
    const set = prices.filter((p) => p.price !== null);
    if (set.length > 0) {
      const values = set.map((p) => Prisma.sql`(${id}::int, ${p.variation_id}::int, ${p.price}::numeric)`);
      await tx.$executeRaw`
        INSERT INTO user_prices (user_id, variation_id, price) VALUES ${Prisma.join(values)}
        ON CONFLICT (user_id, variation_id) DO UPDATE SET price = EXCLUDED.price`;
    }
  });
}

// ---------------------------------------------------------------------------
// প্যাকেজ ও দাম
// ---------------------------------------------------------------------------
interface FormField {
  key: string;
  label?: string;
  required?: boolean;
}

/** অর্ডারে কোন কোন তথ্য লাগবে — চেকআউট পেজের নিয়মের মতোই। */
function fieldsFor(product: { type: string; formFields: unknown }) {
  const custom = Array.isArray(product.formFields) ? (product.formFields as FormField[]) : [];
  if (custom.length > 0) {
    return custom.map((f) => ({ key: f.key, label: f.label ?? f.key, required: f.required !== false }));
  }
  return product.type === 'voucher' ? [] : [{ key: 'player_id', label: 'Player ID', required: true }];
}

/** চালু সব প্যাকেজ, এই রিসেলারের নিজের দামে। */
export async function listPackages(userId: number) {
  const order = [{ orderColumn: 'asc' as const }, { id: 'asc' as const }];
  const [products, overrideRows, levelPercent, spent] = await Promise.all([
    prisma.product.findMany({
      where: { status: 1 },
      orderBy: order,
      include: {
        variations: { where: { status: 1 }, orderBy: order },
        comboPackages: { where: { status: 1 }, orderBy: order },
      },
    }),
    prisma.$queryRaw<{ variation_id: number; price: unknown }[]>`
      SELECT variation_id, price FROM user_prices WHERE user_id = ${userId}`,
    levelDiscountPercentFor(userId),
    prisma.order.aggregate({ where: { userId, status: 'completed' }, _sum: { amount: true } }),
  ]);
  const overrides = new Map(overrideRows.map((r) => [r.variation_id, Number(r.price)]));
  const totalSpent = Number(spent._sum.amount ?? 0);

  return products
    .filter((p) => !p.special || totalSpent >= p.unlockThreshold) // লক করা অফার
    .map((p) => ({
      id: p.id,
      title: p.title,
      type: p.type,
      fields: fieldsFor(p),
      packages: [
        ...p.variations.map((v) => {
          const own = overrides.get(v.id);
          return {
            id: String(v.id),
            title: v.title,
            price: Number(
              money(finalUnitPrice(own ?? Number(v.price), Number(v.buyRate), own === undefined ? levelPercent : 0)),
            ),
            in_stock: v.stock > 0,
          };
        }),
        ...p.comboPackages.map((c) => ({
          id: `combo-${c.id}`,
          title: c.title,
          price: Number(money(finalUnitPrice(Number(c.price), Number(c.buyRate), levelPercent))),
          in_stock: c.stock > 0,
        })),
      ],
    }))
    .filter((p) => p.packages.length > 0);
}

async function productOfPackage(packageId: string) {
  const [, combo, digits] = packageId.match(/^(combo-)?(\d{1,9})$/) ?? [];
  const where = { id: Number(digits), status: 1, product: { status: 1 } };
  const pack = !digits
    ? null
    : combo
      ? await prisma.comboPackage.findFirst({ where, include: { product: true } })
      : await prisma.variation.findFirst({ where, include: { product: true } });
  if (!pack) throw new HttpError(404, 'Package not found.');
  return pack.product;
}

// ---------------------------------------------------------------------------
// অর্ডার
// ---------------------------------------------------------------------------
export interface ResellerOrder {
  order_id: number;
  reference: string;
  status: 'processing' | 'completed' | 'cancelled';
  package_id: string | null;
  product: string | null;
  package: string | null;
  quantity: number;
  amount: number; // প্রসেসিং ফি সহ মোট
  processing_fee: number;
  account_info: unknown;
  voucher_codes: string[];
  message: string | null;
  created_at: Date;
}

/** রিসেলারের সাজানো প্যাকেজ: এক reference, ভেতরে একাধিক অর্ডার। */
export interface ResellerBundle {
  reference: string;
  status: 'processing' | 'completed' | 'partial' | 'cancelled';
  amount: number;
  processing_fee: number;
  items: ResellerOrder[];
}

export async function findResellerOrder(userId: number, orderId: number): Promise<ResellerOrder | null> {
  const [link] = await prisma.$queryRaw<{ reference: string; order_id: number }[]>`
    SELECT reference, order_id FROM reseller_orders WHERE user_id = ${userId} AND order_id = ${orderId}`;
  if (!link) return null;
  const o = await prisma.order.findUnique({
    where: { id: link.order_id },
    include: { product: true, variation: true, comboPackage: true },
  });
  if (!o) return null;
  const [{ fee }] = await prisma.$queryRaw<{ fee: number }[]>`
    SELECT processing_fee::float8 AS fee FROM orders WHERE id = ${o.id}`;

  const isVoucher = o.product?.type === 'voucher';
  const done = o.status === 'completed' || o.status === 'cancelled';
  // voucherCode-এ টপআপের বেলায় ভেতরের কোড বা প্রোভাইডারের বার্তা থাকে, তাই কোড
  // দেখাই শুধু ভাউচার অর্ডারে; আর বাতিলের কারণ শুধু চেনা ধরনের হলে।
  const reason =
    o.status === 'cancelled' && /player\s*id|\buid\b|region/i.test(o.voucherCode ?? '') ? o.voucherCode : null;

  return {
    order_id: o.id,
    reference: link.reference,
    status: done ? (o.status as 'completed' | 'cancelled') : 'processing',
    package_id: o.comboPackageId ? `combo-${o.comboPackageId}` : o.variationId ? String(o.variationId) : null,
    product: o.product?.title ?? null,
    package: o.variation?.title ?? o.comboPackage?.title ?? null,
    quantity: o.quantity,
    amount: Number(o.amount),
    processing_fee: fee,
    account_info: o.accountInfo,
    voucher_codes:
      isVoucher && o.status === 'completed' && o.voucherCode ? o.voucherCode.split(',') : [],
    message: o.deliveryMessage ?? reason,
    created_at: o.createdAt,
  };
}

interface OrderLink {
  item_no: number;
  bundle: boolean;
  order_id: number | null;
}

const linksOf = (userId: number, reference: string) => prisma.$queryRaw<OrderLink[]>`
  SELECT item_no, bundle, order_id FROM reseller_orders
   WHERE user_id = ${userId} AND reference = ${reference} ORDER BY item_no`;

function bundleStatus(items: ResellerOrder[]): ResellerBundle['status'] {
  if (items.some((i) => i.status === 'processing')) return 'processing';
  if (items.every((i) => i.status === 'completed')) return 'completed';
  return items.every((i) => i.status === 'cancelled') ? 'cancelled' : 'partial';
}

/** একটা অর্ডার বা সাজানো প্যাকেজ, যেভাবে পাঠানো হয়েছিল। এখনো তৈরি হচ্ছে এমন হলে null। */
export async function findByReference(
  userId: number,
  reference: string,
): Promise<ResellerOrder | ResellerBundle | null> {
  const links = await linksOf(userId, reference);
  if (links.length === 0 || links.some((l) => l.order_id === null)) return null;
  const found = await Promise.all(links.map((l) => findResellerOrder(userId, l.order_id!)));
  const items = found.filter((o): o is ResellerOrder => o !== null);
  if (items.length === 0) return null;
  if (!links[0].bundle) return items[0];
  const sum = (key: 'amount' | 'processing_fee') => Number(money(items.reduce((n, i) => n + i[key], 0)));
  return {
    reference,
    status: bundleStatus(items),
    amount: sum('amount'),
    processing_fee: sum('processing_fee'),
    items,
  };
}

export interface PlaceOrderInput {
  reference: string;
  items: { packageId: string; quantity: number }[]; // প্রতিটা থেকে একটা আলাদা অর্ডার
  bundle: boolean;
  accountInfo: Record<string, string>;
}

type Placed = { order: ResellerOrder | ResellerBundle; duplicate: boolean };

/** একই reference যতবারই আসুক, অর্ডার ও টাকা কাটা একবারই। */
export async function placeResellerOrder(userId: number, input: PlaceOrderInput): Promise<Placed> {
  const { reference } = input;
  if (await findByReference(userId, reference)) return settle(userId, reference);

  const items = await Promise.all(
    input.items.map(async (item) => ({ ...item, accountInfo: await accountInfoFor(item, input.accountInfo) })),
  );
  const rowIds = await claimReference(userId, input);
  if (!rowIds) {
    if (await findByReference(userId, reference)) return settle(userId, reference);
    throw new HttpError(409, 'This reference is already being processed. Try again in a moment.');
  }

  // আগে সব অর্ডার তৈরি (pending), তারপর সবগুলোর টাকা একসাথে — তাই অর্ধেক অর্ডার হয় না।
  const orderIds: number[] = [];
  try {
    for (const [i, item] of items.entries()) {
      await addOrder({
        userId,
        variationId: item.packageId,
        paymentMethod: 'wallet',
        accountInfo: item.accountInfo,
        quantity: item.quantity,
        source: 'api',
        deferPayment: true,
        onCreated: async (id) => {
          orderIds.push(id);
          const linked = await prisma.$executeRaw`
            UPDATE reseller_orders SET order_id = ${id} WHERE id = ${rowIds[i]} AND order_id IS NULL`;
          if (linked === 0) throw new HttpError(409, 'This reference is already being processed.');
        },
      });
    }
  } catch (e) {
    await prisma.order.deleteMany({ where: { id: { in: orderIds }, status: 'pending' } });
    await prisma.$executeRaw`
      DELETE FROM reseller_orders WHERE id IN (${Prisma.join(rowIds)}) AND order_id IS NULL`;
    throw e;
  }
  await payOrdersWithWallet(orderIds).catch((e) => dropIfUnpaid(orderIds, e));
  const order = await findByReference(userId, reference);
  if (!order) throw new HttpError(409, 'Order was not paid. Send it again.');
  return { order, duplicate: false };
}

/** প্যাকেজটা যাচাই করে, আর তার যেসব তথ্য লাগে শুধু সেগুলো নেয়। */
async function accountInfoFor(
  item: { packageId: string; quantity: number },
  given: Record<string, string>,
): Promise<Record<string, string>> {
  const product = await productOfPackage(item.packageId);
  if (product.type !== 'voucher' && item.quantity !== 1) {
    throw new HttpError(422, 'quantity must be 1 for a top-up. To send it twice, list the package twice in items.');
  }
  const accountInfo: Record<string, string> = {};
  for (const f of fieldsFor(product)) {
    const value = given[f.key];
    if (value) accountInfo[f.key] = value;
    else if (f.required) throw new HttpError(422, `account_info.${f.key} is required.`);
  }
  return accountInfo;
}

/**
 * reference দখল করে প্রতিটা অর্ডারের জন্য একটা সারি বানায়; অন্য কেউ আগে নিলে null।
 * অর্ডার তৈরির মাঝপথে সার্ভার বন্ধ হয়ে গিয়ে থাকলে (কোনো সারিতে অর্ডার নেই, মানে টাকাও
 * কাটা হয়নি) ২ মিনিট পর আগেরগুলো মুছে আবার নেওয়া যায়।
 */
async function claimReference(userId: number, input: PlaceOrderInput): Promise<number[] | null> {
  const { reference } = input;
  return prisma.$transaction(async (tx) => {
    const stale = await tx.$queryRaw<{ id: number; order_id: number | null }[]>`
      SELECT id, order_id FROM reseller_orders
       WHERE user_id = ${userId} AND reference = ${reference}
         AND created_at < now() - interval '2 minutes' FOR UPDATE`;
    if (stale.some((r) => r.order_id === null)) {
      const orders = stale.flatMap((r) => r.order_id ?? []);
      await tx.order.deleteMany({ where: { id: { in: orders }, status: 'pending' } });
      await tx.$executeRaw`
        DELETE FROM reseller_orders WHERE id IN (${Prisma.join(stale.map((r) => r.id))}) AND order_id IS NULL`;
    }
    const rows = input.items.map(
      (_, i) => Prisma.sql`(${userId}::int, ${reference}, ${i + 1}::int, ${input.bundle})`,
    );
    // প্রথম সারিটাই তালা; সেটা পেলে বাকিগুলোও ফাঁকা।
    const taken = await tx.$queryRaw<{ id: number }[]>`
      INSERT INTO reseller_orders (user_id, reference, item_no, bundle) VALUES ${rows[0]}
      ON CONFLICT (user_id, reference, item_no) DO NOTHING RETURNING id`;
    if (taken.length === 0) return null;
    if (rows.length === 1) return [taken[0].id];
    const rest = await tx.$queryRaw<{ id: number; item_no: number }[]>`
      INSERT INTO reseller_orders (user_id, reference, item_no, bundle) VALUES ${Prisma.join(rows.slice(1))}
      RETURNING id, item_no`;
    return [taken[0].id, ...rest.sort((a, b) => a.item_no - b.item_no).map((r) => r.id)];
  });
}

/** আগের অনুরোধ টাকা কাটার আগেই থেমে গিয়ে থাকলে শেষ করে, তারপর অর্ডারের অবস্থা দেয়। */
async function settle(userId: number, reference: string): Promise<Placed> {
  const ids = (await linksOf(userId, reference)).flatMap((l) => l.order_id ?? []);
  if (ids.length > 0) await payOrdersWithWallet(ids).catch((e) => dropIfUnpaid(ids, e));
  const order = await findByReference(userId, reference);
  if (!order) throw new HttpError(409, 'Order was not paid. Send it again.');
  return { order, duplicate: true };
}

/**
 * টাকা কাটা না হলে অর্ডার মুছে ত্রুটিটা জানাই (reference-ও মুক্ত হয়, টাকা ভরে আবার
 * পাঠানো যায়)। টাকা কাটা হয়ে গেলে অর্ডার বৈধ — রিসেলারকে ত্রুটি নয়, অবস্থা জানাই।
 */
async function dropIfUnpaid(orderIds: number[], error: unknown): Promise<void> {
  const { count } = await prisma.order.deleteMany({ where: { id: { in: orderIds }, status: 'pending' } });
  if (count > 0) {
    const poor = error instanceof HttpError && error.message === 'Insufficient balance.';
    throw poor ? new HttpError(402, 'Insufficient balance.') : error;
  }
  logger.error(`Reseller orders ${orderIds.join(', ')}: error after payment: ${(error as Error).message}`);
}

// ---------------------------------------------------------------------------
// ফলাফলের webhook
//
// অর্ডার যেখান থেকেই শেষ হোক (worker, প্রোভাইডারের webhook, অ্যাডমিন প্যানেল),
// ডাটাবেস দেখে পাঠাই — তাই সার্ভার রিস্টার্ট হলেও কোনো ফলাফল হারায় না।
// ---------------------------------------------------------------------------
const RETRY_MINUTES = [1, 5, 15, 60, 180, 360, 720];
const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;

function checkWebhookUrl(raw: string): void {
  try {
    if (env.NODE_ENV !== 'test') assertPublicHttpsUrl(raw);
  } catch (e) {
    throw new HttpError(422, (e as Error).message);
  }
}

/** webhook ঠিকানা বসায় বা (null দিলে) সরায়। */
export async function setWebhook(userId: number, webhookUrl: string | null): Promise<ResellerConfig> {
  if (webhookUrl) checkWebhookUrl(webhookUrl);
  const before = await resellerConfig(userId);
  const secret = `whsec_${randomBytes(24).toString('hex')}`;
  await prisma.$executeRaw`
    INSERT INTO reseller_api (user_id, webhook_url, webhook_secret) VALUES (${userId}, ${webhookUrl}, ${secret})
    ON CONFLICT (user_id) DO UPDATE SET webhook_url = EXCLUDED.webhook_url,
      webhook_secret = COALESCE(reseller_api.webhook_secret, EXCLUDED.webhook_secret)`;

  if (webhookUrl && !before.webhook_url) {
    // আগে webhook ছিল না — পুরনো শেষ হওয়া অর্ডারগুলো একসাথে পাঠিয়ে দিই না।
    await prisma.$executeRaw`
      UPDATE reseller_orders r SET notified_status = o.status::text
        FROM orders o
       WHERE o.id = r.order_id AND r.user_id = ${userId} AND o.status IN ('completed', 'cancelled')`;
  } else if (webhookUrl && webhookUrl !== before.webhook_url) {
    // ঠিকানা ভুল ছিল, এখন ঠিক করা হয়েছে — আটকে থাকাগুলো আবার পাঠাই।
    await prisma.$executeRaw`
      UPDATE reseller_orders SET notify_attempts = 0, next_notify_at = now()
       WHERE user_id = ${userId} AND notify_attempts > 0`;
  }
  return resellerConfig(userId);
}

async function postWebhook(url: string, secret: string, event: string, data: unknown): Promise<number> {
  const body = JSON.stringify({ event, data });
  const timestamp = String(Math.floor(Date.now() / 1000));
  return safePost(url, body, {
    'X-MHGS-Timestamp': timestamp,
    'X-MHGS-Signature': createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex'),
  });
}

/** রিসেলার নিজের webhook ঠিক আছে কি না দেখার জন্য। */
export async function sendTestWebhook(userId: number): Promise<{ status: number }> {
  const c = await resellerConfig(userId);
  if (!c.webhook_url || !c.webhook_secret) throw new HttpError(422, 'Save a webhook URL first.');
  try {
    return { status: await postWebhook(c.webhook_url, c.webhook_secret, 'test', { message: 'Webhook test' }) };
  } catch (e) {
    throw new HttpError(422, `Webhook could not be reached: ${(e as Error).message}`);
  }
}

interface DueWebhook {
  id: number;
  user_id: number;
  order_id: number;
  reference: string;
  bundle: boolean;
  notify_attempts: number;
}

/** যেগুলোর ফলাফল জানানো বাকি সেগুলো পাঠায়। */
export async function deliverDueWebhooks(): Promise<void> {
  // আগেই ২ মিনিটের জন্য দখল করি, তাই দুটো প্রসেস একসাথে একই webhook পাঠায় না।
  const due = await prisma.$queryRaw<DueWebhook[]>`
    UPDATE reseller_orders SET notify_attempts = notify_attempts + 1,
                               next_notify_at = now() + interval '2 minutes'
     WHERE id IN (
       SELECT r.id FROM reseller_orders r
         JOIN orders o ON o.id = r.order_id
         JOIN reseller_api a ON a.user_id = r.user_id
        WHERE r.created_at > now() - interval '14 days'
          AND a.webhook_url IS NOT NULL
          AND o.status IN ('completed', 'cancelled')
          AND r.notified_status IS DISTINCT FROM o.status::text
          AND r.notify_attempts < ${MAX_ATTEMPTS}
          AND r.next_notify_at <= now()
        ORDER BY r.next_notify_at LIMIT 20
          FOR UPDATE OF r SKIP LOCKED)
    RETURNING id, user_id, order_id, reference, bundle, notify_attempts`;
  await Promise.all(due.map(deliverOne));
}

async function deliverOne(job: DueWebhook): Promise<void> {
  let problem: string;
  try {
    const [config, order] = await Promise.all([
      resellerConfig(job.user_id),
      findResellerOrder(job.user_id, job.order_id),
    ]);
    if (!config.webhook_url || !config.webhook_secret || !order) return;
    const [event, data] = job.bundle
      ? ['bundle.updated', await findByReference(job.user_id, job.reference)]
      : [`order.${order.status}`, order];
    const code = await postWebhook(config.webhook_url, config.webhook_secret, event, data);
    if (code >= 200 && code < 300) {
      await prisma.$executeRaw`
        UPDATE reseller_orders SET notified_status = ${order.status}, notify_attempts = 0,
                                   next_notify_at = now()
         WHERE id = ${job.id}`;
      return;
    }
    problem = `HTTP ${code}`;
  } catch (e) {
    problem = (e as Error).message;
  }
  const wait = RETRY_MINUTES[job.notify_attempts - 1];
  logger.warn(
    `Reseller webhook failed (order ${job.order_id}): ${problem} — ` +
      (wait ? `retry in ${wait}m` : 'giving up'),
  );
  await prisma.$executeRaw`
    UPDATE reseller_orders SET next_notify_at = now() + make_interval(mins => ${wait ?? 0}::int)
     WHERE id = ${job.id}`.catch(() => 0);
}

const WEBHOOK_TICK_MS = 5000;

export function startWebhookLoop(): void {
  const tick = async () => {
    await deliverDueWebhooks().catch((e) => logger.error(`Reseller webhook tick failed: ${e.message}`));
    setTimeout(tick, WEBHOOK_TICK_MS).unref();
  };
  void tick();
}
