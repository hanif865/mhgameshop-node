import type { Prisma } from '@mhgs/database';

/**
 * একই ট্রানজ্যাকশন আইডি দিয়ে একসাথে দুটো রিকোয়েস্ট এলে একটার পর একটা চালায়।
 * transactions.transaction_id-তে unique constraint নেই (পুরনো ডেটা), তাই
 * advisory lock — ডাটাবেস ট্রানজ্যাকশন শেষ হলে নিজেই ছেড়ে যায়।
 */
export async function lockTransactionId(
  tx: Prisma.TransactionClient,
  transactionId: string,
): Promise<void> {
  const key = `trx:${transactionId.toUpperCase()}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}
