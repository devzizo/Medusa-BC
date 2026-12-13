import { bcCredentials, listBcItemCategories, listBcItems, listBcItemVariants, listBcODataRows } from "../lib/bc.js";
import { makeBudget, medusaClient } from "../lib/medusa.js";
import { barcodeIndex, hsCodeIndex, mapCategories, mapItems, mapPriceLists, marketingTextColumns, marketingTextIndex, marketingTextReport } from "../lib/map.js";
import { CATEGORY_PLACEMENT, placementParents, placementPatch } from "../lib/category-placement.js";
import { textHash } from "../lib/text.js";

// The item sync, BC → Medusa: categories, items that are not blocked (with
// their variants and unit price), and active sales price lists, the same
// rules as the in-Medusa plugin. A Worker invocation may only make so many
// subrequests (50 on the free plan), so the sync runs as a chain of steps:
// each step does what fits in BUDGET calls, saves where it stopped in the
// Durable Object, and the next alarm carries on.
//
// It updates only what it created: a product whose handle is the one it
// gives that item number; a SKU already used by another product skips the
// item. Every Medusa product not in BC, whoever created it, becomes a draft.

const BUDGET = 40;
const PRODUCT_FIELDS =
  "id,handle,status,description,metadata,variants.id,variants.sku,options.id,options.title,options.values.id,options.values.value";

export const DEFAULT_PRICE_LIST_SERVICE = "SalesPriceLists";
export const DEFAULT_PRICE_LIST_LINE_SERVICE = "PriceListLines";

/** One step of the item sync. Returns true when the run is finished. */
export const runItemSyncStep = (ctx, env) =>
  runSteps(ctx, env, { read, categories, products, toDraft, costs, priceListsRead, variantIds, priceLists });

/**
 * One step of the category sync: BC's item categories into Medusa and
 * nothing else, the same upsert by handle the item sync starts with.
 */
export const runCategorySyncStep = (ctx, env) => runSteps(ctx, env, { read: readCategories, categories });

async function runSteps(ctx, env, stages) {
  // SYNC_STEP_BUDGET can raise it on a paid plan (1000 subrequests per invocation).
  const budget = makeBudget(Number(env.SYNC_STEP_BUDGET) || BUDGET);
  const medusa = medusaClient(env, budget);
  const bc = bcCredentials(env);
  const { state } = ctx;
  // Stages run back to back within one step while the budget lasts.
  while (state.stage !== "done" && budget.left() > 5) {
    const before = `${state.stage}:${state.cursor}`;
    await stages[state.stage]({ ctx, env, budget, medusa, bc });
    // A stage that stopped without moving is waiting for a fresh budget.
    if (`${state.stage}:${state.cursor}` === before) break;
  }
  return state.stage === "done";
}

const next = (state, stage) => {
  state.stage = stage;
  state.cursor = 0;
};

// ---- read: BC catalog and Medusa store context ----

async function read({ ctx, medusa, bc, budget }) {
  const { state, summary, settings } = ctx;
  if (!settings.company_id) throw new Error("Choose a Business Central company in Settings first.");
  const options = { budget };
  // Options from Settings; unset means on.
  const importBlocked = settings.skip_blocked === "0";
  const draftZeroInventory = settings.draft_zero_inventory !== "0";
  const publish = settings.publish_synced !== "0";
  // "Only items changed in BC" (default on): since the start of the last item sync that succeeded.
  const changedSince = settings.changed_only !== "0" ? ctx.lastSucceeded("items") : null;
  const [bcCategories, bcItems, bcVariants] = await Promise.all([
    listBcItemCategories(bc, settings.company_id, options),
    listBcItems(bc, settings.company_id, options, { includeBlocked: importBlocked }),
    listBcItemVariants(bc, settings.company_id, options),
  ]);
  summary.bc_categories = bcCategories.length;
  summary.bc_items = bcItems.length;
  summary.bc_variants = bcVariants.length;

  const { stores } = await medusa.get("/admin/stores", { fields: "supported_currencies.currency_code,supported_currencies.is_default" });
  const currencies = stores?.[0]?.supported_currencies ?? [];
  const currency = (currencies.find((c) => c.is_default) ?? currencies[0])?.currency_code;
  if (!currency) throw new Error("The Medusa store has no currency.");
  const { sales_channels } = await medusa.get("/admin/sales-channels", { limit: 1, fields: "id" });
  const { shipping_profiles } = await medusa.get("/admin/shipping-profiles", { type: "default", limit: 1, fields: "id" });

  const extras = await readBarcodesAndHsCodes(ctx, bc, bcItems, options);
  const marketing = await readMarketingTexts(ctx, bc, bcItems, options);
  // The page's text becomes the item's Marketing Text (map.js turns it into the description, items.js writes it only where safe).
  if (marketing) for (const item of bcItems) item.marketingText = marketing.get(item.number);
  const mapped = mapItems(bcItems, bcVariants, currency.toLowerCase(), { draftZeroInventory, ...extras });
  mapped.issues.forEach(ctx.note);
  ctx.putWork("category", mapCategories(bcCategories).map((category) => ({ key: category.handle, payload: category })));
  ctx.putWork("product", mapped.products.map((product) => ({ key: product.handle, payload: product })));
  state.context = {
    currency: currency.toLowerCase(),
    sales_channel_id: sales_channels?.[0]?.id ?? null,
    shipping_profile_id: shipping_profiles?.[0]?.id ?? null,
    publish,
    changed_since: changedSince,
  };
  Object.assign(summary, {
    categories_created: 0,
    categories_updated: 0,
    products_created: 0,
    products_updated: 0,
    products_skipped: 0,
    products_unchanged: 0,
    products_published: 0,
    descriptions_written: 0,
    descriptions_kept: 0,
    products_drafted_blocked: 0,
    products_drafted_zero_inventory: 0,
  });
  next(state, "categories");
}

export const DEFAULT_ITEM_REFERENCE_SERVICE = "ItemReferences";
export const DEFAULT_ITEM_CARD_SERVICE = "ItemCard";
export const DEFAULT_MARKETING_TEXT_SERVICE = "MarketingText";

/**
 * Reads a Marketing Text page as the item sync does, and reports what it found (Settings → "فحص Marketing Text").
 * Writes nothing. Throws with the reason when the page cannot be used.
 */
export async function checkMarketingTextService(bc, settings, listItems) {
  const service = settings.marketing_text_service || DEFAULT_MARKETING_TEXT_SERVICE;
  const [sample] = await listBcODataRows(bc, settings.company_name, service, "$top=1").catch((error) => {
    throw new Error(`${error.message} (web service "${service}")`);
  });
  if (!sample) throw new Error(`web service "${service}" returned no rows (page 2011 Entity Text Factbox Part always does: its table is temporary; publish a list page over the Entity Text table instead)`);
  const columns = marketingTextColumns(sample);
  const found = Object.keys(sample).filter((key) => !key.startsWith("@"));
  if (!columns) throw new Error(`web service "${service}" has no item link (No, Item_No or Source_System_Id) and text (Marketing_Text, Text or Preview_Text); its columns: ${found.join(", ")}`);
  const rows = await listBcODataRows(bc, settings.company_name, service, `$select=${columns.select.join(",")}`);
  // Linking by item id needs the items' ids; by number it does not.
  const items = columns.byId ? await listItems() : [];
  return { service, columns: found, ...marketingTextReport(marketingTextIndex(rows, columns, items), columns, rows.length) };
}

/**
 * Marketing Text is not on API v2.0's items: BC keeps it apart (the Entity Text table), so it is read from a page
 * published as a web service, its columns detected. Null when the page cannot be read (noted, and descriptions stay
 * as they are), so a missing page never clears anything.
 */
async function readMarketingTexts(ctx, bc, items, options) {
  const { settings, summary } = ctx;
  const service = settings.marketing_text_service || DEFAULT_MARKETING_TEXT_SERVICE;
  try {
    const [sample] = await listBcODataRows(bc, settings.company_name, service, "$top=1", options);
    // A page that answers with no rows at all is the wrong page, e.g. 2011 "Entity Text Factbox Part", whose table is
    // temporary and filled only inside the item card: say so rather than read it as "no item has a text".
    if (!sample) throw new Error(`web service "${service}" returned no rows (page 2011 Entity Text Factbox Part always does: its table is temporary; publish a list page over the Entity Text table instead)`);
    const columns = marketingTextColumns(sample);
    if (!columns) {
      throw new Error(`web service "${service}" has no item link (No, Item_No or Source_System_Id) and text (Marketing_Text, Text or Preview_Text); its columns: ${Object.keys(sample).filter((key) => !key.startsWith("@")).join(", ")}`);
    }
    const rows = await listBcODataRows(bc, settings.company_name, service, `$select=${columns.select.join(",")}`, options);
    const index = marketingTextIndex(rows, columns, items);
    summary.bc_marketing_texts = index.size;
    return index;
  } catch (error) {
    ctx.note({ kind: "marketing_text_source", ref: "Marketing Text", message: `Marketing Text not read: ${error.message}. Publish the page that holds it as a web service and set its name in Settings. Descriptions stay as they are.` });
    return null;
  }
}

/**
 * Only the columns a published page really has: naming one it lacks is a 400
 * (rule 4). Null when a column it cannot do without is missing.
 */
async function readColumns(ctx, bc, service, needed, optional, options) {
  const { settings } = ctx;
  const [sample] = await listBcODataRows(bc, settings.company_name, service, "$top=1", options).catch((error) => {
    throw new Error(`${error.message} (web service "${service}")`);
  });
  if (!sample) return [];
  const missing = needed.filter((column) => !(column in sample));
  if (missing.length) throw new Error(`web service "${service}" has no ${missing.join(", ")} column`);
  const select = [...needed, ...optional.filter((column) => column in sample)].join(",");
  return listBcODataRows(bc, settings.company_name, service, `$select=${select}`, options);
}

/**
 * Barcodes (Item References, page 5737) and HS codes (Item Card, page 30):
 * neither is in API v2.0. A page that is not published is noted and the sync
 * goes on: barcodes then come from the item's GTIN, and HS codes stay as they are.
 */
async function readBarcodesAndHsCodes(ctx, bc, items, options) {
  const { settings, summary } = ctx;
  const extras = {};
  const baseUnits = new Map(items.map((item) => [item.number, item.baseUnitOfMeasureCode ?? ""]));
  try {
    const rows = await readColumns(ctx, bc, settings.item_reference_service || DEFAULT_ITEM_REFERENCE_SERVICE,
      ["Item_No", "Reference_Type", "Reference_No"], ["Variant_Code", "Unit_of_Measure", "Discontinue_Bar_Code"], options);
    extras.barcodes = barcodeIndex(rows, baseUnits);
    summary.bc_barcodes = extras.barcodes.size;
  } catch (error) {
    ctx.note({ kind: "barcode_source", ref: "Item References", message: `Barcodes not read: ${error.message}. Is page 5737 Item Reference Entries published under that name? Items without variants use their GTIN.` });
  }
  try {
    const rows = await readColumns(ctx, bc, settings.item_card_service || DEFAULT_ITEM_CARD_SERVICE, ["No", "Tariff_No"], [], options);
    extras.hsCodes = hsCodeIndex(rows);
    summary.bc_hs_codes = extras.hsCodes.size;
  } catch (error) {
    ctx.note({ kind: "hs_code_source", ref: "Item Card", message: `HS codes not read: ${error.message}. Is page 30 Item Card published under that name? HS codes stay as they are.` });
  }
  return extras;
}

// The category sync's read: BC's categories only.
async function readCategories({ ctx, bc, budget }) {
  const { state, summary, settings } = ctx;
  if (!settings.company_id) throw new Error("Choose a Business Central company in Settings first.");
  const bcCategories = await listBcItemCategories(bc, settings.company_id, { budget });
  summary.bc_categories = bcCategories.length;
  Object.assign(summary, { categories_created: 0, categories_updated: 0 });
  ctx.putWork("category", mapCategories(bcCategories).map((category) => ({ key: category.handle, payload: category })));
  state.afterCategories = "done";
  next(state, "categories");
}

// ---- categories: upsert by handle ----

const noteMissingParent = (ctx, handle, parentHandle) =>
  ctx.note({ kind: "category", ref: handle, message: `Parent category "${parentHandle}" does not exist in Medusa; left where it is.` });

async function categories({ ctx, medusa, budget }) {
  const { state, summary } = ctx;
  const rows = ctx.work("category", state.cursor, 25);
  if (!rows.length) return next(state, state.afterCategories ?? "products");
  // The placements' parents are read in the same call as the categories, so nesting costs no extra request.
  const wanted = [...rows.map((row) => row.key), ...placementParents(rows.map((row) => row.key))];
  const { product_categories: existing } = await medusa.get("/admin/product-categories", {
    handle: wanted,
    fields: "id,handle,name,parent_category_id,is_active",
    limit: wanted.length,
  });
  const byHandle = new Map(existing.map((category) => [category.handle, category]));
  for (const row of rows) {
    if (budget.left() < 3) return;
    const current = byHandle.get(row.key);
    const category = row.payload;
    const placement = CATEGORY_PLACEMENT[row.key];
    const parent = placement?.parent ? byHandle.get(placement.parent) : undefined;
    if (!current) {
      const { product_category } = await medusa.post("/admin/product-categories", {
        ...category,
        is_active: placement?.active !== false,
        is_internal: false,
        ...(parent ? { parent_category_id: parent.id } : {}),
      });
      ctx.setResult("category", row.seq, { id: product_category.id });
      summary.categories_created++;
      if (placement?.parent && !parent) noteMissingParent(ctx, row.key, placement.parent);
    } else {
      if (current.name !== category.name) {
        await medusa.post(`/admin/product-categories/${current.id}`, { name: category.name, metadata: category.metadata });
        summary.categories_updated++;
      }
      // Where the team put it in the tree; only categories with a placement are touched.
      const { patch, missingParent } = placementPatch(row.key, current, parent);
      if (patch) {
        await medusa.post(`/admin/product-categories/${current.id}`, patch);
        summary.categories_placed = (summary.categories_placed ?? 0) + 1;
      }
      if (missingParent) noteMissingParent(ctx, row.key, missingParent);
      ctx.setResult("category", row.seq, { id: current.id });
    }
    state.cursor = row.seq + 1;
  }
}

// ---- products: create new, update ours piece by piece ----

// The status a synced item gets. Blocked or out of stock in BC (per the
// options): a draft. Otherwise, with "publish synced items" on (the default),
// published; with it off, a new product is a draft, a product rejected by an
// older run goes back to draft for an admin to publish, and any other status
// is the admin's and stays as it is (undefined = leave it). A product the picture sync hid (no picture at all) stays a draft.
export const syncedStatus = (product, current, publish) => {
  if (product.draft_reason) return "draft";
  // Kept hidden by the picture sync until it has a picture (sync/images.js)
  if (current?.metadata?.bc_hidden_no_picture) return "draft";
  if (publish) return "published";
  if (!current || current.status === "rejected") return "draft";
  return undefined;
};

/**
 * With "only items changed in BC" on, a product is left alone when nothing
 * would move: BC last modified the item before `since` (the start of the last
 * item sync that succeeded), Medusa has every variant BC has, and its status
 * is already what the sync would set. A status that would change (blocked,
 * out of stock, to be published) or a new BC variant still updates it, as
 * does any item with no modified time. Without `since` (first run, or the
 * option off) everything is written.
 */
export const unchangedSince = (product, current, since, status) => {
  if (!since || !current) return false;
  const modified = Date.parse(product.metadata?.bc_last_modified ?? "");
  if (!Number.isFinite(modified) || modified >= Date.parse(since)) return false;
  // Marketing Text lives outside the item record, so a new or changed text counts as a change.
  const textHashNow = product.metadata?.bc_description_hash;
  if (textHashNow && current.metadata?.bc_description_hash !== textHashNow) return false;
  const skus = new Set(current.variants.map((variant) => variant.sku));
  if (product.variants.some((variant) => !skus.has(variant.sku))) return false;
  return !status || status === current.status;
};

// Calls a product costs, so a step never starts one it cannot finish.
const productCost = (product, current) => (current ? 3 + product.variants.length : 1);

/**
 * What a product's description and metadata become on an update, from the item's Marketing Text (product.description).
 * BC fills the description only where it cannot undo anyone's work:
 * - no Marketing Text in BC: nothing is written, and a description is never cleared;
 * - Medusa's description is empty, or is still exactly what the sync wrote last (its fingerprint, metadata.bc_description_hash,
 *   still matches): it is written, so a change made in BC arrives;
 * - anything else is the team's own text and stays (`kept`). To hand a product back to BC, empty its description.
 * The fingerprint is sent only along with a written description, so a kept text keeps the old one.
 */
export const descriptionUpdate = (product, current) => {
  const { bc_description_hash: hash, ...metadata } = product.metadata ?? {};
  const text = product.description;
  if (!text) return { metadata };
  const written = current.metadata?.bc_description_hash;
  const ours = !current.description || (written !== undefined && textHash(current.description) === written);
  if (!ours) return { metadata, kept: true };
  return { metadata: { ...metadata, bc_description_hash: hash }, description: text };
};

async function products({ ctx, medusa, budget }) {
  const { state, summary } = ctx;
  const rows = ctx.work("product", state.cursor, 5);
  if (!rows.length) return next(state, "toDraft");
  if (budget.left() < 8) return;

  const categoryIds = new Map(ctx.work("category").filter((row) => row.result).map((row) => [row.key, row.result.id]));
  const { products: existing } = await medusa.get("/admin/products", { handle: rows.map((row) => row.key), fields: PRODUCT_FIELDS, limit: rows.length });
  const byHandle = new Map(existing.map((product) => [product.handle, product]));
  const skus = rows.flatMap((row) => row.payload.variants.map((variant) => variant.sku));
  const { variants: owners } = await medusa.get("/admin/product-variants", { sku: skus, fields: "sku,product.handle,product.title", limit: skus.length });
  const ownerOfSku = new Map(owners.map((variant) => [variant.sku, variant.product]));

  for (const row of rows) {
    const product = row.payload;
    const current = byHandle.get(product.handle);
    if (budget.left() < productCost(product, current) + 1) return;
    state.cursor = row.seq + 1;

    const clash = product.variants.map((v) => ({ sku: v.sku, owner: ownerOfSku.get(v.sku) })).find(({ owner }) => owner && owner.handle !== product.handle);
    if (clash) {
      ctx.note({ kind: "sku", ref: clash.sku, message: `SKU already used by "${clash.owner.title}" (${clash.owner.handle}); item skipped.` });
      ctx.setResult("product", row.seq, { status: "skipped" });
      summary.products_skipped++;
      continue;
    }
    const categoryId = product.category_handle ? categoryIds.get(product.category_handle) : undefined;
    try {
      if (!current) {
        const { category_handle, draft_reason, unit_cost, ...body } = product;
        const status = syncedStatus(product, null, ctx.state.context.publish);
        await medusa.post("/admin/products", {
          ...body,
          status,
          ...(categoryId ? { categories: [{ id: categoryId }] } : {}),
          ...(ctx.state.context.sales_channel_id ? { sales_channels: [{ id: ctx.state.context.sales_channel_id }] } : {}),
          ...(ctx.state.context.shipping_profile_id ? { shipping_profile_id: ctx.state.context.shipping_profile_id } : {}),
        });
        ctx.setResult("product", row.seq, { status: "created" });
        summary.products_created++;
        if (status === "published") summary.products_published = (summary.products_published ?? 0) + 1;
      } else if (unchangedSince(product, current, ctx.state.context.changed_since, syncedStatus(product, current, ctx.state.context.publish))) {
        // Still ours: its prices stay in the price lists.
        ctx.setResult("product", row.seq, { status: "unchanged" });
        summary.products_unchanged++;
      } else {
        const status = syncedStatus(product, current, ctx.state.context.publish);
        await updateProduct(ctx, medusa, product, current, categoryId, status);
        if (status === "published" && current.status !== "published") summary.products_published = (summary.products_published ?? 0) + 1;
        if (product.draft_reason && current.status !== "draft") {
          summary[`products_drafted_${product.draft_reason}`]++;
          ctx.note({
            kind: "draft",
            ref: product.handle,
            message: product.draft_reason === "blocked" ? "Blocked in Business Central; changed to draft." : "No stock in Business Central; changed to draft.",
          });
        }
        ctx.setResult("product", row.seq, { status: "updated" });
        summary.products_updated++;
      }
    } catch (error) {
      const barcode = error.message.match(DUPLICATE_BARCODE)?.[1];
      if (barcode) {
        await noteDuplicateBarcode(ctx, medusa, budget, product, barcode, Boolean(current));
      } else {
        ctx.note({ kind: "product", ref: product.handle, message: `${current ? "Update" : "Create"} failed: ${error.message}` });
      }
      // A failed update is still our product: its prices stay in the price lists.
      ctx.setResult("product", row.seq, { status: current ? "update_failed" : "create_failed" });
    }
  }
}

// Medusa refuses a barcode another variant already has, and with it the
// whole product. The owner fixes those by hand, so each one is logged on its
// own with what it needs: the BC item, the barcode, and the Medusa product
// that already carries it.
const DUPLICATE_BARCODE = /barcode:\s*(.+?), already exists?/i;

async function noteDuplicateBarcode(ctx, medusa, budget, product, barcode, updating) {
  let holder = null;
  if (budget.left() > 1) {
    const { variants } = await medusa
      .get("/admin/product-variants", { barcode, fields: "sku,product.id,product.handle,product.title", limit: 1 })
      .catch(() => ({ variants: [] }));
    holder = variants[0] ?? null;
  }
  ctx.summary.barcode_conflicts = (ctx.summary.barcode_conflicts ?? 0) + 1;
  ctx.note({
    kind: "barcode",
    ref: product.metadata.bc_item_number,
    message: `Barcode ${barcode} is already on ${holder ? `"${holder.product?.title}" (SKU ${holder.sku})` : "another product"}; item ${updating ? "not updated" : "not created"}.`,
    item_title: product.title,
    barcode,
    existing: holder ? { id: holder.product?.id, handle: holder.product?.handle, title: holder.product?.title, sku: holder.sku } : null,
  });
}

// When LS Central is switched on in Medusa, it owns prices and Medusa's
// admin API refuses any write that carries them (creating a product is the
// one exception). Then the sync writes everything else without prices,
// says so once, and leaves price lists alone for the rest of the run.
const PRICES_REFUSED = /prices are managed/i;

async function withPrices(ctx, write, body) {
  if (!ctx.state.pricesRefused && body.prices?.length) {
    try {
      return await write(body);
    } catch (error) {
      if (!PRICES_REFUSED.test(error.message)) throw error;
      ctx.state.pricesRefused = error.message.replace(/^Medusa \S+ \S+: /, "");
      ctx.note({ kind: "prices", ref: "Medusa", message: `Prices not written: ${ctx.state.pricesRefused}` });
    }
  }
  const { prices, ...rest } = body;
  return write(rest);
}

// Never sends options or variants in the product update: Medusa 2.19
// rebuilds the options from them and orphans the variants' values. Variants
// matched by SKU keep their ids; new BC variants get their option value
// linked to the product first (options are shared), then are created.
export async function updateProduct(ctx, medusa, product, current, categoryId, status) {
  const text = descriptionUpdate(product, current);
  if (text.kept) ctx.summary.descriptions_kept++;
  else if (text.description !== undefined) ctx.summary.descriptions_written++;
  // A product the team curated (metadata.bc_curated: a clean title, a line of its own, a placement) keeps them: the sync
  // writes neither its title nor its subtitle nor its categories, only the BC data (price, stock, status, description rules).
  const curated = current.metadata?.bc_curated === true;
  await medusa.post(`/admin/products/${current.id}`, {
    ...(curated ? {} : { title: product.title, subtitle: product.subtitle ?? null }),
    ...(product.hs_code ? { hs_code: product.hs_code } : {}),
    metadata: text.metadata,
    ...(text.description !== undefined ? { description: text.description } : {}),
    ...(categoryId && !curated ? { categories: [{ id: categoryId }] } : {}),
    // See syncedStatus: undefined leaves the admin's status as it is.
    ...(status && status !== current.status ? { status } : {}),
  });
  const idBySku = new Map(current.variants.map((variant) => [variant.sku, variant.id]));
  for (const variant of product.variants) {
    const id = idBySku.get(variant.sku);
    if (!id) continue;
    await withPrices(ctx, (body) => medusa.post(`/admin/products/${current.id}/variants/${id}`, body), {
      title: variant.title,
      ...(variant.barcode ? { barcode: variant.barcode } : {}),
      ...(variant.hs_code ? { hs_code: variant.hs_code } : {}),
      // A made-to-order item (mattress): every size BC has is orderable past zero stock (the backend sets it on new variants too;
      // writing it here undoes the «off» a size got while BC had it blocked)
      ...(product.orderable ? { allow_backorder: true } : {}),
      metadata: variant.metadata,
      prices: variant.prices,
    });
  }
  // A size BC blocks cannot be ordered: not orderable past zero, and its stock is 0 (sync/inventory.js), so it reads «sold out»
  const blockedSkus = new Set(product.blocked_variant_skus ?? []);
  for (const variant of current.variants.filter((v) => blockedSkus.has(v.sku))) {
    await medusa.post(`/admin/products/${current.id}/variants/${variant.id}`, { allow_backorder: false });
  }
  const added = product.variants.filter((variant) => !idBySku.has(variant.sku));
  if (!added.length) return;
  const update = [];
  for (const option of current.options) {
    const linked = new Set((option.values ?? []).map((v) => v.value));
    const wanted = [...new Set(added.map((variant) => variant.options[option.title]).filter((v) => v && !linked.has(v)))];
    if (!wanted.length) continue;
    const { product_option } = await medusa.get(`/admin/product-options/${option.id}`, { fields: "values.id,values.value" });
    const known = new Map((product_option.values ?? []).map((v) => [v.value, v.id]));
    update.push({ product_option_id: option.id, add: wanted.map((v) => known.get(v) ?? { value: v }) });
  }
  for (const variant of added) {
    for (const title of Object.keys(variant.options)) {
      if (!current.options.some((option) => option.title === title)) {
        throw new Error(`Option "${title}" is missing on ${product.handle}; delete the product and sync again.`);
      }
    }
  }
  if (update.length) await medusa.post(`/admin/products/${current.id}/options/batch`, { update });
  if (ctx.state.pricesRefused) {
    await medusa.post(`/admin/products/${current.id}/variants/batch`, { create: added.map(({ prices, ...variant }) => variant) });
    return;
  }
  try {
    await medusa.post(`/admin/products/${current.id}/variants/batch`, { create: added });
  } catch (error) {
    if (!PRICES_REFUSED.test(error.message)) throw error;
    ctx.state.pricesRefused = error.message.replace(/^Medusa \S+ \S+: /, "");
    ctx.note({ kind: "prices", ref: "Medusa", message: `Prices not written: ${ctx.state.pricesRefused}` });
    await medusa.post(`/admin/products/${current.id}/variants/batch`, { create: added.map(({ prices, ...variant }) => variant) });
  }
}

// ---- toDraft: anything in Medusa that BC does not have ----

// The owner's rule, BC being the origin: every Medusa product whose handle
// matches no BC item becomes a draft, whoever created it (the demo seed, a
// Salla import, an item since deleted or blocked in BC). Only the handle
// counts, not SKUs. Drafts are left as they are.
async function toDraft({ ctx, medusa, budget }) {
  const { state, summary } = ctx;
  const products = ctx.work("product");
  if (!products.length) {
    ctx.note({ kind: "product", ref: "-", message: "Business Central returned no items; no product was changed to draft." });
    return next(state, "costs");
  }
  const inBcHandles = new Set(products.map((row) => row.key));
  summary.products_drafted ??= 0;
  while (budget.left() > 3) {
    const { products: page, count } = await medusa.get("/admin/products", {
      limit: 100,
      offset: state.cursor,
      fields: "id,handle,title,status",
      // A unique key: many products share a created_at, and a tie reorders between pages.
      order: "id",
    });
    const gone = page.filter((product) => product.status !== "draft" && !inBcHandles.has(product.handle));
    if (gone.length) {
      await medusa.post("/admin/products/batch", { update: gone.map((product) => ({ id: product.id, status: "draft" })) });
      gone.forEach((product) =>
        ctx.note({ kind: "draft", ref: product.handle, message: `"${product.title}" is not in Business Central; changed from ${product.status} to draft.` }),
      );
      summary.products_drafted += gone.length;
    }
    // Changing the status does not remove a product from the list, so offsets hold.
    state.cursor += page.length;
    if (!page.length || state.cursor >= count) return next(state, "costs");
  }
}

// ---- costs: BC's Unit Cost to Medusa's admin-only product-costs ----

const COST_BATCH = 100;

/** The /admin/product-costs items for one batch of synced products; products without a cost in BC are left out. */
export const costItems = (rows) =>
  rows
    .filter((row) => row.result && ["created", "updated", "update_failed"].includes(row.result.status) && row.payload.unit_cost > 0)
    .map((row) => ({ product_handle: row.payload.handle, cost: row.payload.unit_cost }));

/**
 * Sends the cost of every product this run synced, for all of its variants (BC keeps Unit Cost per item).
 * The cost is for the owner and the media-buyer agent only, so it goes to its own admin endpoint, never into metadata.
 * A Medusa without that endpoint yet (404) is noted once and skipped: the item sync must not fail over it.
 */
export async function costs({ ctx, medusa, budget }) {
  const { state, summary } = ctx;
  summary.costs_written ??= 0;
  if (state.costsRefused) return next(state, "priceListsRead");
  const rows = ctx.work("product", state.cursor, COST_BATCH);
  if (!rows.length) {
    const without = ctx.work("product").filter((row) => row.result && row.payload.unit_cost === undefined).length;
    if (without) ctx.note({ kind: "cost", ref: "-", message: `${without} synced items have no Unit Cost in Business Central; no cost recorded for them.` });
    return next(state, "priceListsRead");
  }
  if (budget.left() < 3) return;
  const items = costItems(rows);
  if (items.length) {
    try {
      const result = await medusa.post("/admin/product-costs", { items });
      summary.costs_written += (result.created ?? 0) + (result.updated ?? 0);
      for (const handle of result.unknown_handles ?? []) ctx.note({ kind: "cost", ref: handle, message: "Product not found in Medusa; cost not recorded." });
    } catch (error) {
      state.costsRefused = true;
      ctx.note({ kind: "cost", ref: "Medusa", message: `Costs not written: ${error.message}` });
      return next(state, "priceListsRead");
    }
  }
  state.cursor = rows[rows.length - 1].seq + 1;
}

// ---- price lists: read BC's, then upsert by code ----

/** The price lists chosen in Settings, or null for every active sales list. */
export const selectedPriceLists = (settings) => {
  if (!settings.price_lists) return null;
  try {
    const codes = JSON.parse(settings.price_lists);
    return Array.isArray(codes) ? new Set(codes.map(String)) : null;
  } catch {
    return null;
  }
};

const ownedProducts = (ctx) =>
  ctx.work("product").filter((row) => row.result && ["created", "updated", "unchanged", "update_failed"].includes(row.result.status));

async function priceListsRead({ ctx, bc, budget }) {
  const { state, summary, settings } = ctx;
  if (state.pricesRefused) {
    ctx.note({ kind: "price_list", ref: "-", message: "Price lists skipped: Medusa refuses price writes (prices are managed in LS Central)." });
    return next(state, "done");
  }
  let headers;
  let lines;
  try {
    [headers, lines] = await Promise.all([
      listBcODataRows(bc, settings.company_name, settings.price_list_service || DEFAULT_PRICE_LIST_SERVICE, undefined, { budget }),
      listBcODataRows(bc, settings.company_name, settings.price_list_line_service || DEFAULT_PRICE_LIST_LINE_SERVICE, undefined, { budget }),
    ]);
  } catch (error) {
    ctx.note({
      kind: "price_list",
      ref: "-",
      message: `Price lists not read: ${error.message}. Publish pages 7016 and 7001 as web services (Settings shows the names).`,
    });
    return next(state, "done");
  }
  const owned = ownedProducts(ctx);
  const skusByItem = new Map(owned.map((row) => [row.payload.metadata.bc_item_number, row.payload.variants.map((v) => v.sku)]));
  const baseUnitByItem = new Map(owned.map((row) => [row.payload.metadata.bc_item_number, row.payload.metadata.bc_base_unit_of_measure ?? ""]));
  const mapped = mapPriceLists(headers, lines, {
    currencyCode: state.context.currency,
    storeVatBusPostingGroup: settings.vat_bus_posting_group,
    selectedCodes: selectedPriceLists(settings),
    skusByItem,
    baseUnitByItem,
  });
  mapped.issues.forEach(ctx.note);
  ctx.putWork("pricelist", mapped.priceLists.map((list) => ({ key: list.code, payload: list })));
  Object.assign(summary, { bc_price_lists: headers.length, price_lists_created: 0, price_lists_updated: 0, price_lists_deactivated: 0, price_list_prices: 0 });
  state.variantIds = {};
  next(state, "variantIds");
}

// Variant ids of our products, by SKU, for the price list prices.
async function variantIds({ ctx, medusa, budget }) {
  const { state } = ctx;
  const owned = ownedProducts(ctx);
  const handles = new Set(owned.map((row) => row.key));
  const skus = owned.flatMap((row) => row.payload.variants.map((v) => v.sku));
  while (budget.left() > 3) {
    const chunk = skus.slice(state.cursor, state.cursor + 100);
    if (!chunk.length) return next(state, "priceLists");
    const { variants } = await medusa.get("/admin/product-variants", { sku: chunk, fields: "id,sku,product.handle", limit: chunk.length });
    for (const variant of variants) if (handles.has(variant.product?.handle)) state.variantIds[variant.sku] = variant.id;
    state.cursor += chunk.length;
  }
}

async function priceLists({ ctx, medusa, budget }) {
  const { state, summary } = ctx;
  if (!state.existingLists) {
    const lists = await medusa.listAll("/admin/price-lists", "price_lists", { fields: "id,status,metadata" });
    state.existingLists = Object.fromEntries(
      lists.filter((list) => list.metadata?.bc_price_list_code).map((list) => [list.metadata.bc_price_list_code, { id: list.id, status: list.status }]),
    );
  }
  const rows = ctx.work("pricelist", state.cursor, 10);
  for (const row of rows) {
    if (budget.left() < 4) return;
    const list = row.payload;
    const prices = list.prices
      .filter((price) => state.variantIds[price.sku])
      .map(({ sku, ...price }) => ({ ...price, variant_id: state.variantIds[sku] }));
    const fields = { title: list.title, description: list.description, starts_at: list.starts_at, ends_at: list.ends_at, status: "active", metadata: list.metadata };
    const current = state.existingLists[list.code];
    if (!current) {
      await medusa.post("/admin/price-lists", { ...fields, type: "sale", prices });
      summary.price_lists_created++;
    } else {
      await medusa.post(`/admin/price-lists/${current.id}`, fields);
      const { price_list } = await medusa.get(`/admin/price-lists/${current.id}`, { fields: "prices.id" });
      await medusa.post(`/admin/price-lists/${current.id}/prices/batch`, { create: prices, delete: (price_list.prices ?? []).map((p) => p.id) });
      summary.price_lists_updated++;
    }
    summary.price_list_prices += prices.length;
    state.cursor = row.seq + 1;
  }
  if (rows.length) return;
  // Every BC list done: ours that BC no longer offers become drafts.
  const inBc = new Set(ctx.work("pricelist").map((row) => row.key));
  for (const [code, list] of Object.entries(state.existingLists)) {
    if (inBc.has(code) || list.status === "draft") continue;
    if (budget.left() < 2) return;
    await medusa.post(`/admin/price-lists/${list.id}`, { status: "draft" });
    list.status = "draft";
    summary.price_lists_deactivated++;
  }
  next(state, "done");
}
