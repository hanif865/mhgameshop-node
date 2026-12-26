'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { apiGet, apiPut, pageData } from '@/lib/api';
import { DataTable, type Column } from '@/components/DataTable';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { StatusBadge } from '@/components/StatusBadge';
import { useToast } from '@/components/ui/Toast';
import { formatDate, moneyExact } from '@/lib/format';

interface Reseller {
  id: number;
  name: string;
  email: string;
  balance: string;
  key_hint: string | null;
  enabled: boolean;
  webhook_url: string | null;
  last_used_at: string | null;
  orders: number;
  processing_fee: number;
  custom_prices: number;
}

export default function ResellersPage() {
  const toast = useToast();
  const [rows, setRows] = useState<Reseller[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [search, setSearch] = useState('');
  const [disabling, setDisabling] = useState<Reseller | null>(null);
  const [busy, setBusy] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const res = await apiGet(`/api/admin/resellers?page=${page}&search=${encodeURIComponent(search)}`);
    const d = pageData<Reseller>(res);
    setError(res.success ? '' : res.message || 'Could not load resellers.');
    setRows(d.items);
    setTotalPages(d.totalPages);
    setLoading(false);
  }, [page, search]);

  useEffect(() => {
    const t = setTimeout(load, search ? 350 : 0);
    return () => clearTimeout(t);
  }, [load, search]);

  async function setEnabled(r: Reseller, enabled: boolean) {
    setBusy(r.id);
    const res = await apiPut(`/api/admin/resellers/${r.id}`, { enabled });
    setBusy(null);
    setDisabling(null);
    if (!res.success) return toast.error(res.message || 'Failed.');
    toast.success(res.message || 'Saved.');
    load();
  }

  const columns: Column<Reseller>[] = [
    { key: 'id', label: 'ID' },
    {
      key: 'name',
      label: 'Reseller',
      render: (r) => (
        <div>
          <p className="font-medium text-slate-800">{r.name}</p>
          <p className="text-xs text-slate-500">{r.email}</p>
          <Link
            href={`/resellers/${r.id}`}
            aria-label={`Set price and fee for ${r.name}`}
            className="btn-ghost mt-1 whitespace-nowrap px-2 py-1 text-xs"
          >
            Price &amp; fee · {r.custom_prices} prices · {moneyExact(r.processing_fee)}
          </Link>
        </div>
      ),
    },
    { key: 'balance', label: 'Balance', render: (r) => moneyExact(r.balance) },
    { key: 'orders', label: 'API orders' },
    { key: 'key', label: 'Key', render: (r) => (r.key_hint ? <code>{r.key_hint}</code> : 'Not created') },
    {
      key: 'webhook',
      label: 'Webhook',
      render: (r) => (
        <span className="block max-w-[200px] truncate" title={r.webhook_url ?? ''}>
          {r.webhook_url ?? '—'}
        </span>
      ),
    },
    { key: 'used', label: 'Last used', render: (r) => formatDate(r.last_used_at) },
    { key: 'enabled', label: 'API', render: (r) => <StatusBadge status={r.enabled ? 1 : 0} /> },
    {
      key: 'action',
      label: '',
      render: (r) => (
        <button
          onClick={() => (r.enabled ? setDisabling(r) : setEnabled(r, true))}
          disabled={busy === r.id}
          aria-label={`${r.enabled ? 'Turn off' : 'Turn on'} API for ${r.name}`}
          className="btn-ghost px-2 py-1 text-xs disabled:opacity-50"
        >
          {r.enabled ? 'Turn off' : 'Turn on'}
        </button>
      ),
    },
  ];

  return (
    <div>
      <h1 className="mb-1 text-2xl font-bold text-slate-800">Reseller API</h1>
      <p className="mb-5 text-sm text-slate-500">
        কাউকে রিসেলার করতে Users পেজে তার Role &quot;Reseller&quot; করুন। তার দাম ও প্রসেসিং ফি বসাতে এখানে
        &quot;Price &amp; fee&quot; চাপুন। এরপর সে
        নিজের প্রোফাইলের &quot;Reseller API&quot; পেজ থেকে key বানাতে পারবে।
      </p>
      {error && (
        <div className="mb-4 flex items-center gap-3 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">
          {error}
          <button onClick={load} className="font-semibold underline">Try again</button>
        </div>
      )}
      <DataTable
        columns={columns}
        rows={rows}
        loading={loading}
        page={page}
        totalPages={totalPages}
        onPageChange={setPage}
        empty={search ? 'No reseller matches this search.' : 'No resellers yet.'}
        search={{
          value: search,
          onChange: (v) => {
            setPage(1);
            setSearch(v);
          },
          placeholder: 'Search name / email…',
        }}
      />
      <ConfirmDialog
        open={!!disabling}
        title="Turn off API access?"
        message={`${disabling?.name ?? ''} এর ওয়েবসাইট থেকে আর কোনো অর্ডার আসবে না। ওয়ালেটের টাকা ও আগের অর্ডার ঠিক থাকবে।`}
        confirmLabel="Turn off"
        loading={busy !== null}
        onConfirm={() => disabling && setEnabled(disabling, false)}
        onClose={() => setDisabling(null)}
      />
    </div>
  );
}
