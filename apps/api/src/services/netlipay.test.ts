/**
 * পেমেন্ট গেটওয়ে বাছাই ও NetliPay-এর ইন্টিগ্রেশন টেস্ট — আসল Postgres, নকল NetliPay সার্ভার।
 * চালানোর নিয়ম ও সতর্কতা reseller.test.ts-এর মতোই।
 */
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';

const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgresql://unset/unset');
if (
  !['127.0.0.1', 'localhost'].includes(url.hostname) ||
  !url.pathname.includes('test')
) {
  throw new Error(
    'TEST_DATABASE_URL must point to a local database whose name contains "test".',
  );
}
process.env.DATABASE_URL = url.toString();
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-test-secret';
process.env.WEB_URL = 'https://shop.test';
process.env.APP_URL = 'https://api.shop.test';

const LIVE_KEY = 'nlp_live_abc';
const SECRET = 'whsec_test';

let prisma: typeof import('../config/database').prisma;
let root = '';
let gatewayUrl = '';
let server: http.Server;
let gateway: http.Server;
let creates: { headers: http.IncomingHttpHeaders; path: string; body: any }[] = [];
let createReply: { status: number; json: any } | null = null;
let payments: Record<string, any> = {};
let customer = 0;
let admin = 0;
let pack = 0;
let ip = 0;

const listen = async (s: http.Server) => {
  s.listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

before(async () => {
  ({ prisma } = await import('../config/database'));
  const orders = await import('./order.service');
  await orders.ensureTelegramDiscountColumn();
  await orders.ensureSpecialProductColumns();
  await (await import('./order-hold.service')).ensureHoldReasonColumn();
  await (await import('./reseller.service')).ensureResellerTables();
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS user_prices (
    user_id INT, variation_id INT, price NUMERIC(16,2), PRIMARY KEY (user_id, variation_id))`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS pack_recipes (
    id SERIAL PRIMARY KEY, variation_id INT, combo_package_id INT, uc INT, qty INT)`);

  const express = (await import('express')).default;
  const { errorHandler } = await import('../middleware/error');
  const { jsonBody } = await import('../middleware/jsonBody');
  const app = express();
  app.set('trust proxy', 1);
  app.use(jsonBody);
  app.use('/api/orders', (await import('../routes/orders')).default);
  app.use('/api/deposits', (await import('../routes/deposits')).default);
  app.use('/api/webhook', (await import('../routes/webhook')).default);
  app.use('/admin/settings', (await import('../routes/admin/settings')).default);
  app.use(errorHandler);
  server = http.createServer(app);
  root = await listen(server);

  // নকল NetliPay ও UddoktaPay — দুটোই এক সার্ভারে, path দেখে আলাদা
  gateway = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const send = (status: number, json: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      const path = req.url ?? '';
      if (path === '/api/checkout-v2') {
        creates.push({ headers: req.headers, path, body: JSON.parse(raw) });
        return send(200, { payment_url: 'https://uddokta.test/pay' });
      }
      if (path === '/api/v1/checkout/create') {
        creates.push({ headers: req.headers, path, body: JSON.parse(raw) });
        if (createReply) return send(createReply.status, createReply.json);
        return send(201, {
          status: true,
          data: { payment_id: 'p1', payment_url: 'https://netli.test/pay/p1' },
        });
      }
      const p = payments[path.replace('/api/v1/checkout/status/', '')];
      if (p && req.headers['rt-netlipay-api-key'] === LIVE_KEY)
        return send(200, { status: true, data: p });
      return send(404, { status: false, code: 'NOT_FOUND', message: 'No such payment.' });
    });
  });
  gatewayUrl = await listen(gateway);
});

after(async () => {
  server?.close();
  gateway?.close();
  await prisma?.$disconnect();
  (await import('../config/redis')).redis.disconnect();
  (await import('../queue')).queueConnection.disconnect();
  setTimeout(() => process.exit(), 500).unref();
});

async function settings(values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) {
    await prisma.setting.upsert({
      where: { key },
      update: { value },
      create: { key, value },
    });
  }
  await (await import('../utils/settings')).clearSettingsCache();
}

beforeEach(async () => {
  creates = [];
  createReply = null;
  payments = {};
  await prisma.$executeRawUnsafe(
    `TRUNCATE users, categories, products, variations, orders, transactions, deposits, settings,
     idempotency_keys, user_prices, pack_recipes RESTART IDENTITY CASCADE`,
  );
  await settings({
    wallet: '1',
    payment_gateway: 'netlipay',
    netlipay_base_url: `${gatewayUrl}/`,
    netlipay_api_key: LIVE_KEY,
    netlipay_webhook_secret: SECRET,
    uddoktapay_api_url: gatewayUrl,
    uddoktapay_api_key: 'uk',
  });
  customer = (
    await prisma.user.create({ data: { name: 'Rahim', email: 'c@example.test' } })
  ).id;
  admin = (
    await prisma.user.create({
      data: { name: 'Boss', email: 'a@example.test', role: 'admin' },
    })
  ).id;
  const cat = await prisma.category.create({ data: { title: 'Games' } as any });
  const product = await prisma.product.create({
    data: { categoryId: cat.id, title: 'Free Fire', slug: 'ff', type: 'topup' },
  });
  pack = (
    await prisma.variation.create({
      data: {
        productId: product.id,
        title: '115 Diamond',
        price: 80,
        buyRate: 70,
        stock: 100,
      },
    })
  ).id;
});

async function post(path: string, body: unknown, userId = customer, role = 'user') {
  const res = await fetch(root + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': `10.0.0.${++ip % 250}`, // অর্ডারের rate limit এড়াতে
      Authorization: `Bearer ${jwt.sign({ sub: userId, role }, process.env.JWT_SECRET!)}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

const buy = (payment_method = 'instant', userId = customer, role = 'user') =>
  post(
    '/api/orders',
    {
      variation_id: String(pack),
      payment_method,
      account_info: { player_id: '1' },
      idempotency_key: randomUUID(),
    },
    userId,
    role,
  );

/** অর্ডার বা ডিপোজিট শুরু করে NetliPay-কে পাঠানো order_id-টা ফেরত দেয়। */
async function startOrder() {
  const r = await buy();
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { id: r.json.order_id as number, ref: creates.at(-1)!.body.order_id as string };
}
async function startDeposit(amount = 500) {
  const r = await post('/api/deposits/initiate', { amount });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return {
    id: r.json.data.deposit_id as number,
    ref: creates.at(-1)!.body.order_id as string,
  };
}

async function hook(
  body: Record<string, unknown>,
  opts: { secret?: string; signature?: string } = {},
) {
  const raw = JSON.stringify(body, null, 1); // JSON.parse→stringify করলে বদলে যায় এমন body
  const signature =
    opts.signature ??
    createHmac('sha256', opts.secret ?? SECRET)
      .update(raw)
      .digest('hex');
  const res = await fetch(`${root}/api/webhook/netlipay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-NetliPay-Signature': signature },
    body: raw,
  });
  return res.status;
}
const paid = (ref: string, amount: number, extra: Record<string, unknown> = {}) => ({
  event_id: randomUUID(),
  event: 'payment.completed',
  test: false,
  payment_id: 'p1',
  order_id: ref,
  amount,
  received_amount: amount,
  status: 'COMPLETED',
  provider: 'BKASH',
  trx_id: 'BKG49182KA',
  verification: 'AUTO',
  ...extra,
});

const orderStatus = async (id: number) =>
  (await prisma.order.findUniqueOrThrow({ where: { id } })).status;
const balance = async (id = customer) =>
  Number((await prisma.user.findUniqueOrThrow({ where: { id } })).balance);
const back = async (query: string) =>
  (
    await fetch(`${root}/api/webhook/netlipay/callback?${query}`, { redirect: 'manual' })
  ).headers.get('location');

// ---- গেটওয়ে বাছাই ----

test('অ্যাডমিনে netlipay বাছা থাকলে অর্ডার NetliPay-তে যায়', async () => {
  const r = await buy();
  assert.equal(r.status, 201);
  assert.equal(r.json.redirect_url, 'https://netli.test/pay/p1');
  assert.equal(creates.length, 1);
  const { path, headers, body } = creates[0];
  assert.equal(path, '/api/v1/checkout/create');
  assert.equal(headers['rt-netlipay-api-key'], LIVE_KEY);
  assert.equal(body.amount, 80);
  assert.equal(body.webhook_url, 'https://api.shop.test/api/webhook/netlipay');
  assert.equal(body.redirect_url, 'https://api.shop.test/api/webhook/netlipay/callback');
  assert.equal((await prisma.order.findFirstOrThrow()).paymentMethod, 'netlipay');
});

test('অ্যাডমিনে uddoktapay বাছা থাকলে UddoktaPay-তে যায়', async () => {
  await settings({ payment_gateway: 'uddoktapay' });
  assert.equal((await buy()).json.redirect_url, 'https://uddokta.test/pay');
  assert.equal(creates[0].path, '/api/checkout-v2');
});

test('কিছু বাছা না থাকলে আগের মতোই UddoktaPay', async () => {
  await prisma.setting.delete({ where: { key: 'payment_gateway' } });
  await settings({});
  assert.equal((await buy()).json.redirect_url, 'https://uddokta.test/pay');
});

test('পুরনো অ্যাপ uddoktapay পাঠালেও অ্যাডমিনের বাছা গেটওয়েই চলে', async () => {
  assert.equal((await buy('uddoktapay')).json.redirect_url, 'https://netli.test/pay/p1');
});

test('ফান্ড যোগও বাছা গেটওয়ে দিয়ে হয়', async () => {
  const d = await startDeposit();
  assert.equal(creates[0].body.amount, 500);
  assert.equal(
    (await prisma.deposit.findUniqueOrThrow({ where: { id: d.id } })).paymentMethod,
    'netlipay',
  );
});

test('একই নম্বরের অর্ডার ও ডিপোজিটের order_id আলাদা', async () => {
  const o = await startOrder();
  const d = await startDeposit();
  assert.equal(o.id, d.id);
  assert.notEqual(o.ref, d.ref);
});

test('NetliPay ভুল ফেরত দিলে কাস্টমার পরিষ্কার বার্তা পায়, ভেতরের কথা নয়', async () => {
  createReply = {
    status: 401,
    json: {
      status: false,
      code: 'API_KEY_INVALID',
      message: 'Invalid or inactive API key.',
    },
  };
  const r = await buy();
  assert.equal(r.status, 502);
  assert.match(r.json.message, /পেমেন্ট/);
  assert.doesNotMatch(r.json.message, /API key/);
});

test('NetliPay-এর তথ্য অসম্পূর্ণ থাকলে অ্যাডমিন সেটা চালু করতে পারে না', async () => {
  await settings({ payment_gateway: 'uddoktapay', netlipay_webhook_secret: '' });
  const put = (body: object) =>
    fetch(`${root}/admin/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  assert.equal((await put({ payment_gateway: 'netlipay' })).status, 422);
  assert.equal((await put({ payment_gateway: 'paypal' })).status, 422);
  assert.equal((await buy()).json.redirect_url, 'https://uddokta.test/pay');
  assert.equal(
    (await put({ payment_gateway: 'netlipay', netlipay_webhook_secret: SECRET })).status,
    200,
  );
  assert.equal((await buy()).json.redirect_url, 'https://netli.test/pay/p1');
});

// ---- webhook ----

test('সঠিক সইয়ের webhook অর্ডার চালু করে, একবারই', async () => {
  const o = await startOrder();
  const codes = await Promise.all(Array.from({ length: 5 }, () => hook(paid(o.ref, 80))));
  assert.deepEqual(codes, [200, 200, 200, 200, 200]);
  assert.equal(await orderStatus(o.id), 'processing');
  const trx = await prisma.transaction.findMany();
  assert.equal(trx.length, 1);
  assert.equal(trx[0].transactionId, 'BKG49182KA');
  assert.equal(await balance(), 0);
});

test('ভুল বা ফাঁকা সইয়ের webhook কিছুই বদলায় না', async () => {
  const o = await startOrder();
  assert.equal(await hook(paid(o.ref, 80), { secret: 'wrong' }), 401);
  assert.equal(await hook(paid(o.ref, 80), { signature: '' }), 401);
  await settings({ netlipay_webhook_secret: '' });
  assert.equal(await hook(paid(o.ref, 80), { secret: '' }), 401);
  assert.equal(await orderStatus(o.id), 'pending');
});

test('webhook ডিপোজিট একবারই ব্যালেন্সে যোগ করে', async () => {
  const d = await startDeposit();
  await Promise.all(Array.from({ length: 5 }, () => hook(paid(d.ref, 500))));
  assert.equal(await balance(), 500);
});

test('completed ছাড়া অন্য ঘটনায় কিছু বদলায় না', async () => {
  const o = await startOrder();
  for (const event of ['payment.expired', 'payment.cancelled', 'payment.refunded']) {
    assert.equal(await hook(paid(o.ref, 80, { event })), 200);
  }
  assert.equal(await orderStatus(o.id), 'pending');
});

test('গেটওয়ে বদলানোর পরেও আগের NetliPay পেমেন্ট সম্পন্ন হয়', async () => {
  const o = await startOrder();
  await settings({ payment_gateway: 'uddoktapay' });
  assert.equal(await hook(paid(o.ref, 80)), 200);
  assert.equal(await orderStatus(o.id), 'processing');
});

test('অর্ডারের দামের চেয়ে কম টাকা এলে ডেলিভারি হয় না, টাকা ওয়ালেটে যায়', async () => {
  const o = await startOrder();
  const body = paid(o.ref, 80, { received_amount: 50, verification: 'MISMATCH' });
  assert.equal(await hook(body), 200);
  assert.equal(await hook(body), 200);
  assert.equal(await orderStatus(o.id), 'pending');
  assert.equal(await balance(), 50);
});

test('ডিপোজিটে যত টাকা এসেছে ততটাই যোগ হয়', async () => {
  const d = await startDeposit(500);
  await hook(paid(d.ref, 500, { received_amount: 300, verification: 'MISMATCH' }));
  assert.equal(await balance(), 300);
});

test('বাতিল হওয়া অর্ডারের টাকা পরে এলে ওয়ালেটে যায়', async () => {
  const o = await startOrder();
  await prisma.order.update({ where: { id: o.id }, data: { status: 'cancelled' } });
  await Promise.all([hook(paid(o.ref, 80)), hook(paid(o.ref, 80))]);
  assert.equal(await orderStatus(o.id), 'cancelled');
  assert.equal(await balance(), 80);
});

// ---- test mode: TEST দিয়ে শুরু যেকোনো TrxID-তেই পেমেন্ট "সফল" হয় ----

test('test key থাকলে সাধারণ কাস্টমার পেমেন্ট শুরু করতে পারে না, অ্যাডমিন পারে', async () => {
  await settings({ netlipay_api_key: 'nlp_test_abc' });
  assert.equal((await buy()).status, 503);
  assert.equal((await post('/api/deposits/initiate', { amount: 100 })).status, 503);
  assert.equal(creates.length, 0);
  assert.equal((await buy('instant', admin, 'admin')).status, 201);
});

test('test পেমেন্টে সাধারণ কাস্টমারের অর্ডার বা ব্যালেন্স বদলায় না', async () => {
  const o = await startOrder();
  const d = await startDeposit();
  await hook(paid(o.ref, 80, { test: true, trx_id: 'TEST12345' }));
  await hook(paid(d.ref, 500, { test: true, trx_id: 'TEST12345' }));
  assert.equal(await orderStatus(o.id), 'pending');
  assert.equal(await balance(), 0);
});

test('অ্যাডমিন একই TEST TrxID দিয়ে বারবার পরীক্ষা করতে পারে', async () => {
  for (const payment_id of ['t1', 't2']) {
    const r = await post('/api/deposits/initiate', { amount: 100 }, admin, 'admin');
    assert.equal(r.status, 200);
    await hook(
      paid(creates.at(-1)!.body.order_id, 100, {
        test: true,
        trx_id: 'TEST1',
        payment_id,
      }),
    );
  }
  assert.equal(await balance(admin), 200);
});

// ---- কাস্টমার ফেরত আসা ----

test('ফেরত-লিংকের status বিশ্বাস করা হয় না', async () => {
  const o = await startOrder();
  const loc = await back(`payment_id=fake&order_id=${o.ref}&status=COMPLETED`);
  assert.equal(loc, 'https://shop.test/user/orders?status=failed');
  assert.equal(await orderStatus(o.id), 'pending');
});

test('ফেরত এলে NetliPay থেকে যাচাই করে অর্ডার চালু হয়', async () => {
  const o = await startOrder();
  payments.p1 = { ...paid(o.ref, 80), status: undefined, payment_status: 'COMPLETED' };
  const loc = await back(`payment_id=p1&order_id=${o.ref}&status=COMPLETED`);
  assert.equal(loc, `https://shop.test/user/orders?status=success&fb_purchase=${o.id}`);
  assert.equal(await orderStatus(o.id), 'processing');
});

test('ফান্ড যোগ করে ফেরত এলে add-funds পেজে যায়', async () => {
  const d = await startDeposit();
  payments.p1 = { ...paid(d.ref, 500), status: undefined, payment_status: 'COMPLETED' };
  assert.equal(
    await back('payment_id=p1'),
    'https://shop.test/user/add-funds?status=success',
  );
  assert.equal(await balance(), 500);
});

test('যাচাইয়ে PENDING এলে অর্ডার চালু হয় না', async () => {
  const o = await startOrder();
  payments.p1 = { ...paid(o.ref, 80), status: undefined, payment_status: 'PENDING' };
  await back('payment_id=p1');
  assert.equal(await orderStatus(o.id), 'pending');
});
