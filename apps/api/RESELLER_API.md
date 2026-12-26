# MH Game Shop — Reseller API

<!-- The same guide is shown to resellers in apps/web/components/user/ResellerDocs.tsx; change both. -->

Connect your own website to MH Game Shop. You keep money in your wallet, your
website sends orders, and we deliver the top-up or give you the voucher code.

**Base URL:** `https://api.mhgameshop.com/api/v1`

## 1. Getting started

1. Ask us to make your account a **Reseller** account.
2. Log in at mhgameshop.com and add money: **Add Funds**.
3. Open **Reseller API** in your profile and create an API key. It is shown only once.
4. Send the key with every request:

```
X-API-Key: mhgs_xxxxxxxxxxxxxxxx
```

Call the API from your **server** only. Anyone who has the key can spend your balance.

Limit: 300 requests per minute per IP address (`429` above that).

## 2. Balance

`GET /balance`

```json
{ "success": true, "data": { "balance": 1000, "currency": "BDT", "processing_fee": 0.5 } }
```

## 3. Products

`GET /products` — active packages at **your** price.

```json
{
  "success": true,
  "data": [
    {
      "id": 3,
      "title": "Free Fire",
      "type": "topup",
      "fields": [{ "key": "player_id", "label": "Player ID", "required": true }],
      "packages": [{ "id": "12", "title": "115 Diamond", "price": 80, "in_stock": true }]
    }
  ]
}
```

- `packages[].id` is what you send as `package_id`. Treat it as text (`"12"`, `"combo-4"`).
- `fields` lists what `account_info` must contain. It is empty for vouchers.
- Prices can change; the `amount` in the order answer is what was charged.

## 4. Place an order

`POST /orders`

| Field | Required | Notes |
|---|---|---|
| `reference` | yes | Your own order number, up to 64 characters, unique per order |
| `package_id` | yes | From `/products` |
| `account_info` | for top-ups | The keys listed in `fields` |
| `quantity` | no | Vouchers only, 1–100. Top-ups are always 1 per order |

Top-up:

```json
{ "reference": "MYSHOP-1001", "package_id": "12", "account_info": { "player_id": "123456789" } }
```

Voucher:

```json
{ "reference": "MYSHOP-1002", "package_id": "20", "quantity": 2 }
```

Answer (`201`):

```json
{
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
}
```

`amount` is the total taken from your wallet: price × quantity + `processing_fee`.
The fee is charged once per order and is returned with the rest if the order is
cancelled.

| `status` | Meaning |
|---|---|
| `processing` | Paid, being delivered. Wait for the webhook or check again |
| `completed` | Delivered. For vouchers the codes are in `voucher_codes` |
| `cancelled` | Not delivered. The money is returned to your wallet |

If a delivery fails (for example the stock ran out or the player ID is wrong), the
order stays `processing` while we check it. We then deliver it, or cancel it and
return the money.

### Retrying safely

If a request times out, send it again with the **same `reference`**. You get the
existing order back (`200`, `"duplicate": true`) and are never charged twice.
Never create a new `reference` for the same customer order.

### Make your own package

Combine several of our packages into one of yours: our 25 Diamond (code `11`) and
50 Diamond (code `12`) become your 75 Diamond. Send `items` instead of
`package_id`. We create one order for each item. The codes (`package_id`) are on
the Reseller API page and in `GET /products`.

```json
{
  "reference": "MYSHOP-1003",
  "items": [{ "package_id": "11" }, { "package_id": "12" }],
  "account_info": { "player_id": "123456789" }
}
```

Answer: `data` has `reference`, `status`, `amount` and `processing_fee` (totals) and
`items`, where each item is a full order as above.

- 1 to 10 items. To send the same top-up twice, list it twice. Vouchers can use
  `quantity`.
- The money for all items is taken together. If the balance is too low or one
  package is not available, no order is created and nothing is charged.
- `account_info` is shared by all items. The processing fee is charged per item.
- `status`: `processing` (at least one item is not finished), `completed` (all
  delivered), `partial` (some delivered, the money for the cancelled ones is
  returned) or `cancelled` (none delivered, all money returned).

## 5. Check an order

- `GET /orders/{order_id}`
- `GET /orders?reference=MYSHOP-1001`

Same `data` as above. If you do not use webhooks, check every 10–30 seconds.

## 6. Webhook

Save an `https://` address on the Reseller API page. When an order becomes
`completed` or `cancelled` we `POST`:

```json
{ "event": "order.completed", "data": { "order_id": 555, "reference": "MYSHOP-1001", "status": "completed" } }
```

`data` is the full order from section 4. Events: `order.completed`,
`order.cancelled`, and `test` (from the **Send test** button).

For your own package the event is `bundle.updated`. We send it each time one of its
items is finished, with the whole package as `data`. It is done when `status` is not
`processing`.

- Answer with any `2xx` within 10 seconds. Otherwise we retry after 1, 5, 15, 60,
  180, 360 and 720 minutes.
- The same event can arrive more than once. Ignore one you already handled.

**Always check the signature**, otherwise anyone could send you a fake result:

```php
<?php
$secret    = 'whsec_...';                       // from the Reseller API page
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
// find your order by $order['reference'], then use $order['status']
$codes = []; // voucher codes, from one package or from each item of your own package
foreach ($order['items'] ?? [$order] as $item) {
    $codes = array_merge($codes, $item['voucher_codes'] ?? []);
}
http_response_code(200);
```

## 7. Errors

```json
{ "success": false, "message": "Insufficient balance." }
```

| HTTP | Meaning | What to do |
|---|---|---|
| 400 | Broken JSON | Fix the request |
| 401 | Wrong or missing API key | Check the key |
| 402 | Not enough balance | Add funds, then send the same `reference` again |
| 403 | API access is off, or the package is locked | Contact us |
| 404 | Package or order not found | Refresh `/products` |
| 409 | This `reference` is being processed right now | Wait a few seconds, send it again |
| 422 | Missing field, out of stock, wrong quantity | Read `message` |
| 429 | Too many requests | Slow down |
| 5xx | Problem on our side | Send the same `reference` again |

On `402`, `403`, `404` and `422` nothing was charged.

## 8. PHP example

```php
<?php
$ch = curl_init('https://api.mhgameshop.com/api/v1/orders');
curl_setopt_array($ch, [
    CURLOPT_POST           => true,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_TIMEOUT        => 60,
    CURLOPT_HTTPHEADER     => ['Content-Type: application/json', 'X-API-Key: ' . getenv('MHGS_API_KEY')],
    CURLOPT_POSTFIELDS     => json_encode([
        'reference'    => 'MYSHOP-1001',
        'package_id'   => '12',
        'account_info' => ['player_id' => '123456789'],
    ]),
]);
$result = json_decode(curl_exec($ch), true);

if (!empty($result['success'])) {
    // $result['data']['status'], $result['data']['voucher_codes']
}
```
