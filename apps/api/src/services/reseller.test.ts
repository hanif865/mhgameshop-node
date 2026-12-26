/**
 * রিসেলার API-র ইন্টিগ্রেশন টেস্ট — আসল Postgres লাগে।
 *
 *   TEST_DATABASE_URL=postgresql://…@127.0.0.1:5432/mhgs_test npm test -w @mhgs/api
 *
 * ডাটাবেসে আগে `prisma db push` করা থাকতে হবে। টেস্ট শুরুতেই টেবিল খালি করে, তাই
 * শুধু লোকাল ও নামে "test" আছে এমন ডাটাবেসেই চলে।
 */
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';

const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgresql://unset/unset');
if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !url.pathname.includes('test')) {
  throw new Error('TEST_DATABASE_URL must point to a local database whose name contains "test".');
}
process.env.DATABASE_URL = url.toString();
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-test-secret';

type Mods = {
  prisma: typeof import('../config/database').prisma;
  svc: typeof import('./reseller.service');
  orders: typeof import('./order.service');
  hold: typeof import('./order-hold.service');
};
let m: Mods;
let server: http.Server;
let root = '';
let base = '';
let hookServer: http.Server;
let hookUrl = '';
let hookStatus = 200;
let hooks: { headers: http.IncomingHttpHeaders; raw: string; body: any }[] = [];

let key = '';
let reseller = 0;
let topupPack = 0;
let voucherPack = 0;

async function call(method: string, path: string, body?: unknown, apiKey: string | null = key) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { 'X-API-Key': apiKey } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: (await res.json()) as any };
}

const orderAdmin = (method: string, path: string, body?: unknown) => admin(method, path, body, '/order-admin');

async function admin(method: string, path: string, body?: unknown, at = '/admin') {
  const res = await fetch(`${root}${at}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: (await res.json()) as any };
}

const setPricing = (processing_fee: number, prices: { variation_id: number; price: number | null }[] = []) =>
  admin('PUT', `/${reseller}/pricing`, { processing_fee, prices });

async function refundHeld() {
  const held = await m.prisma.order.findMany({ where: { status: 'hold' } });
  for (const o of held) await m.hold.cancelAndRefundOrder(o.id);
}

const balance = async () =>
  Number((await m.prisma.user.findUniqueOrThrow({ where: { id: reseller } })).balance);

const topupOrder = (reference: string, extra: object = {}) => ({
  reference,
  package_id: String(topupPack),
  account_info: { player_id: '123456789' },
  ...extra,
});

before(async () => {
  const { prisma } = await import('../config/database');
  const svc = await import('./reseller.service');
  const orders = await import('./order.service');
  const hold = await import('./order-hold.service');
  m = { prisma, svc, orders, hold };

  await orders.ensureTelegramDiscountColumn();
  await hold.ensureHoldReasonColumn();
  await svc.ensureResellerTables();
  // এই টেবিলগুলো প্রোডাকশনে হাতে বানানো, কোডে CREATE নেই।
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS user_prices (
    user_id INT, variation_id INT, price NUMERIC(16,2), PRIMARY KEY (user_id, variation_id))`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS pack_recipes (
    id SERIAL PRIMARY KEY, variation_id INT, combo_package_id INT, uc INT, qty INT)`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS voucher_pool (
    id SERIAL PRIMARY KEY, uc INT, code TEXT, status TEXT DEFAULT 'available', note TEXT,
    order_id INT, created_at TIMESTAMP DEFAULT now(), updated_at TIMESTAMP DEFAULT now())`);

  const express = (await import('express')).default;
  const router = (await import('../routes/reseller')).default;
  const { errorHandler } = await import('../middleware/error');
  const app = express();
  app.use(express.json());
  app.use('/api/v1', router);
  // অ্যাডমিন লগইন যাচাই routes/admin/index.ts-এ; এখানে শুধু রাউটটা পরীক্ষা করি।
  app.use('/admin', (await import('../routes/admin/resellers')).default);
  app.use('/order-admin', (await import('../routes/admin/orders')).default);
  app.use('/api/webhook', (await import('../routes/webhook')).default);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `${root}/api/v1`;

  hookServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      hooks.push({ headers: req.headers, raw, body: JSON.parse(raw) });
      res.statusCode = hookStatus;
      res.end('ok');
    });
  });
  hookServer.listen(0, '127.0.0.1');
  await new Promise((r) => hookServer.once('listening', r));
  hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hook`;
});

after(async () => {
  server?.close();
  hookServer?.close();
  await m?.prisma.$disconnect();
  const { redis } = await import('../config/redis');
  redis.disconnect();
  const { queueConnection } = await import('../queue');
  queueConnection.disconnect();
  setTimeout(() => process.exit(), 500).unref();
});

beforeEach(async () => {
  const { prisma, svc } = m;
  hooks = [];
  hookStatus = 200;
  await prisma.$executeRawUnsafe(
    `TRUNCATE users, categories, products, variations, vouchers, orders, transactions, settings,
     auto_vouchers, user_prices, pack_recipes, voucher_pool, reseller_api, reseller_orders RESTART IDENTITY CASCADE`,
  );
  await prisma.setting.create({ data: { key: 'wallet', value: '1' } });
  const { clearSettingsCache } = await import('../utils/settings');
  await clearSettingsCache();

  const user = await prisma.user.create({
    data: { name: 'R', email: 'r@example.test', role: 'reseller', balance: 1000 },
  });
  reseller = user.id;
  const cat = await prisma.category.create({ data: { title: 'Games' } as any });
  const topup = await prisma.product.create({
    data: { categoryId: cat.id, title: 'Free Fire', slug: 'ff', type: 'topup' },
  });
  const voucher = await prisma.product.create({
    data: { categoryId: cat.id, title: 'UniPin', slug: 'up', type: 'voucher' },
  });
  topupPack = (
    await prisma.variation.create({
      data: { productId: topup.id, title: '115 Diamond', price: 80, buyRate: 70, stock: 100 },
    })
  ).id;
  voucherPack = (
    await prisma.variation.create({
      data: { productId: voucher.id, title: '80 UC', price: 100, buyRate: 90, stock: 3 },
    })
  ).id;
  await prisma.voucher.createMany({
    data: ['AAA-1', 'BBB-2', 'CCC-3'].map((code) => ({ variationId: voucherPack, code })),
  });
  key = (await svc.issueApiKey(reseller)).api_key;
});

// ---- কী ----

test('ভুল বা অনুপস্থিত key দিলে 401', async () => {
  assert.equal((await call('GET', '/balance', undefined, null)).status, 401);
  assert.equal((await call('GET', '/balance', undefined, 'mhgs_wrong')).status, 401);
});

test('সঠিক key দিলে ব্যালেন্স দেখায়', async () => {
  const r = await call('GET', '/balance');
  assert.equal(r.status, 200);
  assert.equal(r.json.data.balance, 1000);
});

test('ডাটাবেসে key-এর আসল মান রাখা হয় না', async () => {
  const [row] = await m.prisma.$queryRaw<any[]>`SELECT * FROM reseller_api WHERE user_id = ${reseller}`;
  assert.ok(!JSON.stringify(row).includes(key));
});

test('নতুন key বানালে পুরনোটা অচল হয়', async () => {
  const old = key;
  await m.svc.issueApiKey(reseller);
  assert.equal((await call('GET', '/balance', undefined, old)).status, 401);
});

test('রিসেলার না থাকলে, ব্যান হলে বা API বন্ধ করলে 403', async () => {
  await m.prisma.user.update({ where: { id: reseller }, data: { role: 'user' } });
  assert.equal((await call('GET', '/balance')).status, 403);
  await m.prisma.user.update({ where: { id: reseller }, data: { role: 'reseller', status: 0 } });
  assert.equal((await call('GET', '/balance')).status, 403);
  await m.prisma.user.update({ where: { id: reseller }, data: { status: 1 } });
  await m.svc.setApiEnabled(reseller, false);
  assert.equal((await call('GET', '/balance')).status, 403);
});

test('API বন্ধ থাকা অবস্থায় নতুন key বানিয়ে ঢোকা যায় না', async () => {
  await m.svc.setApiEnabled(reseller, false);
  await assert.rejects(m.svc.issueApiKey(reseller), /disabled/i);
});

// ---- প্রোডাক্ট ----

test('প্রোডাক্ট তালিকার দাম আর অর্ডারে কাটা দাম এক', async () => {
  await m.prisma.$executeRaw`INSERT INTO user_prices VALUES (${reseller}, ${topupPack}, 75)`;
  const list = await call('GET', '/products');
  const pack = list.json.data.flatMap((p: any) => p.packages).find((p: any) => p.id === String(topupPack));
  assert.equal(pack.price, 75);
  const r = await call('POST', '/orders', topupOrder('P-1'));
  assert.equal(r.json.data.amount, 75);
  assert.equal(await balance(), 925);
});

test('কেনা দাম তালিকায় ফাঁস হয় না', async () => {
  assert.ok(!/buy/i.test(JSON.stringify((await call('GET', '/products')).json)));
});

// ---- অর্ডার ----

test('টপআপ অর্ডার ব্যালেন্স কেটে processing হয়', async () => {
  const r = await call('POST', '/orders', topupOrder('T-1'));
  assert.equal(r.status, 201);
  assert.equal(r.json.data.status, 'processing');
  assert.equal(r.json.data.reference, 'T-1');
  assert.equal(await balance(), 920);
  const s = await call('GET', `/orders/${r.json.data.order_id}`);
  assert.equal(s.json.data.status, 'processing');
});

test('ভাউচার অর্ডারে সাথে সাথে কোড আসে', async () => {
  const r = await call('POST', '/orders', {
    reference: 'V-1', package_id: String(voucherPack), quantity: 2,
  });
  assert.equal(r.status, 201);
  assert.equal(r.json.data.status, 'completed');
  assert.deepEqual([...r.json.data.voucher_codes].sort(), ['AAA-1', 'BBB-2']);
  assert.equal(await balance(), 800);
});

test('একই reference আবার পাঠালে একবারই টাকা কাটে', async () => {
  const a = await call('POST', '/orders', topupOrder('D-1'));
  const b = await call('POST', '/orders', topupOrder('D-1'));
  assert.equal(b.status, 200);
  assert.equal(b.json.duplicate, true);
  assert.equal(b.json.data.order_id, a.json.data.order_id);
  assert.equal(await balance(), 920);
});

test('একই reference একসাথে ১০ বার এলেও একটাই অর্ডার', async () => {
  await Promise.all(Array.from({ length: 10 }, () => call('POST', '/orders', topupOrder('D-2'))));
  assert.equal(await m.prisma.order.count(), 1);
  assert.equal(await balance(), 920);
});

test('ব্যালেন্স কম হলে 402, আর টাকা ভরে একই reference আবার চলে', async () => {
  await m.prisma.user.update({ where: { id: reseller }, data: { balance: 10 } });
  const r = await call('POST', '/orders', topupOrder('B-1'));
  assert.equal(r.status, 402);
  assert.equal(await m.prisma.order.count(), 0);
  await m.prisma.user.update({ where: { id: reseller }, data: { balance: 100 } });
  assert.equal((await call('POST', '/orders', topupOrder('B-1'))).status, 201);
  assert.equal(await balance(), 20);
});

test('একসাথে অনেক অর্ডারে ব্যালেন্স মাইনাস হয় না', async () => {
  await m.prisma.user.update({ where: { id: reseller }, data: { balance: 200 } });
  const rs = await Promise.all(
    Array.from({ length: 6 }, (_, i) => call('POST', '/orders', topupOrder(`C-${i}`))),
  );
  assert.equal(rs.filter((r) => r.status === 201).length, 2);
  assert.equal(await balance(), 40);
});

test('player_id ছাড়া টপআপ নেয় না, টাকাও কাটে না', async () => {
  const r = await call('POST', '/orders', { reference: 'N-1', package_id: String(topupPack) });
  assert.equal(r.status, 422);
  assert.equal(await balance(), 1000);
});

test('কাস্টম ফিল্ড থাকলে আবশ্যক ফিল্ড যাচাই হয়', async () => {
  await m.prisma.product.updateMany({
    where: { slug: 'ff' },
    data: { formFields: [{ key: 'email', label: 'Email', type: 'text' }] },
  });
  const bad = await call('POST', '/orders', topupOrder('F-1'));
  assert.equal(bad.status, 422);
  const good = await call('POST', '/orders', topupOrder('F-1', { account_info: { email: 'a@b.c' } }));
  assert.equal(good.status, 201);
});

test('টপআপে quantity ১-এর বেশি নেয় না', async () => {
  assert.equal((await call('POST', '/orders', topupOrder('Q-1', { quantity: 5 }))).status, 422);
});

test('বন্ধ প্যাকেজ অর্ডার করা যায় না', async () => {
  await m.prisma.variation.update({ where: { id: topupPack }, data: { status: 0 } });
  assert.equal((await call('POST', '/orders', topupOrder('X-1'))).status, 404);
});

test('অন্য রিসেলারের অর্ডার দেখা যায় না', async () => {
  const a = await call('POST', '/orders', topupOrder('O-1'));
  const other = await m.prisma.user.create({
    data: { name: 'S', email: 's@example.test', role: 'reseller' },
  });
  const k2 = (await m.svc.issueApiKey(other.id)).api_key;
  assert.equal((await call('GET', `/orders/${a.json.data.order_id}`, undefined, k2)).status, 404);
  assert.equal((await call('GET', '/orders?reference=O-1', undefined, k2)).status, 404);
  assert.equal((await call('GET', '/orders?reference=O-1')).status, 200);
});

test('টপআপ অর্ডারে ভেতরের ভাউচার কোড রিসেলারকে দেখায় না', async () => {
  const a = await call('POST', '/orders', topupOrder('H-1'));
  await m.prisma.order.update({
    where: { id: a.json.data.order_id },
    data: { status: 'completed', voucherCode: 'SECRET-CODE' },
  });
  const s = await call('GET', `/orders/${a.json.data.order_id}`);
  assert.equal(s.json.data.status, 'completed');
  assert.ok(!JSON.stringify(s.json).includes('SECRET-CODE'));
});

test('ভাঙা JSON পাঠালে 500 নয়, 400 আসে', async () => {
  const res = await fetch(`${base}/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': key },
    body: '{bad',
  });
  assert.equal(res.status, 400);
});

test('কম্বো প্যাকেজও অর্ডার করা যায়', async () => {
  const product = await m.prisma.product.findUniqueOrThrow({ where: { slug: 'ff' } });
  const combo = await m.prisma.comboPackage.create({
    data: { productId: product.id, title: 'Combo', price: 150, buyRate: 120, stock: 5 },
  });
  const r = await call('POST', '/orders', topupOrder('CB-1', { package_id: `combo-${combo.id}` }));
  assert.equal(r.status, 201);
  assert.equal(r.json.data.package_id, `combo-${combo.id}`);
  assert.equal(r.json.data.amount, 150);
});

// ---- ভাউচার ডেলিভারি ----

test('একসাথে অর্ডার এলে একই কোড দুজন পায় না, স্টকের বেশিগুলো hold হয়', async () => {
  const rs = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      call('POST', '/orders', { reference: `VC-${i}`, package_id: String(voucherPack) }),
    ),
  );
  const codes = rs.flatMap((r) => r.json.data?.voucher_codes ?? []);
  assert.deepEqual([...codes].sort(), ['AAA-1', 'BBB-2', 'CCC-3']);
  assert.equal(await m.prisma.order.count({ where: { status: 'completed' } }), 3);
  // কিছু অনুরোধ অর্ডার হওয়ার আগেই স্টক-শেষ বলে ফেরে; যেগুলোর টাকা কেটেছে সেগুলো hold
  const held = await m.prisma.order.count({ where: { status: 'hold' } });
  assert.equal(await m.prisma.order.count(), 3 + held);
  assert.equal(await balance(), 700 - 100 * held);
});

test('পুলের কোড ফুরিয়ে গেলে hold হয়, বাতিল করলে টাকা ফেরত যায়', async () => {
  await m.prisma.$executeRaw`INSERT INTO pack_recipes (variation_id, uc, qty) VALUES (${voucherPack}, 80, 1)`;
  await m.prisma.$executeRaw`INSERT INTO voucher_pool (uc, code) VALUES (80, 'POOL-1')`;
  const rs = await Promise.all(
    Array.from({ length: 4 }, (_, i) =>
      call('POST', '/orders', { reference: `VP-${i}`, package_id: String(voucherPack) }),
    ),
  );
  assert.deepEqual(rs.flatMap((r) => r.json.data?.voucher_codes ?? []), ['POOL-1']);
  assert.equal(await m.prisma.order.count({ where: { status: 'cancelled' } }), 0);
  await refundHeld();
  assert.equal(await balance(), 900);
});

// ---- রিসেলার দাম ও প্রসেসিং ফি ----

test('প্রতি অর্ডারে প্রসেসিং ফি দামের সাথে কাটে', async () => {
  assert.equal((await setPricing(0.5)).status, 200);
  const r = await call('POST', '/orders', topupOrder('FEE-1'));
  assert.equal(r.json.data.amount, 80.5);
  assert.equal(r.json.data.processing_fee, 0.5);
  assert.equal(await balance(), 919.5);
});

test('একাধিক ভাউচারের এক অর্ডারে ফি একবারই', async () => {
  await setPricing(0.5);
  const r = await call('POST', '/orders', { reference: 'FEE-2', package_id: String(voucherPack), quantity: 2 });
  assert.equal(r.json.data.amount, 200.5);
  assert.equal(await balance(), 799.5);
});

test('ফি না বসালে কিছু কাটে না', async () => {
  const r = await call('POST', '/orders', topupOrder('FEE-3'));
  assert.equal(r.json.data.amount, 80);
  assert.equal(r.json.data.processing_fee, 0);
});

test('অর্ডার বাতিল করলে ফি-ও ফেরত যায়', async () => {
  await setPricing(0.5);
  await m.prisma.$executeRaw`INSERT INTO pack_recipes (variation_id, uc, qty) VALUES (${voucherPack}, 80, 1)`;
  await m.prisma.$executeRaw`INSERT INTO voucher_pool (uc, code) VALUES (80, 'POOL-1')`;
  await Promise.all(
    Array.from({ length: 4 }, (_, i) =>
      call('POST', '/orders', { reference: `FR-${i}`, package_id: String(voucherPack) }),
    ),
  );
  await refundHeld();
  assert.equal(await balance(), 899.5);
});

test('ফি-সহ টাকা না থাকলে অর্ডার নেয় না', async () => {
  await setPricing(0.5);
  await m.prisma.user.update({ where: { id: reseller }, data: { balance: 80 } });
  assert.equal((await call('POST', '/orders', topupOrder('FEE-4'))).status, 402);
  assert.equal(await balance(), 80);
});

test('ওয়েবসাইট থেকে দিলেও রিসেলারের ফি কাটে, সাধারণ ইউজারের কাটে না', async () => {
  await setPricing(0.5);
  const order = () =>
    m.orders.addOrder({
      userId: reseller, variationId: String(topupPack), paymentMethod: 'wallet', accountInfo: { player_id: '1' },
    });
  await order();
  assert.equal(await balance(), 919.5);
  await m.prisma.user.update({ where: { id: reseller }, data: { role: 'user' } });
  await order();
  assert.equal(await balance(), 839.5);
});

test('অ্যাডমিনের বসানো দাম তালিকায় ও অর্ডারে বসে, সরালে আগের দাম ফেরে', async () => {
  await setPricing(0, [{ variation_id: topupPack, price: 74.5 }]);
  const priceNow = async () =>
    (await call('GET', '/products')).json.data
      .flatMap((p: any) => p.packages)
      .find((p: any) => p.id === String(topupPack)).price;
  assert.equal(await priceNow(), 74.5);
  assert.equal((await call('POST', '/orders', topupOrder('PR-1'))).json.data.amount, 74.5);
  await setPricing(0, [{ variation_id: topupPack, price: null }]);
  assert.equal(await priceNow(), 80);
});

test('অ্যাডমিন সব প্যাকেজের দাম ও ফি একসাথে দেখে', async () => {
  await setPricing(0.25, [{ variation_id: topupPack, price: 75 }]);
  const { status, json } = await admin('GET', `/${reseller}/pricing`);
  assert.equal(status, 200);
  assert.equal(json.data.processing_fee, 0.25);
  assert.equal(json.data.packages.length, 2);
  assert.deepEqual(json.data.packages.find((p: any) => p.id === topupPack), {
    id: topupPack, product: 'Free Fire', title: '115 Diamond', price: 80, buy_rate: 70, reseller_price: 75, active: true,
  });
});

test('কেনা দামের কম দাম নেয় না, বাকি কিছুও সেভ হয় না', async () => {
  const r = await setPricing(5, [
    { variation_id: voucherPack, price: 95 },
    { variation_id: topupPack, price: 60 },
  ]);
  assert.equal(r.status, 422);
  assert.match(r.json.message, /115 Diamond/);
  const { json } = await admin('GET', `/${reseller}/pricing`);
  assert.equal(json.data.processing_fee, 0);
  assert.ok(json.data.packages.every((p: any) => p.reseller_price === null));
});

test('ভুল ফি নেয় না, আর রিসেলার না হলে দাম বসানো যায় না', async () => {
  assert.equal((await setPricing(-1)).status, 422);
  assert.equal((await setPricing(0.555)).status, 422);
  await m.prisma.user.update({ where: { id: reseller }, data: { role: 'user' } });
  assert.equal((await setPricing(1)).status, 404);
});

test('রিসেলার নিজের ফি দেখতে পায়', async () => {
  await setPricing(0.5);
  assert.equal((await call('GET', '/balance')).json.data.processing_fee, 0.5);
  assert.equal((await m.svc.resellerConfig(reseller)).processing_fee, 0.5);
});

// ---- লাভের হিসাব ----

test('একাধিক ভাউচারে প্রতিটার কেনা দাম বাদ দিয়ে লাভ হয়', async () => {
  await call('POST', '/orders', { reference: 'PF-1', package_id: String(voucherPack), quantity: 3 });
  const order = await m.prisma.order.findFirstOrThrow();
  assert.equal(Number(order.amount), 300);
  assert.equal(Number(order.profit), 30); // (100 - 90) × 3
});

test('একাধিক কম্বোতেও প্রতিটার কেনা দাম বাদ যায়', async () => {
  const product = await m.prisma.product.findUniqueOrThrow({ where: { slug: 'ff' } });
  const combo = await m.prisma.comboPackage.create({
    data: { productId: product.id, title: 'Combo', price: 150, buyRate: 120, stock: 5 },
  });
  await m.orders.addOrder({
    userId: reseller, variationId: `combo-${combo.id}`, paymentMethod: 'wallet',
    accountInfo: { player_id: '1' }, quantity: 2,
  });
  assert.equal(Number((await m.prisma.order.findFirstOrThrow()).profit), 60);
});

// ---- hold, বাতিল ও পেমেন্ট ----

async function paidTopup(status: 'processing' | 'autoprocessing' = 'autoprocessing') {
  const { order_id } = await m.orders.addOrder({
    userId: reseller, variationId: String(topupPack), paymentMethod: 'wallet', accountInfo: { player_id: '1' },
  });
  await m.prisma.order.update({ where: { id: order_id }, data: { status } });
  return order_id;
}
const statusOf = async (id: number) =>
  (await m.prisma.order.findUniqueOrThrow({ where: { id } })).status as string;

async function providerSays(rawId: number | string, status: string, message = '') {
  const { topupWebhookUrl } = await import('../utils/topupWebhook');
  const res = await fetch(root + new URL(topupWebhookUrl(rawId)).pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderid: String(rawId), status, message }),
  });
  assert.equal(res.status, 200);
}

test('টপআপ API ব্যর্থ বললে hold হয়, cancel বা টাকা ফেরত নয়', async () => {
  const id = await paidTopup();
  await providerSays(id, 'failed', 'Invalid Player ID');
  assert.equal(await statusOf(id), 'hold');
  assert.equal(await balance(), 920);
  const { json } = await orderAdmin('GET', `/${id}`);
  assert.equal(json.data.holdReason, 'Invalid Player ID');
});

test('hold-এ থাকা অর্ডারের সফল ফল পরে এলে completed হয়', async () => {
  const id = await paidTopup();
  await providerSays(id, 'failed', 'timeout');
  await providerSays(id, 'success');
  assert.equal(await statusOf(id), 'completed');
});

test('ভাগ হওয়া অর্ডারের এক ভাগ ব্যর্থ হলে অন্য ভাগের সফল ফলে completed হয় না', async () => {
  const id = await paidTopup();
  await providerSays(`${id}-b1`, 'failed', 'Consumed Voucher');
  await providerSays(`${id}-b2`, 'success');
  assert.equal(await statusOf(id), 'hold');
});

test('সব চেষ্টা শেষ হলে hold হয়, কিন্তু শেষ হয়ে যাওয়া অর্ডার বদলায় না', async () => {
  const a = await paidTopup('processing');
  assert.equal(await m.hold.holdOrder(a, 'PinBot: down'), true);
  assert.equal(await statusOf(a), 'hold');
  const b = await paidTopup();
  await providerSays(b, 'success');
  assert.equal(await m.hold.holdOrder(b, 'late error'), false);
  assert.equal(await statusOf(b), 'completed');
});

test('অ্যাডমিন hold অর্ডার বাতিল করলে টাকা একবারই ফেরত যায়', async () => {
  const id = await paidTopup();
  await m.hold.holdOrder(id, 'x');
  const rs = await Promise.all([1, 2, 3].map(() => orderAdmin('POST', `/${id}/cancel`)));
  assert.equal(rs.filter((r) => r.status === 200).length, 1);
  assert.equal(await statusOf(id), 'cancelled');
  assert.equal(await balance(), 1000);
});

test('পেমেন্ট না হওয়া অর্ডার pending থাকে, বাতিল করলে টাকা যোগ হয় না', async () => {
  await m.prisma.user.update({ where: { id: reseller }, data: { balance: 10 } });
  await assert.rejects(
    m.orders.addOrder({ userId: reseller, variationId: String(topupPack), paymentMethod: 'wallet', accountInfo: { player_id: '1' } }),
  );
  const o = await m.prisma.order.findFirstOrThrow();
  assert.equal(o.status, 'pending');
  assert.equal((await orderAdmin('POST', `/${o.id}/cancel`)).status, 200);
  assert.equal(await balance(), 10);
});

test('স্ট্যাটাস তালিকা থেকে cancelled করে টাকা আটকে রাখা যায় না', async () => {
  const id = await paidTopup();
  assert.equal((await orderAdmin('PUT', `/${id}`, { status: 'cancelled' })).status, 422);
  assert.equal(await statusOf(id), 'autoprocessing');
});

test('বিক্রি হওয়া ভাউচারের অর্ডার বাতিল করলেও দেওয়া কোড স্টকে ফেরে না', async () => {
  await m.prisma.$executeRaw`INSERT INTO pack_recipes (variation_id, uc, qty) VALUES (${voucherPack}, 80, 1)`;
  await m.prisma.$executeRaw`INSERT INTO voucher_pool (uc, code) VALUES (80, 'POOL-1')`;
  const r = await call('POST', '/orders', { reference: 'RF-1', package_id: String(voucherPack) });
  assert.equal(r.json.data.status, 'completed');
  await m.hold.cancelAndRefundOrder(r.json.data.order_id);
  const [row] = await m.prisma.$queryRaw<{ status: string }[]>`SELECT status FROM voucher_pool`;
  assert.equal(row.status, 'sold');
  assert.equal(await balance(), 1000);
});

test('প্রোভাইডার সাথে সাথে না করলে hold হয়, ভাউচার আবার ব্যবহার করা যায়', async () => {
  const provider = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: 'failed', message: 'Plan expired' }));
  });
  provider.listen(0, '127.0.0.1');
  await new Promise((r) => provider.once('listening', r));
  const url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  try {
    await m.prisma.setting.createMany({
      data: [
        { key: 'enable_auto_topup', value: '1' },
        { key: 'topup_gateway', value: 'pinbot' },
        { key: 'pinbot_api_key', value: 'test' },
        { key: 'pinbot_base_url', value: url },
      ],
    });
    await (await import('../utils/settings')).clearSettingsCache();
    await m.prisma.variation.update({ where: { id: topupPack }, data: { automatic: true } });
    await m.prisma.autoVoucher.create({ data: { variationId: topupPack, code: 'AUTO-1' } as any });
    const id = await paidTopup('processing');
    await m.orders.runAutoTopup(await m.orders.loadOrder(id));
    assert.equal(await statusOf(id), 'hold');
    assert.equal(await balance(), 920);
    assert.match((await orderAdmin('GET', `/${id}`)).json.data.holdReason, /Plan expired/);
    assert.equal(await m.prisma.autoVoucher.count({ where: { status: 'available' } }), 1);
  } finally {
    provider.close();
  }
});

test('কম্বোর সব অংশ ব্যর্থ হলে hold হয়', async () => {
  const product = await m.prisma.product.findUniqueOrThrow({ where: { slug: 'ff' } });
  const combo = await m.prisma.comboPackage.create({
    data: { productId: product.id, title: 'Combo', price: 150, buyRate: 120, stock: 5 },
  });
  await m.prisma.comboPackageItem.create({ data: { comboPackageId: combo.id, title: 'A', quantity: 1 } as any });
  const { order_id } = await m.orders.addOrder({
    userId: reseller, variationId: `combo-${combo.id}`, paymentMethod: 'wallet', accountInfo: { player_id: '1' },
  });
  assert.equal(await statusOf(order_id), 'hold');
  assert.equal(await balance(), 850);
});

// ---- ড্যাশবোর্ড ----

test('দিন, সপ্তাহ ও মাস বাংলাদেশের সময়ে শুরু হয়', async () => {
  const { periodStarts } = await import('./sales.service');
  // রবিবার ২৭ ডিসেম্বর ২০২৬, ঢাকায় রাত ২টা (UTC-তে তখনো ২৬ তারিখ)
  const p = periodStarts(new Date('2026-12-26T20:00:00Z'));
  assert.equal(p.today.toISOString(), '2026-12-26T18:00:00.000Z');
  assert.equal(p.week.toISOString(), '2026-12-25T18:00:00.000Z'); // শনিবার
  assert.equal(p.month.toISOString(), '2026-11-30T18:00:00.000Z');
});

test('সেল ও লাভ-লসে শুধু completed অর্ডার, সময় অনুযায়ী ধরা হয়', async () => {
  const { salesSummary } = await import('./sales.service');
  const now = new Date('2026-12-23T06:00:00Z'); // বুধবার দুপুর
  const add = (createdAt: string, amount: number, profit: number, status = 'completed') =>
    m.prisma.order.create({
      data: { userId: reseller, amount, profit, status: status as any, quantity: 1, trackId: createdAt + amount, createdAt: new Date(createdAt) } as any,
    });
  await add('2026-12-23T01:00:00Z', 100, 10); // আজ
  await add('2026-12-23T02:00:00Z', 50, -20); // আজ, লসে
  await add('2026-12-23T03:00:00Z', 999, 99, 'hold');
  await add('2026-12-23T03:00:00Z', 998, 99, 'cancelled');
  await add('2026-12-20T06:00:00Z', 200, 30); // এই সপ্তাহে
  await add('2026-12-05T06:00:00Z', 400, 40); // এই মাসে
  await add('2026-11-20T06:00:00Z', 800, 80); // আগের মাসে
  const s = await salesSummary(now);
  assert.deepEqual([s.today.orders, s.today.sales, s.today.profit, s.today.loss, s.today.net], [2, 150, 10, 20, -10]);
  assert.deepEqual([s.week.orders, s.week.sales, s.week.net], [3, 350, 20]);
  assert.deepEqual([s.month.orders, s.month.sales, s.month.net], [4, 750, 60]);
});

// ---- webhook ----

async function completeTopup(reference: string) {
  const a = await call('POST', '/orders', topupOrder(reference));
  await m.prisma.order.update({ where: { id: a.json.data.order_id }, data: { status: 'completed' } });
  return a.json.data.order_id as number;
}

test('অর্ডার শেষ হলে সই করা webhook একবারই যায়', async () => {
  const { webhook_secret } = await m.svc.setWebhook(reseller, hookUrl);
  const id = await completeTopup('W-1');
  await m.svc.deliverDueWebhooks();
  await m.svc.deliverDueWebhooks();
  assert.equal(hooks.length, 1);
  const h = hooks[0];
  assert.equal(h.body.event, 'order.completed');
  assert.equal(h.body.data.order_id, id);
  assert.equal(h.body.data.reference, 'W-1');
  const sig = createHmac('sha256', webhook_secret!)
    .update(`${h.headers['x-mhgs-timestamp']}.${h.raw}`)
    .digest('hex');
  assert.equal(h.headers['x-mhgs-signature'], sig);
});

test('hold অর্ডার রিসেলারের কাছে processing-ই থাকে, webhook যায় না', async () => {
  await m.svc.setWebhook(reseller, hookUrl);
  await call('POST', '/orders', topupOrder('W-2'));
  await m.svc.deliverDueWebhooks();
  await m.prisma.order.updateMany({ data: { status: 'hold' } });
  await m.svc.deliverDueWebhooks();
  assert.equal((await call('GET', '/orders?reference=W-2')).json.data.status, 'processing');
  assert.equal(hooks.length, 0);
});

test('webhook ব্যর্থ হলে পরে আবার চেষ্টা করে', async () => {
  await m.svc.setWebhook(reseller, hookUrl);
  await completeTopup('W-3');
  hookStatus = 500;
  await m.svc.deliverDueWebhooks();
  await m.svc.deliverDueWebhooks(); // এখনো সময় হয়নি
  assert.equal(hooks.length, 1);
  hookStatus = 200;
  await m.prisma.$executeRaw`UPDATE reseller_orders SET next_notify_at = now()`;
  await m.svc.deliverDueWebhooks();
  assert.equal(hooks.length, 2);
});

test('পরে webhook বসালে পুরনো শেষ হওয়া অর্ডার আবার পাঠায় না', async () => {
  await completeTopup('W-4');
  await m.svc.setWebhook(reseller, hookUrl);
  await m.svc.deliverDueWebhooks();
  assert.equal(hooks.length, 0);
});

// ---- নিজের সাজানো প্যাকেজ (এক অনুরোধে একাধিক প্যাকেজ) ----

const bundle = (reference: string, ...ids: number[]) => ({
  reference,
  items: ids.map((id) => ({ package_id: String(id) })),
  account_info: { player_id: '123456789' },
});

async function secondTopup() {
  const product = await m.prisma.product.findUniqueOrThrow({ where: { slug: 'ff' } });
  const v = await m.prisma.variation.create({
    data: { productId: product.id, title: '50 Diamond', price: 40, buyRate: 35, stock: 100 },
  });
  return v.id;
}

test('দুই প্যাকেজের কোড দিলে দুটো আলাদা অর্ডার হয়, টাকা একসাথে কাটে', async () => {
  await setPricing(0.5);
  const other = await secondTopup();
  const r = await call('POST', '/orders', bundle('BN-1', topupPack, other));
  assert.equal(r.status, 201);
  assert.equal(r.json.data.reference, 'BN-1');
  assert.equal(r.json.data.status, 'processing');
  assert.deepEqual(r.json.data.items.map((i: any) => i.package), ['115 Diamond', '50 Diamond']);
  assert.equal(r.json.data.amount, 121); // 80 + 40 + প্রতি অর্ডারে 0.5
  assert.equal(r.json.data.processing_fee, 1);
  assert.equal(await balance(), 879);
  const orders = await m.prisma.order.findMany();
  assert.equal(orders.length, 2);
  assert.ok(orders.every((o) => (o.accountInfo as any).player_id === '123456789'));
  assert.equal(await m.prisma.transaction.count(), 2);
});

test('একই প্যাকেজ দুবার দিলেও দুটো অর্ডার হয়', async () => {
  const r = await call('POST', '/orders', bundle('BN-2', topupPack, topupPack));
  assert.equal(r.json.data.items.length, 2);
  assert.equal(await balance(), 840);
});

test('সবগুলোর টাকা না থাকলে একটাও অর্ডার হয় না, টাকা ভরলে আবার চলে', async () => {
  await m.prisma.user.update({ where: { id: reseller }, data: { balance: 100 } });
  assert.equal((await call('POST', '/orders', bundle('BN-3', topupPack, topupPack))).status, 402);
  assert.equal(await m.prisma.order.count(), 0);
  assert.equal(await balance(), 100);
  await m.prisma.user.update({ where: { id: reseller }, data: { balance: 200 } });
  assert.equal((await call('POST', '/orders', bundle('BN-3', topupPack, topupPack))).status, 201);
  assert.equal(await balance(), 40);
});

test('একটা প্যাকেজ অচল হলে কোনো অর্ডার হয় না, reference-ও মুক্ত থাকে', async () => {
  assert.equal((await call('POST', '/orders', bundle('BN-4', topupPack, 9999))).status, 404);
  const out = await secondTopup();
  await m.prisma.variation.update({ where: { id: out }, data: { stock: 0 } });
  assert.equal((await call('POST', '/orders', bundle('BN-4', topupPack, out))).status, 422);
  assert.equal(await m.prisma.order.count(), 0);
  assert.equal(await balance(), 1000);
  assert.equal((await call('POST', '/orders', bundle('BN-4', topupPack))).status, 201);
});

test('একই সাজানো প্যাকেজ একসাথে ১০ বার এলেও একবারই অর্ডার হয়', async () => {
  const other = await secondTopup();
  await Promise.all(Array.from({ length: 10 }, () => call('POST', '/orders', bundle('BN-5', topupPack, other))));
  assert.equal(await m.prisma.order.count(), 2);
  assert.equal(await balance(), 880);
  const again = await call('POST', '/orders', bundle('BN-5', topupPack, other));
  assert.equal(again.status, 200);
  assert.equal(again.json.duplicate, true);
  assert.equal(again.json.data.items.length, 2);
});

test('সার্ভার মাঝপথে থেমে গেলে ২ মিনিট পর একই reference আবার নেওয়া যায়', async () => {
  // প্রথম অংশের অর্ডার তৈরি হয়েছিল, দ্বিতীয়টার আগেই বন্ধ
  const { order_id } = await m.orders.addOrder({
    userId: reseller, variationId: String(topupPack), paymentMethod: 'wallet',
    accountInfo: { player_id: '1' }, deferPayment: true,
  });
  await m.prisma.$executeRaw`
    INSERT INTO reseller_orders (user_id, reference, item_no, bundle, order_id, created_at)
    VALUES (${reseller}, 'BN-6', 1, true, ${order_id}, now()), (${reseller}, 'BN-6', 2, true, NULL, now())`;
  assert.equal((await call('POST', '/orders', bundle('BN-6', topupPack, topupPack))).status, 409);
  await m.prisma.$executeRaw`UPDATE reseller_orders SET created_at = now() - interval '3 minutes'`;
  assert.equal((await call('POST', '/orders', bundle('BN-6', topupPack, topupPack))).status, 201);
  assert.equal(await m.prisma.order.count(), 2);
  assert.equal(await balance(), 840);
});

test('টপআপ আর ভাউচার একসাথে দিলে ভাউচারের কোড সাথে সাথে আসে', async () => {
  const r = await call('POST', '/orders', {
    reference: 'BN-7',
    items: [{ package_id: topupPack }, { package_id: voucherPack, quantity: 2 }],
    account_info: { player_id: '1' },
  });
  assert.equal(r.json.data.status, 'processing');
  assert.equal(r.json.data.items[1].status, 'completed');
  assert.equal(r.json.data.items[1].voucher_codes.length, 2);
  assert.equal(await balance(), 720);
});

test('সাজানো প্যাকেজের webhook-এ পুরো অবস্থা যায়', async () => {
  await m.svc.setWebhook(reseller, hookUrl);
  const r = await call('POST', '/orders', bundle('BN-8', topupPack, topupPack));
  const [a, b] = r.json.data.items.map((i: any) => i.order_id);
  await m.prisma.order.update({ where: { id: a }, data: { status: 'completed' } });
  await m.svc.deliverDueWebhooks();
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].body.event, 'bundle.updated');
  assert.equal(hooks[0].body.data.reference, 'BN-8');
  assert.equal(hooks[0].body.data.status, 'processing');
  assert.deepEqual(hooks[0].body.data.items.map((i: any) => i.status), ['completed', 'processing']);
  await m.prisma.order.update({ where: { id: b }, data: { status: 'completed' } });
  await m.svc.deliverDueWebhooks();
  await m.svc.deliverDueWebhooks();
  assert.equal(hooks.length, 2);
  assert.equal(hooks[1].body.data.status, 'completed');
});

test('সাজানো প্যাকেজের অবস্থা: একটা বাতিল হলে partial, সব বাতিল হলে cancelled', async () => {
  const r = await call('POST', '/orders', bundle('BN-9', topupPack, topupPack));
  const [a, b] = r.json.data.items.map((i: any) => i.order_id);
  const statusNow = async () => (await call('GET', '/orders?reference=BN-9')).json.data.status;
  await m.prisma.order.update({ where: { id: a }, data: { status: 'cancelled' } });
  assert.equal(await statusNow(), 'processing');
  await m.prisma.order.update({ where: { id: b }, data: { status: 'completed' } });
  assert.equal(await statusNow(), 'partial');
  await m.prisma.order.update({ where: { id: b }, data: { status: 'cancelled' } });
  assert.equal(await statusNow(), 'cancelled');
});

test('package_id ও items একসাথে, কোনোটাই না, বা ১০টার বেশি নেয় না', async () => {
  assert.equal((await call('POST', '/orders', { ...bundle('BN-10', topupPack), package_id: '1' })).status, 422);
  assert.equal((await call('POST', '/orders', { reference: 'BN-10' })).status, 422);
  assert.equal((await call('POST', '/orders', { reference: 'BN-10', items: [] })).status, 422);
  assert.equal((await call('POST', '/orders', bundle('BN-10', ...Array(11).fill(topupPack)))).status, 422);
  assert.equal(await m.prisma.order.count(), 0);
});

test('ভেতরের নেটওয়ার্কের ঠিকানা চেনা যায়', async () => {
  const { isPrivateAddress } = await import('../utils/safePost');
  for (const ip of ['127.0.0.1', '10.0.0.5', '172.18.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1'])
    assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '104.21.5.5', '2606:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('প্রোডাকশনে http বা ভেতরের ঠিকানার webhook নেয় না', async () => {
  const { assertPublicHttpsUrl } = await import('../utils/safePost');
  assert.throws(() => assertPublicHttpsUrl('http://shop.example.com/hook'));
  assert.throws(() => assertPublicHttpsUrl('https://127.0.0.1/hook'));
  assert.throws(() => assertPublicHttpsUrl('https://[::1]/hook'));
  assert.doesNotThrow(() => assertPublicHttpsUrl('https://shop.example.com/hook'));
});
