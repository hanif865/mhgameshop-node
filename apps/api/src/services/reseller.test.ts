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

async function admin(method: string, path: string, body?: unknown) {
  const res = await fetch(`${root}/admin${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: (await res.json()) as any };
}

const setPricing = (processing_fee: number, prices: { variation_id: number; price: number | null }[] = []) =>
  admin('PUT', `/${reseller}/pricing`, { processing_fee, prices });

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
  m = { prisma, svc, orders };

  await orders.ensureTelegramDiscountColumn();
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
     user_prices, pack_recipes, voucher_pool, reseller_api, reseller_orders RESTART IDENTITY CASCADE`,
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

test('একসাথে অর্ডার এলে একই কোড দুজন পায় না, স্টকের বেশি হলে টাকা ফেরত', async () => {
  const rs = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      call('POST', '/orders', { reference: `VC-${i}`, package_id: String(voucherPack) }),
    ),
  );
  const codes = rs.flatMap((r) => r.json.data?.voucher_codes ?? []);
  assert.deepEqual([...codes].sort(), ['AAA-1', 'BBB-2', 'CCC-3']);
  assert.equal(await balance(), 700);
  assert.equal(await m.prisma.order.count({ where: { status: 'completed' } }), 3);
});

test('পুলের কোড ফুরিয়ে গেলে টাকা ফেরত যায়', async () => {
  await m.prisma.$executeRaw`INSERT INTO pack_recipes (variation_id, uc, qty) VALUES (${voucherPack}, 80, 1)`;
  await m.prisma.$executeRaw`INSERT INTO voucher_pool (uc, code) VALUES (80, 'POOL-1')`;
  const rs = await Promise.all(
    Array.from({ length: 4 }, (_, i) =>
      call('POST', '/orders', { reference: `VP-${i}`, package_id: String(voucherPack) }),
    ),
  );
  assert.deepEqual(rs.flatMap((r) => r.json.data?.voucher_codes ?? []), ['POOL-1']);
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

test('অর্ডার বাতিল হলে ফি-ও ফেরত যায়', async () => {
  await setPricing(0.5);
  await m.prisma.$executeRaw`INSERT INTO pack_recipes (variation_id, uc, qty) VALUES (${voucherPack}, 80, 1)`;
  await m.prisma.$executeRaw`INSERT INTO voucher_pool (uc, code) VALUES (80, 'POOL-1')`;
  await Promise.all(
    Array.from({ length: 4 }, (_, i) =>
      call('POST', '/orders', { reference: `FR-${i}`, package_id: String(voucherPack) }),
    ),
  );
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

test('processing অর্ডারে webhook যায় না', async () => {
  await m.svc.setWebhook(reseller, hookUrl);
  await call('POST', '/orders', topupOrder('W-2'));
  await m.svc.deliverDueWebhooks();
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
