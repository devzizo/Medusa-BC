# PRD: Medusa ↔ Business Central middleware

**Status:** draft for build · **Owner:** Hoven · **Date:** 2026-10-29
**Repo:** `devzizo/Medusa-BC` · **Runtime:** Cloudflare Workers

> **ملخص بالعربي:** خدمة وسيطة مستقلة خارج Medusa تربط متجر Medusa بـ Microsoft Dynamics 365
> Business Central. تقرأ الأصناف والأسعار والمخزون من BC وتكتبها في Medusa، وتربط المستودعات وطرق
> الدفع، ولاحقًا ترسل الطلبات من Medusa إلى BC. لا يُثبَّت شيء داخل Medusa: الوسيط يتكلم مع Medusa
> عبر Admin API بمفتاح سري (`sk_…`)، ومع BC عبر Entra ID (Client credentials). الإعدادات والتوكنات
> في متغيرات Cloudflare وأسرارها، ولا توكن في المستودع.

---

## 1. Why

The same integration exists today as a Medusa plugin (`@hoven/medusa-bc`, branch `alpha` of
`devzizo/essentials-starter`). It works, but living inside Medusa means:

- every change ships with a Medusa build and deploy (and its migrations);
- a long BC import runs inside the store's own server process;
- Medusa's database carries the integration's tables.

The middleware moves all of that out. Medusa stays a plain Medusa; the integration becomes a small
service that can be deployed, paused and rolled back on its own.

## 2. Goals and non-goals

**Goals**

1. Keep Medusa's catalog, prices and stock in step with Business Central, BC being the source of truth.
2. Map Medusa stock locations ↔ BC locations, and Medusa payment providers ↔ BC payment methods.
3. Later (phase 2): send Medusa orders to BC as sales documents.
4. All settings, including the Medusa token and the BC token, configurable without code changes.
5. Every run is observable: what it read, what it wrote, what it skipped and why.

**Non-goals**

- No code inside Medusa (no plugin, no module, no migration). Optional later: one tiny subscriber that
  pings the middleware on `order.placed`, only if polling proves too slow.
- No writes to BC in phase 1 (read only).
- No storefront changes.
- Not a general iPaaS: one Medusa store ↔ one BC company.

## 3. Users

| Who | Needs |
|---|---|
| Store owner / ops | Press "sync", see what changed, map locations and payment methods. |
| Developer | Configure tokens, deploy, read logs, re-run a failed run. |
| Scheduler (cron) | Run syncs on a schedule with no human. |

## 4. Architecture

```
            ┌──────────────────────── Cloudflare ────────────────────────┐
 Admin ───► │  Worker (HTTP: page + /api/middleware/*)                     │
 (browser)  │      │                                                       │
            │      ▼                                                       │
            │  Durable Object "MiddlewareStore" (SQLite + alarms)          │
            │   settings · mappings · runs · work queue                    │
            └──────────────┬───────────────────────────────────────────────┘
                           │
                     Medusa Admin API (sk_ secret key)
                     Business Central API v2.0 + OData (Entra ID token)
```

- **Worker (HTTP)**: the admin page (static assets in `public/`, one tab per feature: Settings,
  Locations, Payment methods, Item sync) and the API in `src/api.js`.
- **Durable Object `MiddlewareStore`** (`src/store.js`, SQLite storage): everything the page saves and
  every sync run. Built instead of D1 + Queues because it needs no resource created in advance (the
  deploy creates it), is strongly consistent, and its **alarms** drive a long run on the server.
- **Steps under a call budget**: one invocation may make 50 subrequests on the free plan. A sync is a
  chain of steps (`src/sync/items.js`); each makes at most `SYNC_STEP_BUDGET` calls (default 40),
  saves where it stopped, and sets an alarm for the next. Nothing depends on the page staying open.
- **Cron Triggers** (later): start scheduled runs through the same Durable Object.
- **Secrets** (Wrangler secrets, never in git): Medusa secret key, BC client secret, middleware admin token.

## 5. Settings (tokens and connection)

All settings come from the Worker environment, set in the Cloudflare dashboard (Variables and
Secrets); `wrangler.jsonc` keeps only `MEDUSA_BACKEND_URL` and sets `keep_vars` so deploys never
overwrite the dashboard. Secrets only as dashboard secrets / `wrangler secret put`, or `.dev.vars`
locally (git-ignored).
`.dev.vars.example` in the repo lists every name.

### 5.1 Medusa

| Name | Kind | Example | Notes |
|---|---|---|---|
| `MEDUSA_BACKEND_URL` | var | `https://hoven-sa.medusajs.app` | |
| `MEDUSA_ADMIN_API_KEY` | **secret** | `sk_…` | Medusa Admin → Settings → Secret API Keys. Sent as `Authorization: Basic <sk_…>` (Medusa docs: Basic, **not** Bearer; Bearer gives 401). Acts as the admin user who created it, so create a dedicated user for the integration. |
| `MEDUSA_SALES_CHANNEL_ID` | var | `sc_…` | Channel new products join. Empty = the store's default. |

### 5.2 Business Central

| Name | Kind | Example | Notes |
|---|---|---|---|
| `BC_ENVIRONMENT_URL` | var | `https://api.businesscentral.dynamics.com/v2.0/<tenant>/Production` | With or without `/api/v2.0`. |
| `BC_TENANT_ID` | var | GUID | Entra tenant. |
| `BC_CLIENT_ID` | var | GUID | Entra app registration (API permission `API.ReadWrite.All` / `Automation.ReadWrite.All`, app registered in BC "Microsoft Entra Applications"). |
| `BC_CLIENT_SECRET` | **secret** | | Client secret of that app. |
| `BC_COMPANY_ID` | var | GUID | Chosen from `/companies`; the company's **name** is read from BC at run time (OData needs the name, see §7.3). |
| `BC_AUTHORITY_URL` | var | `https://login.microsoftonline.com` | Override only for tests (a local fake Entra). |
| `BC_PRICE_LIST_SERVICE` | var | `SalesPriceLists` | Published page 7016. |
| `BC_PRICE_LIST_LINE_SERVICE` | var | `PriceListLines` | Published page 7001. |
| `BC_INVENTORY_SERVICE` | var | `ItemLedgerEntries` | Published page 38. |
| `BC_VAT_BUS_POSTING_GROUP` | var | `DOMESTIC` | Decides which VAT-inclusive price lists apply. |
| `BC_GEN_BUS_POSTING_GROUP` | var | `DOMESTIC` | Kept for documents sent to BC (phase 2). |

### 5.3 Middleware

| Name | Kind | Notes |
|---|---|---|
| `MIDDLEWARE_ADMIN_TOKEN` | **secret**, optional | Extra lock: when set, every `/api/middleware/*` call needs it as a Bearer token and the page asks for it. Unset (the owner's choice), the page relies on Cloudflare Access alone. |
| `SYNC_ITEMS_CRON`, `SYNC_INVENTORY_CRON` | wrangler `triggers.crons` | e.g. items nightly, inventory every 15 minutes. |

### 5.4 Settings endpoint

All behind the admin token, in `src/config.js`, and shown on the admin page's first tab, "Connection" (a Business Central
section and a Medusa section):

- `GET /api/middleware/status`: which settings are set or missing, **never a secret's value**.
- `POST /api/middleware/check/medusa`: `GET /admin/stores` with the secret key.
- `POST /api/middleware/check/bc`: fresh Entra token, `GET /companies`, and whether `BC_COMPANY_ID`
  is among them (the companies are listed so the right id can be copied).

## 6. Functional requirements

### 6.1 Item sync (BC → Medusa)

Reads, from the configured company:
`/itemCategories`, `/items?$filter=blocked eq false`, `/itemVariants` (API v2.0), and the two price
list pages over OData.

| Rule | Detail |
|---|---|
| Categories | One Medusa category per BC item category. Handle `bc-cat-<slug(code)>`. |
| Products | One per non-blocked item, **published** (option *Publish synced items*, default on; off = created as draft, existing status left to the admin). Handle `bc-<slug(number)>`. Title = Display Name, subtitle = Display Name 2. Category from Item Category Code. |
| Variants | One per non-blocked BC item variant; an item with none gets one default variant. SKU = `No.` or `No.-VariantCode`. Barcode = GTIN. Price = Unit Price (2 decimals). |
| Handles | `slug(code)` = lower-case, non `[a-z0-9]` → `-`. **When the slug changes the code (Arabic, spaces, symbols) append the first 8 hex of sha256(code)**, or Arabic codes all collapse to one handle (`bc-cat-x` "already exists" was a real failure). |
| Ownership | The middleware updates only products whose handle is `productHandle(metadata.bc_item_number)`. A SKU already used by another product → item skipped and reported, never overwritten. |
| Not in BC → draft | BC is the origin: **every** Medusa product whose **handle** matches no BC item becomes a draft (owner's decision, 2026-10-29), whoever created it. Only the handle counts, not SKUs. Drafts are left alone. An empty BC item list changes nothing. Pages through `/admin/products` ordered by `id` (many products share a `created_at`, and a tie reorders between pages). |
| Hide blocked items | Button beside *Start sync* (`POST items/draft-blocked`): reads every item with Blocked = true from BC and sets its product (by handle) to draft at once. Only hides: drafts, products with no BC item, and everything else are left alone. Answers in one request. |
| Options (Settings) | **Blocked items not imported** (default on; off = imported as drafts). **Zero stock in BC → draft** (default on): the item's `inventory` from API v2.0, the total over all BC locations; an item with no figure is never drafted for stock. With *Publish synced items* on, every synced item that is not drafted by these options is set to published on each run (including one that comes back in stock); off, publishing stays the admin's call. |
| Price lists | Chosen in **Settings** (`price_lists`): `""` = every active sales list, or a JSON array of codes; a list not chosen counts as not offered (an existing one becomes draft). Only Status Active, Price Type Sale. Lists VAT-inclusive for another VAT Bus. Posting Group are skipped. Lines: skip Discount amount type, other units of measure, items/variants not imported. Blank variant code = all variants. Minimum Quantity > 1 → `min_quantity`. Date `0001-01-01` = none. Matched by `metadata.bc_price_list_code`; a list BC no longer offers → draft. |
| Idempotent | Re-running updates, never duplicates. Variant ids are kept (orders reference them). |
| Only changed items | Option (setting `changed_only`, default on). Cutoff = start of the last item sync that succeeded. An existing product is not written when BC's `lastModifiedDateTime` is before the cutoff, Medusa has all its BC variants, and its status is already what the sync sets (`products_unchanged`); it still counts as ours for price lists. New products, new variants, status changes (blocked, zero stock, publish) and items with no modified time are always written. The full BC item list is still read (not-in-BC → draft needs it). Not covered: changes that do not touch the item record (Item References barcodes, variant descriptions); turn the option off for one run to pick those up. |
| Marketing Text | Product description. Not on API v2.0 items (BC stores it in the Entity Text table, 2010): read over OData from a published page (setting `marketing_text_service`, default `MarketingText`). Columns detected from one row: link by `No`/`Item_No`/`Source_No` (item number) or `Source_System_Id`/`SystemId` (item id); text from `Marketing_Text`/`Text`/`Preview_Text`; rows with `Source_Table_Id` other than 27 or a `Scenario` that is not Marketing Text are dropped. Page 2011 (Entity Text Factbox Part) does not work: its table is temporary, so over OData it returns no rows; an empty page is a note. A small AL list page over Entity Text (Item_No + full Marketing_Text from the `Text` BLOB) is the way to get the whole, untruncated text. HTML becomes plain text. Written only where the description is empty or still the sync's own (`bc_description_hash`); a page that cannot be read is a note and changes nothing. A new or changed text counts as a change for "only changed items" (Entity Text edits do not touch the item's modified time). |
| Barcode / HS code | Barcode = Item Reference (page 5737, `Reference_Type` Bar Code, not discontinued, base unit or blank) for the item and variant; an item without variants falls back to its GTIN, and the GTIN is never copied onto several variants. HS code = Item Card (page 30) `Tariff_No`, on the product and every variant. Both pages are read over OData with detected columns; one that is not published is noted and the run goes on. |
| Metadata | Product/variant: `bc_item_id`, `bc_item_number`, unit of measure, GTIN, posting groups, last modified. |

### 6.1a Category sync

The item sync's first stage on its own (sub-tab "الفئات" under Item sync, run kind `categories`):
BC's item categories upserted by handle, nothing else touched.

### 6.1b Image sync — `src/sync/images.js`

Sub-tab "الصور" under Item sync, run kind `images`.

- Products: only those the item sync owns (handle `productHandle(metadata.bc_item_number)` and a
  `bc_item_id`), read page by page by `id`.
- Source: API v2.0 `items({id})/picture`. Width 0 / no content type = no picture. Content from
  `pictureContent@odata.mediaReadLink` (fallback `…/picture/pictureContent`).
- Upload: `POST /admin/uploads` (multipart `files`) through Medusa's file provider, so the image
  lands in the store's own storage (S3/R2 on Medusa Cloud), never a BC link.
- The BC picture is the product's first image; other images stay. Thumbnail set only when empty or
  still the previous BC picture. `metadata.bc_picture_url` and `bc_picture_etag` (`@odata.etag`):
  an unchanged picture costs one call and no upload. Removed in BC → removed from the product.
- A replaced picture's old file stays in storage (no delete endpoint used).
- **No picture, not shown** (owner, 2026-11-17): a product with no picture at all - none from BC, no other image and no
  thumbnail added in Medusa - is set to draft and marked `metadata.bc_hidden_no_picture`. The item sync leaves a marked
  product a draft; when a picture arrives the picture sync lifts the mark and the **next item sync** publishes it (it alone
  knows whether the item is blocked). A draft with no picture (blocked in BC) is not touched. It is
  the picture sync's option `hide_without_picture` (Images tab, a checkbox; **off by default**, "1" = on): turned off, marks are
  lifted and the item sync publishes as before. The run reports `hidden` and `shown`.
  A newly created product is published by the item sync and hidden by the next picture sync, so run pictures after items.
- ≤ 5 calls per product (picture, content, upload, update, visibility).

### 6.1c Picture upload — tab «رفع الصور» (`src/lib/pictures.js`, `/api/middleware/pictures/*`)

The owner, 2026-11-17: customer service puts an item's picture into Business Central from this page; the picture sync
carries it to the store as for any BC picture.

- Search BC items by number or name: **two** queries, `contains(number,…)` and `contains(displayName,…)`, merged (BC answers
  501 «The 'OR' operator is not supported on distinct fields» to one filter naming both fields - seen live, 2026-11-17); quotes
  doubled, 2–40 chars, first 20, each item once.
- The browser resizes the chosen JPEG/PNG (longest side 1600 px, transparency onto white) and sends a JPEG data URL; the
  Worker accepts only `image/jpeg` / `image/png` whose bytes start as that type does, ≤ 3 MB.
- Written with `PATCH items({id})/picture/pictureContent`, `If-Match: *`, `Content-Type: application/octet-stream`, the raw
  bytes. Replacing an existing picture asks for confirmation first.
- «إظهارها في المتجر الآن» runs the picture sync's own step (`syncProductPicture`) for that one product, no-picture rule
  included; otherwise the next picture sync carries it.
- Every write is logged (time, item, size, and the Cloudflare Access user from `cf-access-authenticated-user-email`), last
  200 kept, last 30 shown.
- The service principal needs write permission on items in BC; the first real upload is the check of that.

### 6.2 Inventory sync (BC → Medusa) — `src/sync/inventory.js`

- Source: published **Item Ledger Entries** (page 38). Stock per location = sum of `Remaining_Quantity`
  of open entries (or `Quantity` over all entries if the page lacks Remaining Quantity).
- **Read the page's columns first** (`$top=1`), then `$select`/`$filter` only those. Hoven's page has
  **no `Variant_Code`** and BC answers 400 to a query naming it. Without it, stock goes to the item's
  own SKU and the run reports that variants get 0.
- Target: **every Medusa variant whose SKU BC has** (item number, or number-variant code), in **every
  mapped** stock location. None in BC → 0; negative → 0 and reported.
- A variant without an inventory item gets one (an unlinked item with the same SKU is reused),
  linked via `/admin/products/:id/variants/inventory-items/batch`, then `manage_inventory` on.
- Levels via `/admin/inventory-items/location-levels/batch` (create + update), only where changed.
- Unmapped locations and variants BC does not have are never touched. A mapped location with no
  sales channel is reported.
- **Complete or fail:** every BC list is read to the end of `@odata.nextLink`.

### 6.2a Customer sync (BC → Medusa) — `src/sync/customers.js`

- Source: API v2.0 `/customers`, **all** of them (blocked included; `blocked` goes to metadata).
- Person → `first_name` (first word) + `last_name` (the rest); Company → `company_name`. Phone, email
  (lower-cased; one Medusa rejects is left out and reported). One address named **"Business Central"**
  (address lines, city, state → province, postal code, country → lower-case code), default for
  shipping and billing; none when BC has neither address line nor city.
- **Ownership:** `metadata.bc_customer_number`. Medusa's customers are read page by page (by `id`);
  a second run updates only what changed and creates nothing. A customer not from BC is never touched.
- **Emails:** Medusa keeps guest emails unique (index on `email, has_account`). An email held by a
  customer the sync does not own, or by an earlier BC customer in the same list, is left out of that
  customer and reported; the customer is still imported.
- Metadata: `bc_customer_id`, `bc_customer_number`, `bc_type`, `bc_blocked`, `bc_last_modified`; keys
  BC no longer gives are written as `""` so a rerun changes nothing.
- Stages: read → index (Medusa customers) → match (no calls) → write (≤ 2 calls per customer).

### 6.3 Mappings

| Mapping | Medusa side | BC side | Stored |
|---|---|---|---|
| Locations | `GET /admin/stock-locations` | `/companies({id})/locations` | `location_map` |
| Payment methods | `GET /admin/payments/payment-providers` | `/companies({id})/paymentMethods` (page 427) | `payment_map` |

Saving checks both sides against the live lists. Changing `BC_COMPANY_ID` or the BC environment
clears both mappings (they name another company's codes).

- **Shipping:** each Medusa shipping option → one BC Shipping Agent (`shipping_map`). Shipping
  Agents (page 428) are not in API v2.0: read over OData from the published page (setting
  `shipping_agent_service`, default `ShippingAgents`; columns `Code`, `Name`). Not yet written on
  sales orders: API v2.0 sales orders have no shipping agent field.

### 6.4 Order posting (Medusa → BC sales order) — `src/sync/orders.js`, `src/lib/orders.js`

By hand only: the Orders tab lists Medusa orders (20 a page, newest first, filter by state) with a
**Sync** button per order. Nothing is posted automatically.

- Header: `customerNumber` = the customer's `metadata.bc_customer_number` (customer sync), else the
  default set on the tab; `externalDocumentNumber` = `MED-<display_id>`; `orderDate`; ship-to name,
  address, phone, email; `currencyCode` only when the order's currency is not BC's local one (SAR).
- Lines: `lineType Item`, `lineObjectNumber` = variant `metadata.bc_item_number`, `itemVariantId` =
  `bc_variant_id`, quantity, unit price and discount **including VAT when the BC order's
  `pricesIncludeTax` is true** (it comes from the BC customer, so lines are priced after the header
  exists), else excluding it (Medusa's tax lines give the rate). Shipping charged → one line on the
  G/L account or item set on the tab. `locationId`: the fulfilment location if mapped, else the
  default location set on the tab.
- Before BC is touched: every line is checked (an item not from BC, or shipping with nowhere to post,
  stops the order with the reason). BC is searched for `MED-<n>` among sales orders and posted
  invoices: found → linked, never duplicated.
- A refused line → the half-made sales order is deleted (`DELETE` with `If-Match: *`) and the order
  marked failed with BC's message; "إعادة" retries.
- State: table `order_sync` (order id, status, BC id and number, BC and Medusa totals, time, error). A
  claim stops two clicks posting at once. The page flags a BC total that differs from Medusa's.
- Not sent: payment (API v2.0 sales orders take no payment method; the payment mapping is kept for
  posting payments later).
- **BC → Medusa after posting:** BC's sales order (while it exists), posted shipments and invoices
  for `MED-<n>` are summarized (`Draft`/`Open`/`Released`, partly/fully shipped, `Invoiced`; done
  when invoiced and every invoice is Paid) and written on the Medusa order's metadata
  (`bc_sales_order`, `bc_status`, `bc_shipments`, `bc_invoices`, `bc_posted_at`, `bc_updated_at`),
  only when it changed. Triggers: right after posting (a failure there never undoes the posting),
  the "تحديث من BC" button, and a cron every 15 minutes (6 orders per run, least recently checked
  first, done orders skipped). Medusa's own order, payment and fulfilment status are never changed.

### 6.5 Runs and the admin page

- Tabs: **Settings** (status of §5, "Check connection", company, posting groups, page names),
  **Locations**, **Payment methods**, **Item sync**, **Inventory sync**, **Customers**.
- Each sync: "Preview" (counts + 2 raw rows per source, nothing written), "Run", and the last 10 runs
  with summary counts and issues (capped at 2000 per run). Duplicate barcodes get their own list
  (BC item, barcode, the Medusa product holding it, linked to the admin), and every note downloads
  as CSV (UTF-8 with BOM, for Excel).
- Each kind numbers its runs (`number`, 1 = the first ever; `total` in `GET …/runs`); the page shows
  number, start, end and duration of each run, and when the last one finished.
- Item sync options (blocked items, zero stock) are on the Item sync tab; the price list choice is in
  Settings (`GET /api/middleware/price-lists` lists BC's lists with the rule that would skip each).
- One run at a time across all kinds. A run older than 2 h is treated as dead.

### 6.6 MCP server — `src/mcp.js`

`POST /mcp`: MCP over Streamable HTTP, stateless, JSON responses (protocol 2025-06-18, also 2025-03-26 and
2024-11-05). Off without the `MCP_TOKEN` secret (503); a wrong or missing bearer is 401; GET is 405. Thirteen tools, each
a thin call to an existing `/api/middleware` route (so no logic of its own): status, connection checks (BC, Medusa,
Marketing Text), sync history and start, drafting the products of items Blocked in BC, mappings, price lists, orders, posting one named order to BC and refreshing a posted order's BC state, BC
item search, and syncing one item's picture now. Read tools carry `readOnlyHint`. Never exposed: posting orders in bulk, writing pictures into BC,
settings or mapping changes.

## 7. Integration details

### 7.1 Medusa Admin API

Auth header: `Authorization: Basic <MEDUSA_ADMIN_API_KEY>`. Endpoints used:
`/admin/product-categories`, `/admin/products` (+ `/variants`, `/options`), `/admin/price-lists`
(+ `/prices/batch`), `/admin/inventory-items` (+ `/location-levels/batch`), `/admin/stock-locations`,
`/admin/payments/payment-providers`, `/admin/stores`, `/admin/sales-channels`,
`/admin/shipping-profiles`, phase 2 `/admin/orders`.

Medusa 2.19 facts that cost time:

- Product options are shared between products. To add a value to an existing product, link it via the
  product's options; never send `options`/`variants` in a product update (it rebuilds options and
  orphans variant values).
- Prices are stored in the major unit (`98` = 98 SAR). Never ×/÷ 100. The store sells in SAR only.
- Workflow errors come back as JSON `{ type, message }`; show `message`.
- **With LS Central switched on, Medusa refuses price writes over the admin API** ("Prices are managed in
  LS Central…", the `@hoven/ls-central` guard on product, variant and price-list routes). Only creating a
  product may carry prices. The item sync then writes everything else without prices, notes it once,
  and skips price lists for that run. Measured on a local Medusa with the plugin, both switched on and off.

### 7.2 Business Central API v2.0

- Token: `POST {authority}/{tenant}/oauth2/v2.0/token`, client credentials, scope
  `https://api.businesscentral.dynamics.com/.default`. Cache per (tenant, client, hash(secret)) until
  60 s before expiry; the "check connection" always asks for a fresh one.
- `GET {env}/api/v2.0/companies`, `/companies({id})/locations | itemCategories | items | itemVariants |
  paymentMethods | customers`, `items({id})/picture`; writes `salesOrders` and
  `salesOrders({id})/salesOrderLines` (and reads `salesInvoices`) for order posting. Paging via `@odata.nextLink` (absolute URL).
- 30 s timeout per call; errors classified: `auth_failed`, `timeout`, `network`, `http_error` with BC's
  own message.

### 7.3 Business Central OData (published pages)

`{env}/ODataV4/Company('{company NAME}')/{ServiceName}` — by **name**, not id or display name
(`Hoven Ltd` vs `HOVEN LTD` was a real 404). Escape `'` as `''`. Field names are the page's control
captions with `_` (`Item_No`, `Location_Code`, `Remaining_Quantity`); price list lines use
`Asset_*` on older and `Product_*` on newer versions, so read both. Pages differ per tenant: detect
columns, never assume them.

## 8. Data (Durable Object SQLite, `src/store.js`)

```sql
CREATE TABLE setting      (key TEXT PRIMARY KEY, value TEXT);   -- company, posting groups, page names
CREATE TABLE location_map (stock_location_id TEXT PRIMARY KEY, bc_company_id TEXT NOT NULL,
                           bc_location_code TEXT NOT NULL, bc_location_name TEXT);
CREATE TABLE payment_map  (payment_provider_id TEXT PRIMARY KEY, bc_company_id TEXT NOT NULL,
                           bc_payment_method_code TEXT NOT NULL, bc_payment_method_name TEXT);
CREATE TABLE run          (id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL,
                           started_at TEXT NOT NULL, finished_at TEXT, state TEXT NOT NULL,
                           summary TEXT NOT NULL, issues TEXT NOT NULL, error TEXT);
CREATE TABLE work         (run_id TEXT, kind TEXT, seq INTEGER, key TEXT, payload TEXT, result TEXT,
                           PRIMARY KEY (run_id, kind, seq));  -- one row per category/product/price list
```

No id map table is needed in phase 1: BC identity is carried in Medusa handles, SKUs and metadata.

## 9. Security

- Secrets only in Wrangler secrets / `.dev.vars`; never in `wrangler.jsonc`, logs, run summaries or
  API responses (status says *set* / *missing*).
- Medusa secret key belongs to a dedicated admin user; revoke = cut the integration off.
- BC app gets read permissions in phase 1; write only when phase 2 starts.
- The admin page and `/api/middleware/*` behind Cloudflare Access; `MIDDLEWARE_ADMIN_TOKEN` as an optional
  second lock. Before any write endpoint (syncs) ships, one of the two must be in place.

## 10. Acceptance criteria

1. `GET /api/middleware/status?check=1` reports both sides connected with real tokens, and never
   prints a token.
2. Item sync on a fake BC with Arabic and symbol codes creates distinct handles; a second run creates
   nothing new; a product not in BC (any source) becomes draft.
3. Inventory sync against a page without `Variant_Code`, split over two pages, sets the right
   quantities in every mapped location; a third run changes nothing.
4. A product with a clashing SKU is never modified.
5. Mappings survive a reload and are cleared by a company change.
6. Customer sync over a two-page BC list creates each customer once, leaves out a shared email
   with a note, and a second run changes nothing.
7. Killing the Worker mid-run leaves a run that the next start marks failed, not a stuck lock.

## 11. Test plan

- Unit: pure mapping (handles, prices, price lists, ledger sums, column detection).
- A local `http.createServer` fake for Entra + BC (API v2.0 and OData), as the plugin's tests do.
  Do not stub `fetch`.
- A local Medusa 2.19 with Postgres, reached over its real Admin API with a real secret key.
- `wrangler dev` for the Worker; one run of each sync end to end before any deploy.

## 12. Rollout

1. Deploy the Worker with settings and status only (this PR).
2. Item sync against a non-production Medusa environment.
3. Inventory sync; then switch off the plugin's syncs on that environment.
4. Production; remove the plugin from Medusa once the middleware has run clean for a week
   (use the plugin's off switch first, never drop it from `medusa-config.ts` blindly: its link
   tables would be offered for deletion).
5. Phase 2 (orders).

## 13. Open questions

- Sync cadence for inventory (15 min?) and items (nightly?).
- Sales order vs. sales invoice in BC for web orders; customer per order or one web customer?
- Which Medusa environment is the first target (Medusa Cloud `alpha` or a new one)?
- Variants: will BC's page 38 get a Variant Code column, or are Hoven items variant-free?
