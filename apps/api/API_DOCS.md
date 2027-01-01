# MH Game Shop — Mobile App API Reference

Complete customer-facing REST + Realtime API for building the mobile app
(Android / iOS / Flutter / React Native). This is everything the app needs and
nothing it shouldn't touch.

> Admin (`/api/admin/*`), Telegram-bot (`/api/bot/*`) and payment webhook
> (`/api/webhook/*`, `/uddoktapay*`) endpoints are **server-to-server only** — the
> mobile app must **never** call them.

---

## 1. Base URL & Setup

| Environment | Base URL |
|-------------|----------|
| Local dev   | `http://localhost:4000` |
| Production  | `https://api.mhgameshop.com` (your deployed API host) |

- Every endpoint below is prefixed with `/api`.
- Default API port: **4000**.
- Request bodies: `application/json`. Send `Content-Type: application/json`.
- Uploaded images are served under `/storage/...`; the API returns relative paths
  (e.g. `storage/products/ff.png`) — prefix with the base URL to display them.

### Health check
```
GET /api/health
→ { "success": true, "data": { "status": "ok", "db": true, "uptime": 123.4 } }
```
Use on splash to detect a dead backend. No auth.

---

## 2. Authentication

The API issues a **JWT valid for 7 days**. It is returned in the login/register
response body **and** set as an httpOnly cookie (for the website).

> **Mobile apps: use the `token` from the response body.** Store it securely
> (iOS Keychain / Android EncryptedSharedPreferences) and send it on every
> protected request:
>
> ```
> Authorization: Bearer <token>
> ```

The `Bearer` header path is fully supported by every protected route. Ignore the
cookie on mobile.

### Roles
`user` (customer), `reseller` (custom pricing), `admin`. The app is for
`user` / `reseller`. An `admin` token works too but the app has no admin screens.

### Auth failure signals
- `401 "Unauthenticated."` — no/expired/invalid token → send user to login.
- `401 "Invalid or expired token."` — same handling.
- `403 "Account is disabled."` — banned account (`status = 0`).

---

## 3. Response Envelope

Every response uses a uniform shape (two documented exceptions: `POST /api/orders`
and `GET /api/health` — noted where they occur).

**Success:**
```json
{ "success": true, "message": "optional text", "data": { ... } }
```

**Paginated success:**
```json
{
  "success": true,
  "data": { "items": [ ... ], "page": 1, "perPage": 20, "total": 57, "totalPages": 3 }
}
```
`perPage` is capped at **100**; default **20**. Query with `?page=&perPage=`.

**Error:**
```json
{ "success": false, "message": "Human readable error", "errors": { "field": ["msg"] } }
```
`errors` (a field→messages map) is present on Zod validation failures.

### Status codes
| Code | Meaning |
|------|---------|
| 200  | OK |
| 201  | Created (register, order placed) |
| 400  | Bad request (e.g. missing order id in a callback) |
| 401  | Not authenticated / invalid or expired token |
| 403  | Account disabled / special offer locked |
| 404  | Not found |
| 409  | Conflict (duplicate email, replayed `idempotency_key`) |
| 422  | Validation failed (`errors` map) / business rule (insufficient balance, out of stock) |
| 429  | Rate limited |
| 502  | Upstream provider down (e.g. UID checker) |
| 5xx  | Server error |

### Rate limits (per IP, per minute)
- General: **100 / min** (all `/api/*`).
- Auth (`/register`, `/login`, `/google/token`): **5 / min**.
- Order placement (`POST /api/orders`): **10 / min**.

On `429` the body is `{ "success": false, "message": "Too many requests..." }`.
Standard `RateLimit-*` headers are sent — respect `RateLimit-Reset`.

---

## 4. Data Model Reference

Money fields (`balance`, `price`, `amount`, `buyRate`, `profit`) are Prisma
`Decimal` → returned as **strings** like `"80.00"`. Timestamps are ISO-8601
strings. Field names are **camelCase**.

### Enums
| Enum | Values |
|------|--------|
| `ProductType` | `topup`, `voucher`, `ingame`, `subscription`, `autolike` |
| `OrderStatus` | `pending`, `processing`, `autoprocessing`, `completed`, `cancelled`, `hold` |
| `TrxType` | `credit`, `debit` |
| `DepositStatus` | `pending`, `paid`, `failed` |
| `ComboItemStatus` | `pending`, `success`, `failed` |
| `Role` | `user`, `admin`, `reseller` |

### User (as returned by auth/profile)
| Field | Type | Notes |
|-------|------|-------|
| `id` | int | |
| `name` | string | |
| `email` | string | |
| `phone` | string \| null | only in `/api/user/profile` |
| `avatar` | string \| null | uploaded avatar path/URL |
| `balance` | string | wallet balance, e.g. `"150.00"` |
| `role` | string | `user` / `reseller` / `admin` |
| `createdAt` | ISO date | only in `/api/user/profile` |

### Category
`{ id, title, icon, orderColumn, status }`

### Product
| Field | Type | Notes |
|-------|------|-------|
| `id` | int | |
| `categoryId` | int | |
| `title` | string | |
| `slug` | string | use for `GET /api/products/:slug` |
| `type` | ProductType | drives checkout UI (see §12) |
| `image` | string \| null | storage path |
| `description` | string \| null | HTML/markdown allowed |
| `formFields` | array \| null | dynamic checkout inputs (see §12) |
| `special` | bool | locked offer if `true` |
| `unlockThreshold` | int | lifetime ৳ spend required to unlock |
| `orderColumn` | int | sort order |
| `status` | int | `1` active |
| `category` | Category | included |
| `variations` | Variation[] | included |
| `comboPackages` | ComboPackage[] | only on `GET /:slug` |

### Variation (a single buyable package)
| Field | Type | Notes |
|-------|------|-------|
| `id` | int | send as `variation_id` when ordering |
| `productId` | int | |
| `title` | string | e.g. `"100 Diamond"` |
| `price` | string | selling price ৳ |
| `stock` | int | voucher stock (topups usually large) |
| `automatic` | bool | auto-fulfilled if `true` |
| `status` | int | `1` active |
| `buyRate` / `profit` | string | **internal margin — ignore in the app** |
| `provider`, `providerProductId` | string \| null | **internal routing — ignore** |

### ComboPackage (bundle) & ComboPackageItem
```
ComboPackage: { id, productId, title, price, stock, status, orderColumn, items: ComboPackageItem[] }
ComboPackageItem: { id, comboPackageId, title, quantity, orderColumn }
```
Order a combo by sending `variation_id: "combo-<comboPackage.id>"` (see §8).

### Order
| Field | Type | Notes |
|-------|------|-------|
| `id` | int | |
| `userId` | int | |
| `productId` | int \| null | |
| `variationId` | int \| null | null for combo orders |
| `comboPackageId` | int \| null | set for combo orders |
| `quantity` | int | |
| `amount` | string | total charged ৳ |
| `trackId` | string | unique public tracking code |
| `accountInfo` | object \| null | what the user submitted (e.g. `{ player_id }`) |
| `voucherCode` | string \| null | delivered code(s) for voucher orders |
| `deliveryMessage` | string \| null | delivery note / failure reason |
| `status` | OrderStatus | |
| `createdAt` | ISO date | |
| `product`, `variation`, `comboPackage` | objects | included in list/detail |
| `comboOrderItems` | ComboOrderItem[] | only in order **detail** |
| `profit`, `topupRefId`, `paymentMethod` | | internal — ignore |

### ComboOrderItem (sub-item of a combo order)
`{ id, orderId, comboPackageItemId, itemIndex, status (ComboItemStatus), responseContent, comboPackageItem, comboVoucher }`

### Transaction (wallet ledger)
`{ id, userId, orderId, trxType (credit|debit), amount, paymentMethod, transactionId, remarks, createdAt }`

### Deposit
`{ id, userId, amount, paymentMethod, transactionId, status (DepositStatus), createdAt }`

### Slider (home banner)
`{ id, title, image, url, orderColumn, status }`

---

## 5. Auth Endpoints — `/api/auth`

### Register
`POST /api/auth/register`
```json
{ "name": "Rahim", "email": "rahim@mail.com", "password": "secret123", "ref": "ABC123" }
```
- `name` 2–255, `email` valid, `password` **6–100** chars, `ref` (referral code) optional (≤32, bad code silently ignored).
- **201** → `{ "success": true, "message": "Registration successful.", "data": { "user": {…}, "token": "…" } }`
- **409** `"Email is already registered."`
- **422** validation (`errors` map).

### Login
`POST /api/auth/login`
```json
{ "email": "rahim@mail.com", "password": "secret123" }
```
- **200** → `{ "data": { "user": {…}, "token": "…" } }`
- **401** `"Invalid credentials."` · **403** `"Account is disabled."`

### Google sign-in (native mobile SDK)
1. `GET /api/auth/google/config` → `{ "data": { "enabled": true, "serverClientId": "xxx.apps.googleusercontent.com" } }`
   Configure the native Google Sign-In SDK with `serverClientId`. If `enabled` is
   `false`, hide the Google button.
2. App obtains a Google **ID token**, then:
   `POST /api/auth/google/token`
   ```json
   { "idToken": "<google-id-token>", "ref": "ABC123" }
   ```
   - **200** → `{ "data": { "user": {…}, "token": "…", "isNew": true } }`
   - `isNew` = `true` on first sign-up (use it to trigger onboarding / apply `ref`).

> Do **not** use `GET /api/auth/google` or `/google/callback` in the app — those
> are the website's browser redirect flow.

### Current user
`GET /api/auth/me` — **auth** → `{ "data": { "user": {…} } }`. Use on app launch to
validate a stored token.

### Logout
`POST /api/auth/logout` → clears the web cookie. On mobile, just delete the stored token.

---

## 6. Catalog & Home (public, no auth)

### Products list
`GET /api/products` — active products, each with `category` and in-stock
`variations`. Cached ~5 min. (Voucher variations are hidden when out of stock;
topup/other types always show.)
```json
{ "data": [
  { "id": 1, "title": "Free Fire", "slug": "free-fire", "type": "topup",
    "image": "storage/products/ff.png", "formFields": null,
    "special": false, "unlockThreshold": 0,
    "category": { "id": 3, "title": "Popular", "icon": null },
    "variations": [
      { "id": 10, "title": "100 Diamond", "price": "80.00", "stock": 999,
        "automatic": true, "status": 1 }
    ] }
] }
```

### Single product (+ combos)
`GET /api/products/:slug` — one product with `variations` **and** `comboPackages`
(each with `items`). **404** `"Product not found."`

### Categories
`GET /api/categories` → active categories (for nav / filters).

### Sliders (home banners)
`GET /api/sliders` → active sliders in display order. Each `url` is an optional
tap target (deep link or product slug).

### Public settings (branding + flags)
`GET /api/settings` → **only** whitelisted, safe-to-expose keys as a flat
`{ key: value }` map. Provider keys / secrets are never exposed.

Whitelisted keys:
```
site_name, site_title, site_description, site_logo, site_favicon, home_title,
pwa_name, pwa_short_name, pwa_icon,
enable_notice, notice_title, notice_content, notice_background_color, notice_font_color,
facebook_url, instagram_url, youtube_url, whatsapp_number, telegram_url,
messenger_url, support_time,
wallet, uddoktapay_enabled, wallet_pay_image, instant_pay_image, unipin_redeem_url,
maintenance_mode, maintenance_message,
meta_title, meta_description, meta_keywords,
fb_pixel_id, fb_pixel_enabled
```
- `wallet` (`"1"`/`"0"`): whether wallet payment is enabled.
- `uddoktapay_enabled`: whether the gateway is available.
- `maintenance_mode` (`"1"`): show a maintenance screen using `maintenance_message`.
- `enable_notice` + `notice_*`: home notice banner.

### Home feed
- `GET /api/home/latest-orders` → last 10 completed/processing orders (social proof):
  ```json
  { "data": [ { "id": 555, "status": "completed", "amount": "80.00",
    "createdAt": "…", "title": "100 Diamond", "productImage": "storage/…",
    "user": "Rahim", "avatar": "storage/…" } ] }
  ```
- `GET /api/home/top-users` → this month's (or all-time) top spenders, or `[]` if disabled:
  ```json
  { "data": [ { "rank": 1, "user": "Rahim", "avatar": null, "total": 5200, "tier": "Gold" } ] }
  ```
  Only safe fields (name + avatar) are exposed — never email/phone/balance.

---

## 7. Player ID (UID) Checker

`POST /api/uid-checker` (no auth)
```json
{ "player_id": "123456789" }
```
- **200** →
  ```json
  { "data": { "player_id": "123456789", "nickname": "PROGamer", "region": "BD",
    "level": 60, "likes": 200, "exp": null, "creditScore": null,
    "brPoints": null, "csPoints": null, "guild": null,
    "createdAt": null, "lastLogin": null } }
  ```
  Fields beyond `nickname` may be `null` depending on the provider.
- **422** `"Could not verify this Player ID."`
- **502** `"UID checker service is unavailable."` (retry/backoff).

Use to confirm a Free Fire account before ordering (show `nickname` for confirmation).

---

## 8. Orders — `/api/orders` (auth required)

### Place an order
`POST /api/orders`
```json
{
  "variation_id": "10",
  "payment_method": "wallet",
  "account_info": { "player_id": "123456789" },
  "quantity": 1,
  "idempotency_key": "b3f1c2a4-...-unique"
}
```
| Field | Rules |
|-------|-------|
| `variation_id` | **required** string. A variation id (`"10"`) **or** a combo package as `"combo-<id>"`. |
| `payment_method` | **required** — `"wallet"` or `"instant"` (the gateway the admin has selected; `"uddoktapay"` is still accepted and means the same). |
| `account_info` | object of string→string (keys match the product's `formFields`; e.g. `{ "player_id": "…" }`). Nullable for products that need no input (e.g. plain vouchers). |
| `quantity` | optional int **1–100** (default 1). |
| `idempotency_key` | **required**, **8–64** chars, unique per attempt. Prevents double-charge. |
| `fbp`, `fbc` | optional Facebook Pixel cookies — **the app can omit these**. |

**Response — NOTE: not the standard envelope.** Fields are top-level:
- Wallet paid → **201** `{ "success": true, "order_id": 555 }`
- Instant → **201** `{ "success": true, "order_id": 555, "redirect_url": "https://pay..." }`
  Open `redirect_url` in an in-app browser / WebView; the server is called back on payment.

**Errors:**
- **409** `"Duplicate request — this order was already submitted."` (replayed key).
- **422** `"Invalid variation."` / `"Invalid combo package."`
- **422** `"Sorry, this item is out of stock."` / `"Sorry, this combo package is out of stock."`
- **422** voucher stock: `"দুঃখিত, এই ভাউচারের স্টক Nটি — Mটি দেওয়া যাচ্ছে না।"`
- **422** `"Insufficient balance."` (wallet, not enough funds).
- **403** special offer locked: `"এই স্পেশাল অফারটি এখনো লক করা — আনলক করতে আরও ৳N টপ-আপ করুন।"`

> **Generate a fresh `idempotency_key` per attempt** (a UUID v4 is ideal). Reuse the
> same key only when retrying the **exact** same submission after a network failure.

### My orders (paginated)
`GET /api/orders?page=1&perPage=20` — current user's orders, newest first. Unpaid
`pending` orders are hidden. Items include `product`, `variation`, `comboPackage`.

### Order detail
`GET /api/orders/:id` — one order (must be yours) incl. combo sub-items
(`comboOrderItems`). **404** `"Order not found."` if not yours / missing.

**Status meaning for the app:** `processing` / `autoprocessing` → in progress;
`completed` → delivered (show `voucherCode` / `deliveryMessage`); `cancelled` →
failed & refunded; `hold` → manual review; `pending` → payment not completed.

---

## 9. Deposits (Add Funds) — `/api/deposits` (auth required)

`POST /api/deposits/initiate`
```json
{ "amount": 100 }
```
- `amount` positive, min **10**, max **1,000,000**.
- **200** → `{ "message": "Redirecting to payment...", "data": { "deposit_id": 7, "redirect_url": "https://pay..." } }`
- Open `redirect_url` in a WebView. Balance updates via server webhook once paid —
  refetch `/api/auth/me` (or listen on the socket) after the WebView closes.
- **422** validation (amount out of range).

---

## 10. User Account — `/api/user/*` (all auth required)

| Method & Path | Purpose |
|---------------|---------|
| `GET /profile` | Full profile + `totalSpent`, `level`, `levels` ladder |
| `PUT /profile` | Update `name` (req) + optional `phone`, `avatar`, `password` |
| `GET /prices` | This user's special price overrides |
| `GET /orders?page=&perPage=` | Paginated orders (same as `/api/orders`) |
| `GET /codes?page=&perPage=` | Completed **voucher** orders with a redeem code |
| `GET /transactions?page=&perPage=` | Wallet transaction history |
| `GET /referral` | My referral code, stats, invitee list |
| `POST /referral` | Apply a referral code — `{ "code": "ABC123" }` |
| `GET /creator` | My submitted creator videos + terms |
| `POST /creator` | Submit a video — `{ "url": "…", "views": 1000, "note": "…" }` |
| `GET /spin` | Spin-wheel status (enabled? prizes? can spin?) |
| `POST /spin` | Do a spin, claim bonus |
| `GET /saved-accounts?product_id=1` | Saved Player IDs for a game |
| `POST /saved-accounts` | Save/update — `{ "product_id": 1, "player_id": "…", "nickname": "…" }` |
| `POST /saved-accounts/remove` | Remove one — `{ "product_id": 1, "player_id": "…" }` |

### `GET /profile` response
```json
{ "data": {
  "id": 12, "name": "Rahim", "email": "…", "phone": "017…", "avatar": null,
  "balance": "150.00", "role": "user", "createdAt": "…",
  "totalSpent": 5200,
  "level": { "name": "Gold", "min": 10000, "discount": 0 },
  "levels": [ { "name": "Bronze", "min": 2000, "discount": 0 }, … ]
} }
```

### `PUT /profile` body
```json
{ "name": "Rahim Uddin", "phone": "017xxxxxxxx", "avatar": "https://…", "password": "newpass123" }
```
`name` required (2–255). Others optional; `password` (6–100) only if changing.

### `GET /prices` response
```json
{ "data": { "overrides": { "10": 75, "11": 140 } } }
```
Map of `variationId` → this user's special price. Apply it over the variation's
`price` on product screens when present.

### Referral / creator / spin / saved-accounts
- `POST /referral` → **422** with a message if the code is invalid / self / already set.
- `POST /creator` → **422** if submission rules fail.
- `POST /spin` → **422** if not allowed yet (already spun / disabled). `GET /spin`
  first to render the wheel and eligibility.
- `GET /saved-accounts` returns `[]` when `product_id` is missing/invalid.

---

## 11. Realtime (Socket.IO) — live order updates

Push updates instead of polling order status.

- Same host, path `/socket.io`.
- Authenticate by passing the JWT in the handshake:

```js
import { io } from 'socket.io-client';
const socket = io('https://api.mhgameshop.com', { auth: { token: '<jwt>' } });

socket.on('order:status', (order) => {
  // { id, userId, status, voucherCode, deliveryMessage }
  // fired whenever one of THIS user's orders changes status
});
```

The logged-in user auto-joins their private room `user:<id>` and receives only
their own order events. Guests (no token) receive no order data. Use `order:status`
to update the order screen and to detect wallet-balance changes after fulfilment
(then refetch `/api/auth/me` or `/api/user/profile`).

---

## 12. Dynamic Checkout Inputs (`product.formFields`)

For manual-topup products, `product.formFields` describes the inputs to render at
checkout. It is a JSON array; each entry looks like:
```json
{ "key": "player_id", "label": "Player ID", "type": "text",
  "placeholder": "Enter your UID", "options": ["EU", "NA"] }
```
- Render one input per entry. `type` is typically `text`/`number`/`select`
  (`options` present for `select`).
- Collect values into `account_info` keyed by each `key`, then send it in
  `POST /api/orders`.
- When `formFields` is `null`/empty:
  - `type = "topup"` / `"ingame"` → usually just a Player ID (`{ "player_id": "…" }`).
  - `type = "voucher"` → no input needed → `account_info: null`.

Product `type` → suggested UI:
| type | UI |
|------|----|
| `topup` | Player ID input (+ optional UID check) → variation grid |
| `voucher` | quantity selector → delivered as `voucherCode` |
| `ingame` | `formFields` inputs → variation grid |
| `subscription` | variation grid (duration tiers) |
| `autolike` | Player ID input → variation grid |

---

## 13. Typical Mobile App Flow

1. **Splash** → `GET /api/health`, `GET /api/settings` (branding + `maintenance_mode`), `GET /api/sliders`. Validate any stored token via `GET /api/auth/me`.
2. **Home** → `GET /api/products`, `GET /api/categories`, `GET /api/home/latest-orders`, `GET /api/home/top-users`.
3. **Auth** → `POST /api/auth/login` / `/register` / `/google/token`; store `token`.
4. **Product page** → `GET /api/products/:slug`; render `formFields`; optionally `POST /api/uid-checker`; apply `GET /api/user/prices` overrides.
5. **Checkout** → `POST /api/orders` with a fresh `idempotency_key`.
   - Wallet: success is immediate. UddoktaPay: open `redirect_url` in a WebView.
6. **Track** → Socket.IO `order:status`, or `GET /api/orders/:id`.
7. **Wallet** → `POST /api/deposits/initiate` → WebView; then `GET /api/user/transactions` + refresh balance.
8. **Profile/History** → `/api/user/profile`, `/orders`, `/codes`, `/referral`, `/spin`, `/saved-accounts`.

---

## 14. Notes & Gotchas

- **Money = strings.** `balance`/`price`/`amount` are Prisma `Decimal` strings
  (`"80.00"`). Never do float math on them directly — use a decimal/money helper.
- **Order response is un-enveloped** (`{ success, order_id, redirect_url? }`) — the
  only place `data` is not used.
- **camelCase fields.** Responses use `voucherCode`, `deliveryMessage`,
  `comboPackageId`, `createdAt`, etc.
- **Combo orders** send `variation_id: "combo-<id>"` and come back with
  `variationId: null`, `comboPackageId` set, and `comboOrderItems[]` in detail.
- **Ignore internal fields** (`buyRate`, `profit`, `provider`, `providerProductId`,
  `topupRefId`) even though some appear in responses.
- **Idempotency**: unique per attempt; replays return **409**.
- **Token expiry**: 7 days. On `401`, route to login.
- **CORS** restricts browser origins to the web/admin domains; native apps aren't
  subject to it. A WebView loading the **site** would be — but payments open the
  gateway URL directly, so that's fine.
- **Payment/webhook endpoints** (`/api/webhook/*`, `/uddoktapay*`) are
  server-to-server — the app just opens `redirect_url` and waits for the status to
  update (via Socket.IO or by refetching).
- **Pages** (terms/about/policy) are **not** exposed via a public app endpoint yet —
  link to the website or request one to be added if needed.
