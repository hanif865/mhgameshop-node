import clsx from 'clsx';

const TONE: Record<string, string> = {
  completed: 'bg-primary/10 text-primary-dark',
  active: 'bg-green-100 text-green-700',
  processing: 'bg-slate-100 text-slate-600',
  autoprocessing: 'bg-slate-100 text-slate-600',
  pending: 'bg-amber-100 text-amber-700',
  hold: 'bg-orange-100 text-orange-700',
  payment_pending: 'bg-amber-100 text-amber-700',
  cancelled: 'bg-red-100 text-red-600',
  paid: 'bg-primary/10 text-primary-dark',
  failed: 'bg-red-100 text-red-600',
  available: 'bg-primary/10 text-primary-dark',
  sold: 'bg-slate-100 text-slate-500',
  credit: 'bg-primary/10 text-primary-dark',
  debit: 'bg-red-100 text-red-600',
};

export function Badge({ status }: { status: string }) {
  const label = status.replace(/^auto/, 'auto ').replace(/_/g, ' ');
  return (
    <span
      className={clsx(
        'inline-flex items-center rounded-full px-2.5 py-1 text-xs font-semibold capitalize',
        TONE[status] ?? 'bg-slate-100 text-slate-600',
      )}
    >
      {label}
    </span>
  );
}
