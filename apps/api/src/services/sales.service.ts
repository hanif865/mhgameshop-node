import { prisma } from '../config/database';

const DHAKA_MS = 6 * 60 * 60 * 1000; // বাংলাদেশ সবসময় UTC+6
const DAY_MS = 24 * 60 * 60 * 1000;

/** আজ, এই সপ্তাহ (শনিবার থেকে) ও এই মাসের শুরু — সার্ভারের নয়, বাংলাদেশের সময়ে। */
export function periodStarts(now = new Date()): { today: Date; week: Date; month: Date } {
  const local = new Date(now.getTime() + DHAKA_MS);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const sinceSaturday = (local.getUTCDay() + 1) % 7;
  return {
    today: new Date(midnight - DHAKA_MS),
    week: new Date(midnight - sinceSaturday * DAY_MS - DHAKA_MS),
    month: new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - DHAKA_MS),
  };
}

export interface SalesPeriod {
  orders: number;
  sales: number;
  profit: number;
  loss: number;
  net: number;
}

/** শুধু completed অর্ডার ধরা হয়, অর্ডার করার সময় অনুযায়ী। */
async function salesSince(from: Date): Promise<SalesPeriod> {
  const where = { status: 'completed' as const, createdAt: { gte: from } };
  const [all, losing] = await Promise.all([
    prisma.order.aggregate({ where, _count: true, _sum: { amount: true, profit: true } }),
    prisma.order.aggregate({ where: { ...where, profit: { lt: 0 } }, _sum: { profit: true } }),
  ]);
  const net = Number(all._sum.profit ?? 0);
  const loss = Math.abs(Number(losing._sum.profit ?? 0));
  return {
    orders: all._count,
    sales: Number(all._sum.amount ?? 0),
    profit: Math.round((net + loss) * 100) / 100,
    loss,
    net,
  };
}

export async function salesSummary(
  now = new Date(),
): Promise<{ today: SalesPeriod; week: SalesPeriod; month: SalesPeriod }> {
  const p = periodStarts(now);
  const [today, week, month] = await Promise.all([p.today, p.week, p.month].map(salesSince));
  return { today, week, month };
}
