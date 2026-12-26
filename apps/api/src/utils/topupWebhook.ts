import { createHmac, timingSafeEqual } from 'crypto';
import { env } from '../config/env';

/**
 * টপআপ প্রোভাইডারের ফলাফল আসার ঠিকানা। প্রতিটা অর্ডারের ঠিকানায় আলাদা সই থাকে,
 * যেটা শুধু ওই প্রোভাইডারই পায় — তাই বাইরের কেউ ভুয়া "failed" পাঠিয়ে অর্ডার
 * বাতিল ও রিফান্ড করাতে পারে না। সই URL-এর path-এ, কারণ সব প্রোভাইডার query রাখে না।
 */
function sign(orderRef: unknown): string {
  // "101", "101-2" (কম্বো) ও "101-b2" (পুল) — সবই ১০১ নম্বর অর্ডারের।
  const orderId = String(orderRef).split('-')[0];
  return createHmac('sha256', env.JWT_SECRET).update(`topup-webhook:${orderId}`).digest('hex');
}

export function topupWebhookUrl(orderId: unknown): string {
  return `${env.APP_URL.replace(/\/+$/, '')}/api/webhook/auto-topup/${sign(orderId)}`;
}

export function isTopupSignature(orderRef: unknown, signature: string): boolean {
  const expected = Buffer.from(sign(orderRef));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
