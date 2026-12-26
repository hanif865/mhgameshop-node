'use client';

import { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { AlertTriangle, Check, Copy, KeyRound, Loader2, Wallet } from 'lucide-react';
import { apiGet, apiPost, apiPut } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { API_URL } from '@/lib/config';
import { money } from '@/lib/format';
import { useToast } from '@/components/ui/Toast';

interface Config {
  key_hint: string | null;
  enabled: boolean;
  webhook_url: string | null;
  webhook_secret: string | null;
  last_used_at: string | null;
}

const BASE = `${API_URL}/api/v1`;

const ENDPOINTS = [
  ['GET', '/balance', 'Your wallet balance'],
  ['GET', '/products', 'Packages, your prices and required fields'],
  ['POST', '/orders', 'Place an order (paid from your wallet)'],
  ['GET', '/orders/{order_id}', 'Order status and voucher codes'],
  ['GET', '/orders?reference={reference}', 'Find an order by your own order number'],
];

const TOPUP_EXAMPLE = `curl -X POST ${BASE}/orders \\
  -H "X-API-Key: YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "reference": "MYSHOP-1001",
    "package_id": "12",
    "account_info": { "player_id": "123456789" }
  }'`;

const RESULT_EXAMPLE = `{
  "success": true,
  "duplicate": false,
  "data": {
    "order_id": 555,
    "reference": "MYSHOP-1001",
    "status": "processing",
    "amount": 80,
    "voucher_codes": [],
    "message": null
  }
}`;

function CopyField({ label, value }: { label: string; value: string }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('Copy failed — select and copy manually.');
    }
  }

  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-slate-600">{label}</span>
      <span className="flex gap-2">
        <input readOnly value={value} className="input min-w-0 font-mono" />
        <button type="button" onClick={copy} aria-label={`Copy ${label}`} className="btn-primary px-4">
          {copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
        </button>
      </span>
    </label>
  );
}

function Code({ children }: { children: string }) {
  return (
    <pre tabIndex={0} className="overflow-x-auto rounded-xl bg-slate-900 p-4 text-xs leading-relaxed text-slate-100">
      <code>{children}</code>
    </pre>
  );
}

export default function ResellerApiPage() {
  const { user } = useAuth();
  const toast = useToast();
  const isReseller = user?.role === 'reseller';
  const [config, setConfig] = useState<Config | null>(null);
  const [error, setError] = useState('');
  const [newKey, setNewKey] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [webhook, setWebhook] = useState('');
  const [busy, setBusy] = useState<'key' | 'webhook' | 'test' | null>(null);

  async function load() {
    setError('');
    const res = await apiGet<Config>('/api/user/reseller-api');
    if (!res.success || !res.data) return setError(res.message || 'Could not load API settings.');
    setConfig(res.data);
    setWebhook(res.data.webhook_url ?? '');
  }
  useEffect(() => {
    if (isReseller) load();
  }, [isReseller]);

  async function createKey() {
    setBusy('key');
    const res = await apiPost<{ api_key: string }>('/api/user/reseller-api/key');
    setBusy(null);
    if (!res.success || !res.data) return toast.error(res.message || 'Could not create a key.');
    setNewKey(res.data.api_key);
    setConfirming(false);
    load();
  }

  async function saveWebhook(e: FormEvent) {
    e.preventDefault();
    setBusy('webhook');
    const res = await apiPut<Config>('/api/user/reseller-api/webhook', { url: webhook.trim() || null });
    setBusy(null);
    if (!res.success || !res.data) {
      return toast.error(res.errors?.url?.[0] || res.message || 'Could not save the webhook.');
    }
    setConfig(res.data);
    toast.success(res.data.webhook_url ? 'Webhook saved.' : 'Webhook removed.');
  }

  async function testWebhook() {
    setBusy('test');
    const res = await apiPost<{ status: number }>('/api/user/reseller-api/webhook/test');
    setBusy(null);
    if (!res.success || !res.data) return toast.error(res.message || 'Test failed.');
    const { status } = res.data;
    if (status >= 200 && status < 300) toast.success(`Your website answered ${status}. Webhook works.`);
    else toast.error(`Your website answered ${status}. It must answer 200.`);
  }

  if (!isReseller) {
    return (
      <div className="card p-8 text-center">
        <KeyRound className="mx-auto mb-3 text-slate-300" size={40} aria-hidden />
        <h1 className="font-semibold text-slate-700">Reseller API</h1>
        <p className="text-sm text-slate-500">
          This is for reseller accounts only. Contact support to become a reseller.
        </p>
      </div>
    );
  }
  if (error) {
    return (
      <div className="card p-8 text-center" role="alert">
        <p className="mb-4 text-slate-600">{error}</p>
        <button onClick={load} className="btn-primary">Try again</button>
      </div>
    );
  }
  if (!config) {
    return (
      <div className="flex min-h-[40vh] items-center justify-center text-slate-400" role="status" aria-label="Loading">
        <Loader2 className="animate-spin" aria-hidden />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-extrabold text-slate-800">Reseller API</h1>
        <p className="text-sm text-slate-500">
          Connect your own website. Orders are paid from your wallet and delivered automatically.
        </p>
      </div>

      {!config.enabled && (
        <div className="flex gap-3 rounded-2xl bg-red-50 p-4 text-sm text-red-700" role="alert">
          <AlertTriangle size={18} className="shrink-0" aria-hidden />
          API access is turned off for your account. Contact support.
        </div>
      )}

      <div className="card flex flex-wrap items-center justify-between gap-3 p-5">
        <div className="flex items-center gap-3">
          <Wallet className="text-primary-dark" aria-hidden />
          <div>
            <p className="text-xs text-slate-500">Wallet balance</p>
            <p className="text-lg font-extrabold text-primary-dark">{money(user?.balance)}</p>
          </div>
        </div>
        <Link href="/user/add-funds" className="btn-primary">Add Funds</Link>
      </div>

      <section className="card space-y-4 p-5">
        <h2 className="font-bold text-slate-800">API key</h2>
        <CopyField label="Base URL" value={BASE} />

        {newKey ? (
          <div className="space-y-2 rounded-xl bg-amber-50 p-4" role="status">
            <p className="text-sm font-semibold text-amber-800">
              Copy this key now. For security it will not be shown again.
            </p>
            <CopyField label="Your new API key" value={newKey} />
          </div>
        ) : (
          <p className="text-sm text-slate-600">
            {config.key_hint ? (
              <>
                Current key: <code className="font-semibold">{config.key_hint}</code> ·{' '}
                {config.last_used_at
                  ? `last used ${new Date(config.last_used_at).toLocaleString()}`
                  : 'never used'}
              </>
            ) : (
              'You have no API key yet.'
            )}
          </p>
        )}

        {confirming ? (
          <div className="rounded-xl bg-red-50 p-4">
            <p className="mb-3 text-sm text-red-700">
              Your current key will stop working immediately. Your website cannot order until you put the
              new key there.
            </p>
            <div className="flex flex-wrap gap-2">
              <button onClick={createKey} disabled={busy === 'key'} className="btn-primary">
                {busy === 'key' && <Loader2 size={16} className="animate-spin" aria-hidden />}
                Replace key
              </button>
              <button onClick={() => setConfirming(false)} className="btn-outline">Cancel</button>
            </div>
          </div>
        ) : (
          <button
            onClick={() => (config.key_hint ? setConfirming(true) : createKey())}
            disabled={!config.enabled || busy === 'key'}
            className={config.key_hint ? 'btn-outline disabled:opacity-60' : 'btn-primary'}
          >
            {busy === 'key' ? (
              <Loader2 size={16} className="animate-spin" aria-hidden />
            ) : (
              <KeyRound size={16} aria-hidden />
            )}
            {config.key_hint ? 'Create a new key' : 'Create API key'}
          </button>
        )}
        <p className="text-xs text-slate-500">
          Anyone with this key can spend your balance. Keep it on your server, never in browser or app code.
        </p>
      </section>

      <section className="card space-y-4 p-5">
        <div>
          <h2 className="font-bold text-slate-800">Webhook (optional)</h2>
          <p className="text-sm text-slate-500">
            We send the result to this address when an order is completed or cancelled.
          </p>
        </div>
        <form onSubmit={saveWebhook} className="space-y-3">
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-slate-600">Webhook URL</span>
            <input
              type="url"
              name="webhook"
              className="input"
              placeholder="https://yourshop.com/mhgs-webhook"
              value={webhook}
              onChange={(e) => setWebhook(e.target.value)}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <button disabled={busy === 'webhook'} className="btn-primary">
              {busy === 'webhook' && <Loader2 size={16} className="animate-spin" aria-hidden />}
              Save
            </button>
            {config.webhook_url && (
              <button
                type="button"
                onClick={testWebhook}
                disabled={busy === 'test'}
                className="btn-outline disabled:opacity-60"
              >
                {busy === 'test' && <Loader2 size={16} className="animate-spin" aria-hidden />}
                Send test
              </button>
            )}
          </div>
        </form>
        {config.webhook_url && config.webhook_secret && (
          <CopyField label="Webhook secret" value={config.webhook_secret} />
        )}
      </section>

      <section className="card space-y-4 p-5">
        <h2 className="font-bold text-slate-800">How to use</h2>
        <p className="text-sm text-slate-600">
          Send your key in the <code className="font-semibold">X-API-Key</code> header with every request.
        </p>
        <ul className="space-y-2 text-sm">
          {ENDPOINTS.map(([method, path, about]) => (
            <li key={path + method} className="rounded-xl bg-slate-50 p-3">
              <code className="break-all font-semibold text-slate-800">
                {method} {path}
              </code>
              <p className="text-slate-500">{about}</p>
            </li>
          ))}
        </ul>
        <h3 className="text-sm font-semibold text-slate-700">Place a top-up order</h3>
        <Code>{TOPUP_EXAMPLE}</Code>
        <h3 className="text-sm font-semibold text-slate-700">Answer</h3>
        <Code>{RESULT_EXAMPLE}</Code>
        <ul className="list-disc space-y-1 pl-5 text-sm text-slate-600">
          <li>
            <b>reference</b> is your own order number. Sending the same one again never charges you twice, so
            it is safe to retry after a timeout.
          </li>
          <li>
            <b>status</b> is processing, completed or cancelled. An order we could not deliver is cancelled
            and refunded to your wallet.
          </li>
          <li>For voucher packages leave out account_info; the codes arrive in voucher_codes.</li>
          <li>
            Verify webhooks: X-MHGS-Signature is the HMAC-SHA256 (hex) of X-MHGS-Timestamp + &quot;.&quot; +
            the raw body, using your webhook secret.
          </li>
        </ul>
      </section>
    </div>
  );
}
