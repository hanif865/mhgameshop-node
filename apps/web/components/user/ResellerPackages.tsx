'use client';

import { useCallback, useEffect, useState } from 'react';
import { Copy, Loader2 } from 'lucide-react';
import { apiGet } from '@/lib/api';
import { moneyExact } from '@/lib/format';
import { useToast } from '@/components/ui/Toast';

interface Product {
  id: number;
  title: string;
  type: string;
  packages: { id: string; title: string; price: number; in_stock: boolean }[];
}

/** সব প্যাকেজের কোড (package_id) — রিসেলার এগুলো দিয়ে নিজের প্যাকেজ সাজায়। */
export function ResellerPackages() {
  const toast = useToast();
  const [products, setProducts] = useState<Product[] | null>(null);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');

  const load = useCallback(async () => {
    setError('');
    const res = await apiGet<Product[]>('/api/user/reseller-api/packages');
    if (!res.success || !res.data) return setError(res.message || 'Could not load packages.');
    setProducts(res.data);
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function copy(code: string) {
    try {
      await navigator.clipboard.writeText(code);
      toast.success(`Code ${code} copied.`);
    } catch {
      toast.error('Copy failed — select and copy manually.');
    }
  }

  const q = search.trim().toLowerCase();
  const groups = (products ?? [])
    .map((p) => ({
      ...p,
      packages: p.packages.filter((v) => !q || v.id === q || `${p.title} ${v.title}`.toLowerCase().includes(q)),
    }))
    .filter((p) => p.packages.length > 0);

  return (
    <section id="codes" className="card scroll-mt-20 space-y-4 p-5">
      <div>
        <h2 className="font-bold text-slate-800">Package codes</h2>
        <p className="text-sm text-slate-500">
          Every package has its own code. Use one code, or combine several to make your own package:{' '}
          <a href="#docs-bundle" className="font-semibold text-primary-dark underline">see how</a>. Prices are yours.
        </p>
      </div>

      {error ? (
        <div className="flex flex-wrap items-center gap-3 text-sm text-red-700" role="alert">
          {error}
          <button onClick={load} className="font-semibold underline">Try again</button>
        </div>
      ) : !products ? (
        <div className="flex justify-center py-6 text-slate-400" role="status" aria-label="Loading packages">
          <Loader2 className="animate-spin" aria-hidden />
        </div>
      ) : (
        <>
          <input
            type="search"
            aria-label="Search package or code"
            placeholder="Search package or code…"
            className="input"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div
            className="max-h-[420px] overflow-y-auto rounded-xl border border-slate-100"
            tabIndex={0}
            role="region"
            aria-label="Package codes"
          >
            {groups.length === 0 && (
              <p className="p-6 text-center text-sm text-slate-500">
                {q ? 'No package matches this search.' : 'No packages yet.'}
              </p>
            )}
            {groups.map((p) => (
              <div key={p.id}>
                <h3 className="bg-slate-50 px-4 py-2 text-sm font-semibold text-slate-700">
                  {p.title} {p.type === 'voucher' && <span className="font-normal text-slate-500">(voucher)</span>}
                </h3>
                <ul className="divide-y divide-slate-100">
                  {p.packages.map((v) => (
                    <li key={v.id} className="flex items-center gap-3 px-4 py-2 text-sm">
                      <button
                        type="button"
                        onClick={() => copy(v.id)}
                        aria-label={`Copy code ${v.id} for ${v.title}`}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-primary/5 px-2.5 py-1.5 font-mono font-bold text-primary-dark hover:bg-primary/10"
                      >
                        {v.id} <Copy size={13} aria-hidden />
                      </button>
                      <span className="min-w-0 flex-1 break-words text-slate-700">
                        {v.title}
                        {!v.in_stock && <span className="ml-2 text-xs text-red-600">Out of stock</span>}
                      </span>
                      <span className="shrink-0 font-semibold text-slate-800">{moneyExact(v.price)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
