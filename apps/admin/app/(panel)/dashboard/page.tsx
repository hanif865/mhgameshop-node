'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ShoppingCart, Clock, PauseCircle, Wallet, Wifi, Eye } from 'lucide-react';
import { apiGet } from '@/lib/api';
import { money, moneyExact, formatDate } from '@/lib/format';
import { StatusBadge, orderStatus } from '@/components/StatusBadge';
import { useAdminSocket } from '@/lib/socket';

interface SalesPeriod {
  orders: number;
  sales: number;
  profit: number;
  loss: number;
  net: number;
}

const PERIODS = [
  { key: 'today', label: 'Today' },
  { key: 'week', label: 'This week', hint: 'from Saturday' },
  { key: 'month', label: 'This month', hint: 'from the 1st' },
] as const;

interface Dashboard {
  orders: { today: number; week: number; month: number };
  sales: { today: SalesPeriod; week: SalesPeriod; month: SalesPeriod };
  users: { total: number; newToday: number; online: number };
  pendingOrders: number;
  holdOrders: number;
  unpaidToday: number;
  recentOrders: any[];
}

interface OnlineUser {
  id: number;
  name: string;
  email: string;
  role: string;
  balance: number;
}

export default function DashboardPage() {
  const [data, setData] = useState<Dashboard | null>(null);
  const [online, setOnline] = useState<number | null>(null);
  const [guests, setGuests] = useState<number | null>(null);
  const [pending, setPending] = useState<number | null>(null);
  const [who, setWho] = useState<OnlineUser[]>([]);
  const [failed, setFailed] = useState(false);

  async function loadDashboard() {
    const res = await apiGet<Dashboard>('/api/admin/dashboard');
    setFailed(!res.data);
    if (res.data) setData(res.data);
  }

  async function loadOnline() {
    const res = await apiGet<{ count: number; guests: number; users: OnlineUser[] }>(
      '/api/admin/dashboard/online',
    );
    if (res.data) {
      setOnline(res.data.count);
      setGuests(res.data.guests);
      setWho(res.data.users);
    }
  }

  useEffect(() => {
    loadDashboard();
    loadOnline();
  }, []);

  // কেউ ঢুকলে/বেরোলে সাথে সাথে সংখ্যা বদলায়, আর নামের তালিকাও নতুন করে আনি
  useAdminSocket({
    onOnline: (e) => {
      setOnline(e.count);
      setGuests(e.guests);
      loadOnline();
    },
    // অর্ডারের অবস্থা বদলালেই এটা আসে — সেল ও hold-এর সংখ্যাও নতুন করে আনি
    onPending: (count) => {
      setPending(count);
      loadDashboard();
    },
  });

  const cards: { label: string; value: number | string; icon: typeof Clock; tone: string; href?: string }[] = [
    { label: "Today's Orders", value: data?.orders.today ?? '—', icon: ShoppingCart, tone: 'bg-primary/10 text-primary-dark' },
    { label: 'Processing', value: pending ?? data?.pendingOrders ?? '—', icon: Clock, tone: 'bg-blue-100 text-blue-700', href: '/orders' },
    { label: 'On Hold', value: data?.holdOrders ?? '—', icon: PauseCircle, tone: 'bg-orange-100 text-orange-700', href: '/orders?status=hold' },
    { label: 'Payment Pending Today', value: data?.unpaidToday ?? '—', icon: Wallet, tone: 'bg-slate-100 text-slate-600', href: '/orders?status=pending' },
    { label: 'Online Users', value: online ?? '—', icon: Wifi, tone: 'bg-green-100 text-green-700' },
    { label: 'Guests Now', value: guests ?? '—', icon: Eye, tone: 'bg-purple-100 text-purple-700' },
  ];

  return (
    <div>
      <h1 className="mb-5 text-2xl font-bold text-slate-800">Dashboard</h1>

      {failed && (
        <div role="alert" className="card mb-4 flex items-center justify-between gap-3 p-4 text-sm text-red-600">
          Could not load the dashboard.
          <button onClick={loadDashboard} className="btn-ghost">Try again</button>
        </div>
      )}

      <section aria-label="Sales and profit" className="mb-4 grid gap-4 md:grid-cols-3">
        {PERIODS.map((p) => (
          <SalesCard key={p.key} label={p.label} hint={'hint' in p ? p.hint : undefined} data={data?.sales[p.key]} />
        ))}
      </section>

      <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-3">
        {cards.map((c) => (
          <CardShell key={c.label} href={c.href}>
            <span className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl sm:h-12 sm:w-12 ${c.tone}`}>
              <c.icon size={22} />
            </span>
            <div>
              <p className="text-sm text-slate-400">{c.label}</p>
              <p className="text-xl font-extrabold text-slate-800">{c.value}</p>
            </div>
          </CardShell>
        ))}
      </div>

      {/* এখন কারা অনলাইন — নাম সহ */}
      <div className="mt-6 card p-5">
        <h2 className="mb-3 flex items-center gap-2 font-bold text-slate-800">
          <span className="relative flex h-2.5 w-2.5">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-green-400 opacity-75" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-green-500" />
          </span>
          Who&apos;s Online
          <span className="text-sm font-normal text-slate-400">
            {online ?? 0} logged in · {guests ?? 0} guests
          </span>
        </h2>
        {who.length === 0 ? (
          <p className="text-sm text-slate-400">No logged-in users online right now.</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {who.map((u) => (
              <div key={u.id} className="flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-1.5">
                <span className="h-2 w-2 rounded-full bg-green-500" />
                <div className="leading-tight">
                  <p className="text-sm font-medium text-slate-800">
                    {u.name}
                    {u.role === 'admin' && <span className="ml-1 text-xs text-primary-dark">(admin)</span>}
                  </p>
                  <p className="text-xs text-slate-400">{u.email} · {money(u.balance)}</p>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="mt-6 card overflow-hidden">
        <div className="border-b border-slate-100 p-4 font-bold text-slate-800">Recent Orders</div>
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-slate-50">
              <tr>
                <th className="th">ID</th>
                <th className="th">User</th>
                <th className="th">Package</th>
                <th className="th">Amount</th>
                <th className="th">Status</th>
                <th className="th">Date</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(data?.recentOrders ?? []).map((o) => (
                <tr key={o.id} className="hover:bg-slate-50">
                  <td className="td font-medium">#{o.id}</td>
                  <td className="td">{o.user?.name ?? '—'}</td>
                  <td className="td">{o.variation?.title ?? o.comboPackage?.title ?? o.product?.title ?? '—'}</td>
                  <td className="td font-semibold">{money(o.amount)}</td>
                  <td className="td"><StatusBadge status={orderStatus(o.status)} /></td>
                  <td className="td text-slate-400">{formatDate(o.createdAt)}</td>
                </tr>
              ))}
              {data && data.recentOrders.length === 0 && (
                <tr>
                  <td colSpan={6} className="td py-8 text-center text-slate-400">No orders yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function CardShell({ href, children }: { href?: string; children: React.ReactNode }) {
  const cls = 'card flex min-w-0 items-center gap-3 p-4 sm:gap-4 sm:p-5';
  return href ? (
    <Link href={href} className={`${cls} hover:bg-slate-50`}>{children}</Link>
  ) : (
    <div className={cls}>{children}</div>
  );
}

/** এক সময়ের মোট সেল, লাভ, লস ও নিট — শুধু completed অর্ডার। */
function SalesCard({ label, hint, data }: { label: string; hint?: string; data?: SalesPeriod }) {
  const show = (n?: number) => (n === undefined ? '—' : moneyExact(n));
  const losing = (data?.net ?? 0) < 0;
  return (
    <div className="card p-5">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="font-bold text-slate-800">
          {label} {hint && <span className="text-xs font-normal text-slate-400">{hint}</span>}
        </h2>
        <span className="text-xs text-slate-400">{data?.orders ?? '—'} completed</span>
      </div>
      <p className="mt-3 text-sm text-slate-400">Total sales</p>
      <p className="text-2xl font-extrabold text-slate-800">{show(data?.sales)}</p>
      <dl className="mt-3 space-y-1 border-t border-slate-100 pt-3 text-sm">
        <div className="flex justify-between">
          <dt className="text-slate-400">Profit</dt>
          <dd className="font-medium text-slate-700">{show(data?.profit)}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-slate-400">Loss</dt>
          <dd className="font-medium text-slate-700">{show(data?.loss)}</dd>
        </div>
        <div className="flex justify-between font-bold">
          <dt className="text-slate-600">{losing ? 'Net loss' : 'Net profit'}</dt>
          <dd className={losing ? 'text-red-600' : 'text-green-700'}>
            {data ? moneyExact(Math.abs(data.net)) : '—'}
          </dd>
        </div>
      </dl>
    </div>
  );
}
