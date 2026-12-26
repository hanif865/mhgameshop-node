'use client';

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { apiGet, apiPost, apiPut } from '@/lib/api';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { StatusBadge, orderStatus } from '@/components/StatusBadge';
import { money, moneyExact, formatDate } from '@/lib/format';
import { useToast } from '@/components/ui/Toast';

// cancelled এখানে নেই — বাতিল হয় আলাদা বোতামে, কারণ সাথে টাকাও ফেরত যায়।
const STATUSES = [
  { value: 'pending', label: 'Payment pending' },
  { value: 'processing', label: 'Processing' },
  { value: 'autoprocessing', label: 'Auto processing' },
  { value: 'hold', label: 'Hold' },
  { value: 'completed', label: 'Completed' },
];

export default function OrderDetail({ params }: { params: { id: string } }) {
  const toast = useToast();
  const [order, setOrder] = useState<any>(null);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [form, setForm] = useState({ status: '', voucherCode: '', deliveryMessage: '' });

  async function load() {
    const res = await apiGet<any>(`/api/admin/orders/${params.id}`);
    if (res.data) {
      setOrder(res.data);
      setForm({
        status: res.data.status,
        voucherCode: res.data.voucherCode ?? '',
        deliveryMessage: res.data.deliveryMessage ?? '',
      });
    }
  }
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.id]);

  async function save() {
    setSaving(true);
    const res = await apiPut(`/api/admin/orders/${params.id}`, {
      status: form.status,
      voucherCode: form.voucherCode || null,
      deliveryMessage: form.deliveryMessage || null,
    });
    setSaving(false);
    if (res.success) {
      toast.success('Order updated.');
      load();
    } else toast.error(res.message || 'Update failed.');
  }

  async function cancel() {
    setCancelling(true);
    const res = await apiPost(`/api/admin/orders/${params.id}/cancel`);
    setCancelling(false);
    setConfirming(false);
    if (res.success) toast.success(res.message || 'Order cancelled.');
    else toast.error(res.message || 'Could not cancel the order.');
    load();
  }

  if (!order)
    return (
      <div className="flex justify-center py-16 text-slate-300">
        <Loader2 className="animate-spin" />
      </div>
    );

  const pkg = order.variation?.title ?? order.comboPackage?.title ?? order.product?.title;

  // account_info-এর সব ফিল্ড (player_id + কাস্টম ফিল্ড) দেখাই। label আসে
  // প্রোডাক্টের formFields থেকে; না থাকলে key-কে সুন্দর করে দেখাই।
  const accountInfo: Record<string, any> = order.accountInfo ?? {};
  const fieldLabels: Record<string, string> = { player_id: 'Player ID' };
  if (Array.isArray(order.product?.formFields)) {
    for (const f of order.product.formFields as any[]) {
      if (f?.key) fieldLabels[f.key] = f.label || f.key;
    }
  }
  const accountEntries = Object.entries(accountInfo).filter(
    ([, v]) => v !== null && v !== undefined && String(v).trim() !== '',
  );
  const prettify = (k: string) =>
    fieldLabels[k] ?? k.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

  return (
    <div>
      <div className="mb-5 flex items-center gap-3">
        <h1 className="text-2xl font-bold text-slate-800">Order #{order.id}</h1>
        <StatusBadge status={orderStatus(order.status)} />
      </div>

      <div className="grid gap-5 lg:grid-cols-[1fr_360px]">
        <div className="space-y-5">
          <div className="card p-5">
            <h2 className="mb-3 font-bold text-slate-800">Details</h2>
            <dl className="grid grid-cols-2 gap-y-3 text-sm">
              <Item label="Customer" value={order.user?.name} />
              <Item label="Email" value={order.user?.email} />
              <Item label="Package" value={pkg} />
              {accountEntries.length > 0 ? (
                accountEntries.map(([k, v]) => (
                  <Item key={k} label={prettify(k)} value={String(v)} />
                ))
              ) : (
                <Item label="Account Info" value="—" />
              )}
              <Item label="Amount" value={order.processingFee > 0 ? moneyExact(order.amount) : money(order.amount)} />
              {order.processingFee > 0 && (
                <Item label="Processing fee (included)" value={moneyExact(order.processingFee)} />
              )}
              <Item label="Profit" value={money(order.profit)} />
              <Item label="Payment" value={order.paymentMethod ?? '—'} />
              <Item label="Date" value={formatDate(order.createdAt)} />
            </dl>
          </div>

          {order.comboOrderItems?.length > 0 && (
            <div className="card p-5">
              <h2 className="mb-3 font-bold text-slate-800">Combo Items</h2>
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead className="bg-slate-50">
                    <tr>
                      <th className="th">#</th>
                      <th className="th">Item</th>
                      <th className="th">Status</th>
                      <th className="th">Voucher</th>
                      <th className="th">Response</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {order.comboOrderItems.map((it: any) => (
                      <tr key={it.id}>
                        <td className="td">{it.itemIndex}</td>
                        <td className="td">{it.comboPackageItem?.title ?? '—'}</td>
                        <td className="td"><StatusBadge status={it.status} /></td>
                        <td className="td"><code className="text-xs">{it.comboVoucher?.code ?? '—'}</code></td>
                        <td className="td max-w-[200px] truncate text-slate-400">{it.responseContent ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        <div className="card h-fit p-5">
          <h2 className="mb-3 font-bold text-slate-800">Manage</h2>
          {order.status === 'hold' && (
            <div className="mb-3 rounded-lg bg-orange-50 p-3 text-sm text-orange-800">
              <p className="font-semibold">On hold</p>
              {order.holdReason && <p className="mt-1 [overflow-wrap:anywhere]">{order.holdReason}</p>}
              <p className="mt-1">
                The customer&apos;s money is still with you. Deliver it and set Completed, or cancel to return the money.
              </p>
            </div>
          )}
          <div className="space-y-3">
            <div>
              <label className="label">Status</label>
              <select
                className="input"
                disabled={order.status === 'cancelled'}
                value={form.status}
                onChange={(e) => setForm({ ...form, status: e.target.value })}
              >
                {order.status === 'cancelled' && <option value="cancelled">Cancelled</option>}
                {STATUSES.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label">Voucher Code</label>
              <textarea
                rows={2}
                className="input"
                value={form.voucherCode}
                onChange={(e) => setForm({ ...form, voucherCode: e.target.value })}
              />
            </div>
            <div>
              <label className="label">Delivery Message</label>
              <textarea
                rows={3}
                className="input"
                value={form.deliveryMessage}
                onChange={(e) => setForm({ ...form, deliveryMessage: e.target.value })}
              />
            </div>
            <button onClick={save} disabled={saving} className="btn-primary w-full">
              {saving ? <Loader2 size={16} className="animate-spin" /> : 'Save Changes'}
            </button>
            {order.status !== 'cancelled' && (
              <button
                onClick={() => setConfirming(true)}
                className="btn-ghost w-full text-red-600 hover:bg-red-50"
              >
                {order.status === 'pending' ? 'Cancel order' : 'Cancel & refund'}
              </button>
            )}
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirming}
        title={`Cancel order #${order.id}?`}
        message={
          order.status === 'pending'
            ? 'This order is not paid, so there is no money to return.'
            : `${moneyExact(order.amount)} will go back to the customer's wallet. This cannot be undone.` +
              (order.status === 'completed' ? ' This order is already delivered.' : '')
        }
        confirmLabel="Cancel order"
        loading={cancelling}
        onConfirm={cancel}
        onClose={() => setConfirming(false)}
      />
    </div>
  );
}

function Item({ label, value }: { label: string; value?: string }) {
  return (
    <div>
      <dt className="text-xs text-slate-400">{label}</dt>
      <dd className="font-medium text-slate-700">{value ?? '—'}</dd>
    </div>
  );
}
