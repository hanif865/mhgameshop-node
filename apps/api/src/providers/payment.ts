import { env } from '../config/env';
import { HttpError } from '../middleware/error';
import { gs } from '../utils/settings';
import { logger } from '../utils/logger';
import * as uddoktapay from './uddoktapay.provider';
import * as netlipay from './netlipay.provider';

/**
 * চেকআউট ও ফান্ড যোগের পেমেন্ট গেটওয়ে। কোনটা চলবে তা `payment_gateway` সেটিং
 * ঠিক করে (অ্যাডমিন → Settings); কিছু বাছা না থাকলে UddoktaPay।
 *
 * বাছা গেটওয়েতে সমস্যা হলে চুপচাপ অন্যটায় যায় না। আগে শুরু হওয়া পেমেন্ট
 * গেটওয়ে বদলানোর পরেও সম্পন্ন হয় — routes/webhook.ts দুটোই শোনে।
 */
export const PAYMENT_GATEWAYS = ['uddoktapay', 'netlipay'] as const;
export type PaymentGateway = (typeof PAYMENT_GATEWAYS)[number];

export async function activePaymentGateway(): Promise<PaymentGateway> {
  const value = (await gs()).str('payment_gateway').trim().toLowerCase();
  return value === 'netlipay' ? 'netlipay' : 'uddoktapay';
}

export type PayableKind = 'order' | 'deposit';

/** অর্ডার ও ডিপোজিটের নম্বর একই হতে পারে, তাই NetliPay-এ ধরনসহ পাঠাই। */
const netliRef = (kind: PayableKind, id: number) => `mhgs-${kind}-${id}`;

export function parseNetliRef(ref: unknown): { kind: PayableKind; id: number } | null {
  const match = /^mhgs-(order|deposit)-(\d{1,9})$/.exec(String(ref));
  return match ? { kind: match[1] as PayableKind, id: Number(match[2]) } : null;
}

export interface StartPaymentInput {
  kind: PayableKind;
  id: number;
  amount: { toString(): string };
  user: { name: string; email: string; role: string };
  /** UddoktaPay-র metadata-তে বাড়তি তথ্য */
  trackId?: string;
}

/** বাছা গেটওয়েতে পেমেন্ট শুরু করে; কাস্টমারকে যেখানে পাঠাতে হবে সেই URL ফেরত দেয়। */
export async function startPayment(
  gateway: PaymentGateway,
  p: StartPaymentInput,
): Promise<string> {
  const cancelUrl = `${env.WEB_URL}/user/${p.kind === 'deposit' ? 'add-funds' : 'orders'}?status=cancelled`;

  if (
    gateway === 'netlipay' &&
    p.user.role !== 'admin' &&
    (await netlipay.isNetliPayTestMode())
  ) {
    logger.error('⛔ NetliPay test key বসানো আছে — সাধারণ কাস্টমারের পেমেন্ট বন্ধ।');
    throw new HttpError(503, 'পেমেন্ট এখন সাময়িক বন্ধ আছে। একটু পরে আবার চেষ্টা করুন।');
  }

  try {
    if (gateway === 'netlipay') {
      const hook = `${env.APP_URL.replace(/\/+$/, '')}/api/webhook/netlipay`;
      return await netlipay.createPayment({
        order_id: netliRef(p.kind, p.id),
        amount: Number(p.amount.toString()),
        customer_name: p.user.name,
        customer_email: p.user.email,
        redirect_url: `${hook}/callback`,
        cancel_url: cancelUrl,
        webhook_url: hook,
      });
    }

    return await uddoktapay.createPayment({
      full_name: p.user.name,
      email: p.user.email,
      amount: p.amount.toString(),
      metadata:
        p.kind === 'deposit'
          ? { deposit_id: p.id, kind: 'deposit' }
          : { order_id: p.id, track_id: p.trackId, kind: 'order' },
      // Must be on the UddoktaPay-licensed domain (mhgameshop.com); Caddy
      // proxies /uddoktapay* to the API.
      redirect_url: `${env.WEB_URL}/uddoktapay/callback`,
      cancel_url: cancelUrl,
      webhook_url: `${env.WEB_URL}/uddoktapay`,
    });
  } catch (e) {
    logger.error(
      `❌ ${gateway} payment start failed (${p.kind} ${p.id}): ${(e as Error).message}`,
    );
    throw new HttpError(502, 'পেমেন্ট পেজ খোলা যাচ্ছে না। একটু পরে আবার চেষ্টা করুন।');
  }
}
