import { createHmac, timingSafeEqual } from 'crypto';
import { gs } from '../utils/settings';
import { logger } from '../utils/logger';

/**
 * NetliPay — নিজের bKash/Nagad/Rocket/Upay নম্বরে পেমেন্ট, SMS দিয়ে যাচাই।
 * Endpoints: {base}/api/v1/checkout/create ও {base}/api/v1/checkout/status/{payment_id}
 * Auth header: RT-NETLIPAY-API-KEY. সব তথ্য অ্যাডমিন সেটিংস থেকে আসে।
 */

/** webhook ও status API-র যেসব তথ্য আমাদের লাগে। */
export interface NetliPayment {
  payment_id: string;
  order_id: string;
  amount: number;
  received_amount?: number | null;
  provider?: string | null;
  trx_id?: string | null;
  test?: boolean;
}

interface CreatePaymentInput {
  order_id: string;
  amount: number;
  customer_name: string;
  customer_email: string;
  redirect_url: string;
  cancel_url: string;
  webhook_url: string;
}

const TIMEOUT_MS = 15_000;

/** NetliPay চালু করতে যা যা বাকি — সব ঠিক থাকলে খালি। */
export function missingNetliPaySettings(
  values: Record<string, string | null | undefined>,
): string[] {
  const missing: string[] = [];
  if (!/^https?:\/\/[^\s/]+/i.test((values.netlipay_base_url ?? '').trim()))
    missing.push('Server URL');
  if (!values.netlipay_api_key?.trim()) missing.push('API Key');
  if (!values.netlipay_webhook_secret?.trim()) missing.push('Webhook Secret');
  return missing;
}

async function creds() {
  const s = await gs();
  const missing = missingNetliPaySettings(s.raw());
  if (missing.length)
    throw new Error(`NetliPay is not configured: ${missing.join(', ')}`);
  return {
    apiKey: s.str('netlipay_api_key').trim(),
    // ডকুমেন্টের পুরো ঠিকানা (/api বা /api/v1 সহ) বসালেও চলবে
    baseUrl: s
      .str('netlipay_base_url')
      .trim()
      .replace(/\/+$/, '')
      .replace(/\/api(\/v1)?$/i, ''),
  };
}

async function request<T>(path: string, body?: unknown): Promise<T> {
  const { apiKey, baseUrl } = await creds();
  const res = await fetch(`${baseUrl}/api/v1/checkout${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      'RT-NETLIPAY-API-KEY': apiKey,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = (await res.json().catch(() => null)) as {
    status?: boolean;
    code?: string;
    message?: string;
    data?: T;
  } | null;
  if (!res.ok || !json?.data) {
    throw new Error(
      `NetliPay ${res.status} ${json?.code ?? ''}: ${json?.message ?? 'bad response'}`,
    );
  }
  return json.data;
}

/** test key-তে TEST দিয়ে শুরু যেকোনো TrxID-তেই পেমেন্ট সফল হয়, আসল টাকা লাগে না। */
export async function isNetliPayTestMode(): Promise<boolean> {
  return (await gs()).str('netlipay_api_key').trim().startsWith('nlp_test_');
}

/** পেমেন্ট পেজ খোলে; কাস্টমারকে যেখানে পাঠাতে হবে সেই URL ফেরত দেয়। */
export async function createPayment(input: CreatePaymentInput): Promise<string> {
  const data = await request<{ payment_url?: string }>('/create', input);
  if (!data.payment_url) throw new Error('NetliPay returned no payment_url.');
  return data.payment_url;
}

/** NetliPay থেকে পেমেন্টের আসল অবস্থা আনে। COMPLETED না হলে throw করে। */
export async function verifyPayment(paymentId: string): Promise<NetliPayment> {
  const p = await request<NetliPayment & { payment_status?: string }>(
    `/status/${encodeURIComponent(paymentId)}`,
  );
  logger.info(`NetliPay verify ${paymentId}: ${p.payment_status}`);
  if (p.payment_status !== 'COMPLETED')
    throw new Error(`Payment is ${p.payment_status}.`);
  return p;
}

/** webhook সত্যিই NetliPay পাঠিয়েছে কি না। Secret বসানো না থাকলে সবসময় false। */
export async function isNetliPaySignature(
  rawBody: Buffer | undefined,
  signature: string,
): Promise<boolean> {
  const secret = (await gs()).str('netlipay_webhook_secret').trim();
  if (!secret || !rawBody) return false;
  const expected = Buffer.from(
    createHmac('sha256', secret).update(rawBody).digest('hex'),
  );
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
