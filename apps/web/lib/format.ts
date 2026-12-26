export function money(value: number | string | null | undefined): string {
  const n = Number(value ?? 0);
  // সবসময় রাউন্ড ফিগার — কোনো দশমিক দেখাবে না (নিকটতম পূর্ণসংখ্যায়)।
  return `৳${n.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}

/** পয়সাসহ আসল অঙ্ক — রিসেলারের দাম ও প্রসেসিং ফি দেখাতে, যেখানে রাউন্ড করলে ভুল বোঝায়। */
export function moneyExact(value: number | string | null | undefined): string {
  return `৳${Number(value ?? 0).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

export function formatDate(value: string | Date | null | undefined): string {
  if (!value) return '-';
  const d = new Date(value);
  return d.toLocaleString('en-US', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

export function shortDate(value: string | Date | null | undefined): string {
  if (!value) return '-';
  return new Date(value).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}
