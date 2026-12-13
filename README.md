# Medusa BC

The middleware between the Hoven Medusa store and Microsoft Dynamics 365 Business Central, on
Cloudflare Workers. It syncs Business Central into Medusa from outside Medusa.

Live: https://medusa-bc.dev-zizo.workers.dev

The admin page (`public/index.html`, Arabic, RTL) has five tabs, the same tools the in-Medusa plugin had:

1. **الإعدادات (Settings)** — connection checks for Business Central and Medusa, the BC company
   (chosen from BC's own list; changing it clears both mappings), the posting groups (Store VAT Bus.
   Post. Gr., Gen. Business Posting Group), the price list web service names, and **which BC sales
   price lists go to Medusa** (all active ones, or the ones ticked; the page shows each list and why
   one cannot be imported).
2. **ربط المستودعات (Locations)** — each Medusa stock location → one BC location.
3. **طرق الدفع (Payment methods)** — each Medusa payment provider → one BC payment method.
   **طرق الشحن (Shipping)** — each Medusa shipping option → one BC **Shipping Agent** (page 428, read
   over OData: publish it in Web Services; the name is in Settings, default `ShippingAgents`).
4. **مزامنة الأصناف (Item sync)**, with two sub-tabs. **الفئات (Categories)** pulls BC's item categories
   into Medusa alone (create, rename, never duplicate). **المنتجات (Products)** is the full sync: categories, non-blocked items with variants and unit price, and
   active sales price lists, BC → Medusa. Synced items are published (option, default on; blocked or zero-stock items stay drafts); a clashing SKU is skipped. **Every
   Medusa product whose handle matches no BC item becomes a draft**, whoever created it (BC is the
   origin). Its options sit on the Products sub-tab: blocked items not imported; zero stock in BC → draft; publish synced items; **only items changed in BC** (default on: an item BC
   last modified before the start of the last successful item sync, with no new variant and no status to change, is not
   written; the first run, or the option off, writes every item).
   **Barcodes** come from Item References (page 5737, type Bar Code, per variant, base unit only;
   items without variants fall back to the GTIN) and **HS codes** from the Item Card's Tariff No.
   (page 30): neither is in API v2.0, so both pages must be published (names in Settings).
   **Marketing Text** (the product description) is not on API v2.0's items either: BC keeps it in the Entity Text
   table. It is read from a page published as a web service (Settings, default `MarketingText`), linked by item
   number or by the item's id (`Source_System_Id`); a description the team changed in Medusa is never overwritten.
   Settings → **فحص Marketing Text** reads that page as the sync would, writes nothing, and says whether it works:
   rows, items with a text, the link and text columns, and whether the text is BC's 1024-character preview (cut short)
   or the whole text. A third
   sub-tab, **الصور (Images)**, moves each BC item's picture to the product the sync created, through
   Medusa's file storage (S3/R2 on Medusa Cloud): first image, and thumbnail unless the admin chose
   another; images added in Medusa stay; an unchanged picture is not uploaded again; one removed in
   BC is removed from the product.
5. **مزامنة المخزون (Inventory sync)** — for every Medusa variant whose SKU BC has, and every
   **mapped** stock location, the stocked quantity becomes the BC location's stock (Item Ledger
   Entries, page 38). None in BC → 0. Unmapped locations and products not in BC are not touched.
6. **نقل العملاء (Customers)** — every BC customer (blocked ones too) → a Medusa customer with one
   address named "Business Central", owned by `metadata.bc_customer_number` (a second run updates,
   never duplicates; customers not from BC are never touched). An email another customer already
   holds, or an invalid one, is left out and listed in the notes.

7. **ترحيل الطلبات (Orders)** — a table of Medusa orders, newest first, each with a **Sync** button that
   posts that one order to BC as a **Sales Order**, by hand only (never automatic). External document
   number `MED-<order number>`; BC is searched for it first (open sales order or posted invoice), so
   nothing is posted twice. Customer: the BC customer the customer sync linked, else the default set
   on the tab. Lines: the BC item and variant the item sync recorded; shipping on a G/L account or
   item set on the tab. If BC refuses a line, the half-made sales order is deleted and the reason
   shown; the BC total is compared with Medusa's. Once posted, the BC sales order number and what BC
   does with it (released, shipped, invoiced, paid) are written on the Medusa order's metadata
   (`bc_sales_order`, `bc_status`, `bc_shipments`, `bc_invoices`, …, shown in the order page's
   Metadata section): right after posting, by the "تحديث من BC" button, and every 15 minutes by a
   cron trigger until the order is invoiced and paid.

Every sync tab counts its runs (#1, #2…) and shows each run's start, end and duration, and when the
last one finished.

Duplicate barcodes found by the item sync are listed apart ("باركود مكرر") with the Medusa product
that holds the barcode, and every note downloads as CSV, for fixing by hand.

Code:

- `src/index.js` — serves the page, routes `/api/middleware/*`, exports the Durable Object.
- `src/api.js` — the API behind the page.
- `src/store.js` — Durable Object `MiddlewareStore` (SQLite): settings, mappings, sync runs.
- `src/sync/items.js`, `src/sync/inventory.js`, `src/sync/customers.js`, `src/sync/images.js` — the syncs, `src/sync/orders.js` posting one order, as steps under a subrequest budget
  driven by alarms.
- `src/lib/bc.js`, `src/lib/medusa.js`, `src/lib/map.js` — BC client, Medusa Admin client, the pure
  mapping rules; `src/lib/inventory.js` the stock arithmetic, `src/lib/customers.js` the customer mapping (both ported from the plugin, tested
  in `test/`: `npm test`).
- `docs/PRD.md` — the full spec. `.claude/skills/medusa-bc-middleware/SKILL.md` — how to work on it.

Never put the Medusa secret `sk_` key, the BC client secret or the middleware token in this repo.

### Settings

All settings live in the Cloudflare dashboard: **Workers & Pages → medusa-bc → Settings → Variables
and Secrets**. `wrangler.jsonc` sets `keep_vars`, so deploys never overwrite them.

| Name | Type | Value |
|---|---|---|
| `BC_ENVIRONMENT_URL` | Text | `https://api.businesscentral.dynamics.com/v2.0/<tenant>/Production` |
| `BC_TENANT_ID` | Text | Entra tenant id |
| `BC_CLIENT_ID` | Text | Entra app (client) id |
| `BC_CLIENT_SECRET` | Secret | Entra app client secret |
| `MEDUSA_BACKEND_URL` | Text | Set in `wrangler.jsonc`: `https://hoven-sa.medusajs.app` |
| `MEDUSA_ADMIN_API_KEY` | Secret | Medusa Admin → Settings → Secret API Keys (`sk_...`) |
| `MIDDLEWARE_ADMIN_TOKEN` | Secret, optional | Only if the page should ask for a token |
| `SYNC_STEP_BUDGET` | Text, optional | Calls per sync step (default 40; up to ~900 on a paid plan) |

The company is chosen in the Settings tab, not here.

Secrets can also be set with `npx wrangler secret put <NAME>`. Never commit any of them.

Locally, copy `.dev.vars.example` to `.dev.vars` (git-ignored).

### MCP server

`POST /mcp` is an MCP server (Streamable HTTP, stateless, JSON responses; `src/mcp.js`) so an AI client can read
the middleware and start its syncs. It is **off until the `MCP_TOKEN` secret is set**
(`npx wrangler secret put MCP_TOKEN`), and every request then needs `Authorization: Bearer <MCP_TOKEN>`. If the
Worker sits behind Cloudflare Access, give `/mcp` its own Bypass policy: the token is its lock.

| Tool | Does |
|---|---|
| `get_status` | Settings set/missing (never values), company, saved options. |
| `check_connection` | `bc`, `medusa` or `marketing_text`, live; writes nothing. |
| `list_runs` | Last 10 runs of a sync, with counts and the first 30 notes. |
| `start_sync` | Starts `items`, `categories`, `images`, `inventory` or `customers` (writes to Medusa). |
| `draft_blocked_items` | Every item Blocked in BC: its product to draft now (the page button «إخفاء الأصناف المحظورة»). |
| `get_mappings` | `locations`, `payments` or `shipping`, both sides' live lists. |
| `list_price_lists` | BC sales price lists and why one cannot be imported. |
| `list_orders` | Medusa orders with their BC state, 20 a page. |
| `post_order_to_bc` | Posts **one** named order to BC (the orders page's «Sync»), only when asked. |
| `refresh_order_status` | Reads BC's state of a posted order onto its Medusa metadata. |
| `search_bc_items`, `get_bc_item` | BC items, their picture and their Medusa product. |
| `transfer_item_picture` | One item's picture onto its Medusa product now (the page's «إظهارها في المتجر الآن»). |

Not exposed on purpose: posting orders in bulk, writing pictures into BC,
changing settings or mappings. Each tool calls the same `/api/middleware` route as the page.

Claude Code: `claude mcp add --transport http medusa-bc https://medusa-bc.dev-zizo.workers.dev/mcp --header "Authorization: Bearer <MCP_TOKEN>"`.

## Deploy

```bash
npx wrangler deploy
```

The Durable Object is created by its first `wrangler deploy` (a migration); `wrangler versions upload`
cannot create it, so a preview version alone is not enough the first time.

### API

Open the admin page, or call the API. **Protect the page with Cloudflare Access** (Worker → Settings →
Domains & Routes): the API has no login of its own unless the optional `MIDDLEWARE_ADMIN_TOKEN`
secret is set, in which case every call needs `Authorization: Bearer <token>` and the page asks for it.

| Route | Does |
|---|---|
| `GET /api/middleware/status` | Env settings (set / missing, never a secret's value) and the saved settings. |
| `POST /api/middleware/check/medusa` | Calls `GET /admin/stores` with the Medusa secret key. |
| `POST /api/middleware/check/bc` | Fresh Entra token, BC companies, whether the chosen one is there. |
| `POST /api/middleware/company` | `{ company_id }` from BC's list; clears both mappings when it changes. |
| `POST /api/middleware/settings` | Posting groups, page names, chosen price lists (`price_lists`: `""` = all, or a JSON array of codes), item sync options. |
| `GET /api/middleware/orders?offset=` | 20 Medusa orders, newest first, each with what was posted to BC. |
| `POST /api/middleware/orders/:id/sync` | Posts that order to BC as a sales order (by hand). |
| `POST /api/middleware/orders/:id/refresh` | Reads BC's state of a posted order and writes it on the Medusa order. |
| `GET /api/middleware/price-lists` | BC's sales price lists, each with whether the sync can import it and why not. |
| `GET/POST /api/middleware/mappings/{locations,payments,shipping}` | Both lists live, and the saved mapping; POST `{ mappings: [{ id, code }] }`. |
| `GET /api/middleware/{items,categories,images,inventory,customers}/runs`, `POST …/run` | `{ total, runs }`: the last 10 runs, each with its `number`; start a run (one at a time). |

## Deploy

**From the Cloudflare dashboard (recommended):** Workers & Pages → Create → Import a repository → pick `devzizo/Medusa-BC`. Leave the build command empty; the deploy command is `npx wrangler deploy`.

The Worker is connected to this repository: every push to `claude/gifted-darwin-463ch4` (the production
branch) builds and deploys it. Pull requests from other branches run `npx wrangler preview`, which fails
without a `previews` block in `wrangler.jsonc`; that red check does not block anything. Keep
`MEDUSA_ADMIN_API_KEY` and `BC_CLIENT_SECRET` as encrypted **Secrets** on the Worker, never plain-text
variables: a failed preview build prints plain-text variables in its log.

**From the command line:**

```bash
npx wrangler deploy
```

## Local preview

```bash
npx wrangler dev
```
