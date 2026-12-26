'use client';

import { useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { API_URL } from '@/lib/config';
import { useToast } from '@/components/ui/Toast';

/**
 * রিসেলার API-র পুরো গাইড, রিসেলারের ড্যাশবোর্ডে।
 * apps/api/RESELLER_API.md একই গাইডের ফাইল সংস্করণ — একটা বদলালে অন্যটাও বদলান।
 */
const BASE = `${API_URL}/api/v1`;

const SECTIONS = [
  ['docs-start', 'Getting started'],
  ['docs-balance', 'Balance'],
  ['docs-products', 'Products'],
  ['docs-order', 'Place an order'],
  ['docs-bundle', 'Make your own package'],
  ['docs-check', 'Check an order'],
  ['docs-webhook', 'Webhook'],
  ['docs-errors', 'Errors'],
  ['docs-php', 'PHP example'],
] as const;

const PRODUCTS = `{
  "success": true,
  "data": [
    {
      "id": 3,
      "title": "Free Fire",
      "type": "topup",
      "fields": [
        { "key": "player_id", "label": "Player ID", "required": true }
      ],
      "packages": [
        { "id": "12", "title": "115 Diamond", "price": 80, "in_stock": true }
      ]
    }
  ]
}`;

const TOPUP = `curl -X POST ${BASE}/orders \\
  -H "X-API-Key: YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "reference": "MYSHOP-1001",
    "package_id": "12",
    "account_info": { "player_id": "123456789" }
  }'`;

const VOUCHER = `{
  "reference": "MYSHOP-1002",
  "package_id": "20",
  "quantity": 2
}`;

const ANSWER = `{
  "success": true,
  "duplicate": false,
  "data": {
    "order_id": 555,
    "reference": "MYSHOP-1002",
    "status": "completed",
    "package_id": "20",
    "product": "UniPin",
    "package": "80 UC",
    "quantity": 2,
    "amount": 200.5,
    "processing_fee": 0.5,
    "account_info": null,
    "voucher_codes": ["CODE-1", "CODE-2"],
    "message": null,
    "created_at": "2026-12-26T08:00:00.000Z"
  }
}`;

const BUNDLE = `{
  "reference": "MYSHOP-1003",
  "items": [
    { "package_id": "11" },
    { "package_id": "12" }
  ],
  "account_info": { "player_id": "123456789" }
}`;

const BUNDLE_ANSWER = `{
  "success": true,
  "duplicate": false,
  "data": {
    "reference": "MYSHOP-1003",
    "status": "processing",
    "amount": 61,
    "processing_fee": 1,
    "items": [
      { "order_id": 556, "package_id": "11", "package": "25 Diamond", "status": "completed", ... },
      { "order_id": 557, "package_id": "12", "package": "50 Diamond", "status": "processing", ... }
    ]
  }
}`;

const WEBHOOK = `{
  "event": "order.completed",
  "data": {
    "order_id": 555,
    "reference": "MYSHOP-1001",
    "status": "completed"
  }
}`;

const WEBHOOK_PHP = `<?php
$secret    = 'whsec_...'; // Webhook secret from this page
$raw       = file_get_contents('php://input');
$timestamp = $_SERVER['HTTP_X_MHGS_TIMESTAMP'] ?? '';
$signature = $_SERVER['HTTP_X_MHGS_SIGNATURE'] ?? '';

$expected = hash_hmac('sha256', $timestamp . '.' . $raw, $secret);
if (!hash_equals($expected, $signature) || abs(time() - (int) $timestamp) > 300) {
    http_response_code(401);
    exit;
}

$event = json_decode($raw, true);
$order = $event['data'];
// Find your order by $order['reference'], then use $order['status'].
// Voucher codes: one package has them in $order, your own package in each item.
$codes = [];
foreach ($order['items'] ?? [$order] as $item) {
    $codes = array_merge($codes, $item['voucher_codes'] ?? []);
}
http_response_code(200);`;

const ORDER_PHP = `<?php
$ch = curl_init('${BASE}/orders');
curl_setopt_array($ch, [
    CURLOPT_POST           => true,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_TIMEOUT        => 60,
    CURLOPT_HTTPHEADER     => [
        'Content-Type: application/json',
        'X-API-Key: ' . getenv('MHGS_API_KEY'),
    ],
    CURLOPT_POSTFIELDS     => json_encode([
        'reference'    => 'MYSHOP-1001',
        'package_id'   => '12',
        'account_info' => ['player_id' => '123456789'],
    ]),
]);
$result = json_decode(curl_exec($ch), true);

if (!empty($result['success'])) {
    // $result['data']['status'], $result['data']['voucher_codes']
}`;

function Code({ title, children }: { title: string; children: string }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(children);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('Copy failed — select and copy manually.');
    }
  }

  return (
    <div className="overflow-hidden rounded-xl bg-slate-900">
      <div className="flex items-center justify-between gap-2 border-b border-slate-700 px-4 py-1.5 text-xs text-slate-300">
        {title}
        <button
          type="button"
          onClick={copy}
          aria-label={`Copy ${title}`}
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 hover:bg-slate-700"
        >
          {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre tabIndex={0} className="overflow-x-auto p-4 text-xs leading-relaxed text-slate-100">
        <code>{children}</code>
      </pre>
    </div>
  );
}

function Section({ id, children }: { id: (typeof SECTIONS)[number][0]; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-20 space-y-3 border-t border-slate-100 pt-5">
      <h3 className="font-bold text-slate-800">{SECTIONS.find(([key]) => key === id)?.[1]}</h3>
      {children}
    </section>
  );
}

function Endpoint({ children }: { children: string }) {
  return (
    <code className="block break-all rounded-lg bg-slate-100 px-3 py-2 text-sm font-semibold text-slate-800">
      {children}
    </code>
  );
}

function Table({ head, rows }: { head: string[]; rows: string[][] }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-slate-100">
      <table className="w-full text-left text-sm">
        <thead className="bg-slate-50 text-xs text-slate-500">
          <tr>
            {head.map((h) => (
              <th key={h} scope="col" className="px-3 py-2 font-semibold">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map(([first, ...rest]) => (
            <tr key={first} className="align-top">
              <th scope="row" className="px-3 py-2 font-mono text-xs font-semibold text-slate-800">{first}</th>
              {rest.map((cell, i) => (
                <td key={i} className="px-3 py-2 text-slate-600">{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ResellerDocs() {
  return (
    <div id="docs" className="card scroll-mt-20 space-y-5 p-5 text-sm text-slate-600">
      <div>
        <h2 className="text-lg font-bold text-slate-800">API documentation</h2>
        <p>Everything your developer needs to connect your website.</p>
      </div>

      <nav aria-label="Documentation sections" className="flex flex-wrap gap-2">
        {SECTIONS.map(([id, title]) => (
          <a
            key={id}
            href={`#${id}`}
            className="rounded-full bg-primary/5 px-3 py-1.5 text-xs font-semibold text-primary-dark hover:bg-primary/10"
          >
            {title}
          </a>
        ))}
      </nav>

      <Section id="docs-start">
        <ol className="list-decimal space-y-1 pl-5">
          <li>Add money to your wallet.</li>
          <li>Create an API key above. It is shown only once.</li>
          <li>Send the key in a header with every request:</li>
        </ol>
        <Code title="Header">X-API-Key: YOUR_API_KEY</Code>
        <p>
          Call the API from your server only. Limit: 300 requests per minute from one IP address.
        </p>
      </Section>

      <Section id="docs-balance">
        <Endpoint>GET /balance</Endpoint>
        <Code title="Answer">{'{ "success": true, "data": { "balance": 1000, "currency": "BDT", "processing_fee": 0.5 } }'}</Code>
      </Section>

      <Section id="docs-products">
        <Endpoint>GET /products</Endpoint>
        <p>
          Active packages at your own price. Send <b>packages.id</b> as package_id. <b>fields</b> lists what
          account_info must contain; it is empty for vouchers.
        </p>
        <Code title="Answer">{PRODUCTS}</Code>
      </Section>

      <Section id="docs-order">
        <Endpoint>POST /orders</Endpoint>
        <Table
          head={['Field', 'Required', 'Notes']}
          rows={[
            ['reference', 'Yes', 'Your own order number, up to 64 characters, different for every order'],
            ['package_id', 'Yes', 'From /products'],
            ['account_info', 'For top-ups', 'The keys listed in fields'],
            ['quantity', 'No', 'Vouchers only, 1–100. A top-up is always 1 per order'],
          ]}
        />
        <Code title="Top-up order">{TOPUP}</Code>
        <Code title="Voucher order (body)">{VOUCHER}</Code>
        <Code title="Answer">{ANSWER}</Code>
        <Table
          head={['Status', 'Meaning']}
          rows={[
            ['processing', 'Paid and being delivered. Wait for the webhook or check again'],
            ['completed', 'Delivered. For vouchers the codes are in voucher_codes'],
            ['cancelled', 'Not delivered. The money is returned to your wallet'],
          ]}
        />
        <p>
          <b>amount</b> is the total taken from your wallet: price × quantity + processing_fee. The fee is charged
          once per order and is returned with the rest if the order is cancelled.
        </p>
        <p>
          If a delivery fails, the order stays processing while we check it. We then deliver it, or cancel it and
          return the money.
        </p>
        <p className="rounded-xl bg-amber-50 p-3 text-amber-900">
          <b>If a request times out,</b> send it again with the same reference. You get the existing order back
          (&quot;duplicate&quot;: true) and are never charged twice. Do not create a new reference for the same
          customer order.
        </p>
      </Section>

      <Section id="docs-bundle">
        <p>
          Combine several of our packages into one of yours. Example: our 25 Diamond (code 11) and 50 Diamond
          (code 12) become your 75 Diamond package. When your customer has paid, send both codes in{' '}
          <b>items</b> instead of package_id. We create one order for each code. All codes are in{' '}
          <a href="#codes" className="font-semibold text-primary-dark underline">Package codes</a>.
        </p>
        <Code title="POST /orders (body)">{BUNDLE}</Code>
        <Code title="Answer (each item has all the order fields)">{BUNDLE_ANSWER}</Code>
        <ul className="list-disc space-y-1 pl-5">
          <li>1 to 10 items. To send the same top-up twice, list its code twice. Vouchers can use quantity.</li>
          <li>
            The money for all items is taken together. If your balance is too low or one package is not
            available, no order is created and nothing is charged.
          </li>
          <li>account_info is shared by all items. The processing fee is charged for each item.</li>
        </ul>
        <Table
          head={['Status', 'Meaning']}
          rows={[
            ['processing', 'At least one item is still being delivered'],
            ['completed', 'Every item is delivered'],
            ['partial', 'Some items were delivered. The money for the cancelled ones is returned'],
            ['cancelled', 'No item was delivered. All the money is returned'],
          ]}
        />
      </Section>

      <Section id="docs-check">
        <Endpoint>{'GET /orders/{order_id}'}</Endpoint>
        <Endpoint>GET /orders?reference=MYSHOP-1001</Endpoint>
        <p>
          The answer has the same data as a new order. For your own package, use the reference. Without a webhook, check every 10–30 seconds.
        </p>
      </Section>

      <Section id="docs-webhook">
        <p>
          Save your https:// address above. We POST to it when an order is completed or cancelled. Events:
          order.completed, order.cancelled and test. For your own package the event is bundle.updated: we send it
          each time one of its items is finished, with the whole package. It is done when status is not
          processing.
        </p>
        <Code title="What we send (data is the full order)">{WEBHOOK}</Code>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            Answer with 200 within 10 seconds. Otherwise we try again after 1, 5, 15, 60, 180, 360 and 720
            minutes.
          </li>
          <li>The same event can arrive more than once. Ignore one you already handled.</li>
          <li>Always check the signature, otherwise anyone could send you a fake result.</li>
        </ul>
        <Code title="Receive and verify (PHP)">{WEBHOOK_PHP}</Code>
      </Section>

      <Section id="docs-errors">
        <Code title="Error answer">{'{ "success": false, "message": "Insufficient balance." }'}</Code>
        <Table
          head={['Code', 'Meaning', 'What to do']}
          rows={[
            ['400', 'Broken JSON', 'Fix the request'],
            ['401', 'Wrong or missing API key', 'Check the key'],
            ['402', 'Not enough balance', 'Add funds, then send the same reference again'],
            ['403', 'API access is off, or the package is locked', 'Contact us'],
            ['404', 'Package or order not found', 'Load /products again'],
            ['409', 'This reference is being processed right now', 'Wait a few seconds, send it again'],
            ['422', 'Missing field, out of stock or wrong quantity', 'Read message'],
            ['429', 'Too many requests', 'Slow down'],
            ['5xx', 'Problem on our side', 'Send the same reference again'],
          ]}
        />
        <p>With 402, 403, 404 and 422 nothing was charged.</p>
      </Section>

      <Section id="docs-php">
        <Code title="Place an order (PHP)">{ORDER_PHP}</Code>
      </Section>
    </div>
  );
}
