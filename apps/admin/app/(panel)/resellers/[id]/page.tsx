'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ArrowLeft, Loader2 } from 'lucide-react';
import { apiGet, apiPut } from '@/lib/api';
import { moneyExact } from '@/lib/format';
import { useToast } from '@/components/ui/Toast';

interface Pack {
  id: number;
  product: string;
  title: string;
  price: number;
  buy_rate: number;
  reseller_price: number | null;
  active: boolean;
}
interface Pricing {
  user: { id: number; name: string; email: string };
  processing_fee: number;
  packages: Pack[];
}

const savedText = (p: Pack) => (p.reseller_price === null ? '' : String(p.reseller_price));
const round2 = (n: number) => Math.round(n * 100) / 100;

export default function ResellerPricingPage() {
  const { id } = useParams<{ id: string }>();
  const toast = useToast();
  const [data, setData] = useState<Pricing | null>(null);
  const [error, setError] = useState('');
  const [fee, setFee] = useState('');
  // শুধু হাতে বদলানো ঘরগুলো — { variationId: লেখা }। বাকিগুলো সেভ করা মানই দেখায়।
  const [edits, setEdits] = useState<Record<number, string>>({});
  const [search, setSearch] = useState('');
  const [discount, setDiscount] = useState('');
  const [saving, setSaving] = useState(false);

  const show = useCallback((d: Pricing) => {
    setData(d);
    setFee(String(d.processing_fee));
    setEdits({});
  }, []);

  const load = useCallback(async () => {
    setError('');
    const res = await apiGet<Pricing>(`/api/admin/resellers/${id}/pricing`);
    if (!res.success || !res.data) return setError(res.message || 'Could not load prices.');
    show(res.data);
  }, [id, show]);
  useEffect(() => {
    load();
  }, [load]);

  if (error) {
    return (
      <div className="card p-8 text-center" role="alert">
        <p className="mb-4 text-slate-600">{error}</p>
        <div className="flex justify-center gap-2">
          <button onClick={load} className="btn-primary">Try again</button>
          <Link href="/resellers" className="btn-ghost">Back</Link>
        </div>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="flex min-h-[40vh] items-center justify-center text-slate-400" role="status" aria-label="Loading">
        <Loader2 className="animate-spin" aria-hidden />
      </div>
    );
  }

  const textOf = (p: Pack) => edits[p.id] ?? savedText(p);
  const problemOf = (p: Pack): string => {
    const text = textOf(p).trim();
    if (text === '') return '';
    if (!(Number(text) > 0)) return 'সঠিক দাম দিন';
    return Number(text) < p.buy_rate ? `কেনা দাম ${moneyExact(p.buy_rate)}-এর কম হবে না` : '';
  };
  const changed = data.packages.filter((p) => textOf(p).trim() !== savedText(p));
  const invalid = changed.filter((p) => problemOf(p));
  const feeInvalid = fee.trim() === '' || !(Number(fee) >= 0);
  const dirty = changed.length > 0 || Number(fee) !== data.processing_fee;

  const q = search.trim().toLowerCase();
  const visible = data.packages.filter((p) => !q || `${p.product} ${p.title}`.toLowerCase().includes(q));
  const groups = [...new Set(visible.map((p) => p.product))];

  // সাধারণ দাম থেকে % কমিয়ে ঘরগুলো ভরে দেয়; সেভ না চাপা পর্যন্ত কিছু বদলায় না।
  function fillDiscount() {
    const percent = Number(discount);
    if (!(percent > 0 && percent < 100)) return toast.error('১ থেকে ৯৯ এর মধ্যে % দিন।');
    const next = { ...edits };
    for (const p of visible) {
      next[p.id] = String(Math.max(round2(p.price * (1 - percent / 100)), p.buy_rate));
    }
    setEdits(next);
    toast.success(`${visible.length}টা দাম বসানো হয়েছে। দেখে Save চাপুন।`);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (feeInvalid || invalid.length > 0) return toast.error('লাল দাগ দেওয়া ঘরগুলো ঠিক করুন।');
    setSaving(true);
    const res = await apiPut<Pricing>(`/api/admin/resellers/${id}/pricing`, {
      processing_fee: round2(Number(fee)),
      prices: changed.map((p) => {
        const text = textOf(p).trim();
        return { variation_id: p.id, price: text === '' ? null : round2(Number(text)) };
      }),
    });
    setSaving(false);
    if (!res.success || !res.data) return toast.error(res.message || 'Could not save.');
    show(res.data);
    toast.success('Saved.');
  }

  return (
    <form onSubmit={save} noValidate>
      <Link href="/resellers" className="mb-3 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-primary">
        <ArrowLeft size={15} aria-hidden /> Resellers
      </Link>
      <h1 className="break-words text-2xl font-bold text-slate-800">{data.user.name}</h1>
      <p className="mb-5 break-all text-sm text-slate-500">{data.user.email}</p>

      <div className="card mb-5 p-5">
        <label className="label" htmlFor="fee">Processing fee (৳, প্রতি অর্ডারে)</label>
        <input
          id="fee"
          type="number"
          inputMode="decimal"
          min="0"
          step="0.01"
          className="input max-w-[180px]"
          value={fee}
          onChange={(e) => setFee(e.target.value)}
          aria-invalid={feeInvalid}
          aria-describedby="fee-help"
        />
        <p id="fee-help" className={`mt-2 text-xs ${feeInvalid ? 'text-red-600' : 'text-slate-500'}`}>
          {feeInvalid
            ? '০ বা তার বেশি একটা সংখ্যা দিন।'
            : 'প্রতি অর্ডারে একবার দামের সাথে কাটবে। ৫০ পয়সা হলে 0.50 লিখুন, না নিলে 0। অর্ডার বাতিল হলে ফি-ও ফেরত যায়।'}
        </p>
      </div>

      <div className="card overflow-hidden">
        <div className="space-y-3 border-b border-slate-100 p-5">
          <div>
            <h2 className="font-bold text-slate-800">Reseller price</h2>
            <p className="text-xs text-slate-500">ঘর ফাঁকা রাখলে সাধারণ দামই কাটবে।</p>
          </div>
          <div className="flex flex-wrap gap-3">
            <input
              type="search"
              aria-label="Search package"
              placeholder="Search package…"
              className="input min-w-[180px] flex-1"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <div className="flex gap-2">
              <input
                type="number"
                inputMode="decimal"
                min="0"
                max="99"
                step="0.01"
                aria-label="Discount percent"
                placeholder="% কম"
                className="input w-24"
                value={discount}
                onChange={(e) => setDiscount(e.target.value)}
              />
              <button type="button" onClick={fillDiscount} className="btn-ghost whitespace-nowrap">
                {q ? 'এগুলোতে বসান' : 'সবগুলোতে বসান'}
              </button>
            </div>
          </div>
        </div>

        {visible.length === 0 && (
          <p className="p-8 text-center text-sm text-slate-500">
            {q ? 'No package matches this search.' : 'No packages yet.'}
          </p>
        )}
        {groups.map((product) => (
          <section key={product} aria-label={product}>
            <h3 className="bg-slate-50 px-5 py-2 text-sm font-semibold text-slate-700">{product}</h3>
            <ul className="divide-y divide-slate-100">
              {visible
                .filter((p) => p.product === product)
                .map((p) => {
                  const problem = problemOf(p);
                  return (
                    <li key={p.id} className="flex items-center gap-3 px-5 py-3">
                      <label htmlFor={`price-${p.id}`} className="min-w-0 flex-1">
                        <span className="block break-words text-sm font-medium text-slate-800">
                          {p.title}
                          {!p.active && <span className="ml-2 text-xs font-normal text-slate-500">(বন্ধ)</span>}
                        </span>
                        <span className="block text-xs text-slate-500">
                          সাধারণ {moneyExact(p.price)} · কেনা {moneyExact(p.buy_rate)}
                        </span>
                        {problem && (
                          <span id={`problem-${p.id}`} className="block text-xs text-red-600">{problem}</span>
                        )}
                      </label>
                      <input
                        id={`price-${p.id}`}
                        type="number"
                        inputMode="decimal"
                        min="0"
                        step="0.01"
                        placeholder={String(p.price)}
                        className={`input w-28 shrink-0 ${problem ? 'border-red-500' : ''}`}
                        value={textOf(p)}
                        onChange={(e) => setEdits({ ...edits, [p.id]: e.target.value })}
                        aria-invalid={!!problem}
                        aria-describedby={problem ? `problem-${p.id}` : undefined}
                      />
                    </li>
                  );
                })}
            </ul>
          </section>
        ))}
      </div>

      <div className="sticky bottom-0 mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-white/95 p-3">
        <p className="text-sm text-slate-600" role="status">
          {invalid.length > 0
            ? `${invalid.length}টা দাম ঠিক করতে হবে`
            : dirty
              ? 'সেভ করা হয়নি'
              : 'সব সেভ করা আছে'}
        </p>
        <button disabled={saving || !dirty} className="btn-primary disabled:opacity-50">
          {saving && <Loader2 size={16} className="animate-spin" aria-hidden />}
          Save
        </button>
      </div>
    </form>
  );
}
