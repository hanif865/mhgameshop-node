import { Router } from 'express';
import { prisma } from '../../config/database';
import { asyncHandler } from '../../middleware/error';
import { ok } from '../../utils/response';
import { periodStarts, salesSummary } from '../../services/sales.service';
import { onlineUsers, onlineGuests } from '../../config/socket';

const router = Router();

// GET /api/admin/dashboard
router.get(
  '/',
  asyncHandler(async (_req, res) => {
    const { today, week, month } = periodStarts();

    const [
      ordersToday,
      ordersWeek,
      ordersMonth,
      sales,
      totalUsers,
      newUsersToday,
      pendingOrders,
      holdOrders,
      unpaidToday,
      recentOrders,
    ] = await Promise.all([
      prisma.order.count({ where: { createdAt: { gte: today } } }),
      prisma.order.count({ where: { createdAt: { gte: week } } }),
      prisma.order.count({ where: { createdAt: { gte: month } } }),
      salesSummary(),
      prisma.user.count(),
      prisma.user.count({ where: { createdAt: { gte: today } } }),
      prisma.order.count({ where: { status: { in: ['processing', 'autoprocessing'] } } }),
      prisma.order.count({ where: { status: 'hold' } }),
      prisma.order.count({ where: { status: 'pending', createdAt: { gte: today } } }),
      prisma.order.findMany({
        take: 10,
        orderBy: { id: 'desc' },
        include: { user: true, product: true, variation: true, comboPackage: true },
      }),
    ]);

    return ok(res, {
      orders: { today: ordersToday, week: ordersWeek, month: ordersMonth },
      sales,
      // online = এই মুহূর্তে socket দিয়ে যুক্ত আলাদা ইউজার
      users: { total: totalUsers, newToday: newUsersToday, online: onlineUsers().count },
      guests: onlineGuests(),
      pendingOrders,
      holdOrders,
      unpaidToday,
      recentOrders,
    });
  }),
);

// GET /api/admin/dashboard/online — এখন কারা অনলাইন, নাম সহ
router.get(
  '/online',
  asyncHandler(async (_req, res) => {
    const { userIds, count } = onlineUsers();
    const users = userIds.length
      ? await prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, email: true, role: true, balance: true },
          orderBy: { name: 'asc' },
        })
      : [];
    return ok(res, {
      count,
      guests: onlineGuests(),
      users: users.map((u) => ({ ...u, balance: Number(u.balance) })),
    });
  }),
);

export default router;
