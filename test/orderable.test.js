import { describe, it } from "node:test";
import { expect } from "./expect.js";
import { draftReason, isAlwaysOrderable, mapItems } from "../src/lib/map.js";
import { blockedOrderableSkus } from "../src/lib/inventory.js";
import { updateProduct } from "../src/sync/items.js";

// Made-to-order items (BC category «مراتب»): never drafted for stock, orderable past zero, except a size BC blocks.

const mattress = (overrides = {}) => ({ id: "m1", number: "IT08213", displayName: "مرتبة هوفن كلاسيك", itemCategoryCode: "مراتب", unitPrice: 619, inventory: -20, ...overrides });
const sizes = [
  { id: "v1", itemId: "m1", code: "200*180", description: "200*180" },
  { id: "v2", itemId: "m1", code: "200*90", description: "200*90", blocked: true },
];

describe("always-orderable category", () => {
  it("matches the BC category code, never the name", () => {
    expect(isAlwaysOrderable({ itemCategoryCode: "مراتب" })).toBe(true);
    expect(isAlwaysOrderable({ itemCategoryCode: "مخدات", displayName: "مرتبة" })).toBe(false);
  });

  it("a grouped mattress is not drafted for zero or negative stock, but still when blocked; a one-size item and other categories still are", () => {
    const on = { draftZeroInventory: true, grouped: true };
    expect(draftReason(mattress({ inventory: 0 }), on)).toBe(null);
    expect(draftReason(mattress({ inventory: -20 }), on)).toBe(null);
    expect(draftReason(mattress({ blocked: true }), on)).toBe("blocked");
    expect(draftReason(mattress({ inventory: 0 }), { draftZeroInventory: true })).toBe("zero_inventory");
    expect(draftReason({ itemCategoryCode: "مخدات", inventory: 0 }, on)).toBe("zero_inventory");
  });

  it("maps the item as orderable, keeps a blocked size out of the variants and lists its SKU", () => {
    const { products } = mapItems([mattress()], sizes, "sar");
    expect(products[0].orderable).toBe(true);
    expect(products[0].variants.map((v) => v.sku)).toEqual(["IT08213-200*180"]);
    expect(products[0].blocked_variant_skus).toEqual(["IT08213-200*90"]);
    expect(products[0].draft_reason).toBe(null);
  });

  it("an old one-size mattress item (no BC variants) maps as before: drafted at zero stock, no flags", () => {
    const { products } = mapItems([mattress({ inventory: 0 })], [], "sar", { draftZeroInventory: true });
    expect(products[0].draft_reason).toBe("zero_inventory");
    expect("orderable" in products[0]).toBe(false);
  });

  it("a grouped mattress at zero stock maps with no draft reason", () => {
    const { products } = mapItems([mattress({ inventory: 0 })], sizes, "sar", { draftZeroInventory: true });
    expect(products[0].draft_reason).toBe(null);
  });

  it("leaves other categories without the flags", () => {
    const { products } = mapItems([mattress({ itemCategoryCode: "مخدات" })], sizes, "sar");
    expect("orderable" in products[0]).toBe(false);
    expect("blocked_variant_skus" in products[0]).toBe(false);
  });

  it("lists the blocked sizes of mattresses only, for the stock sync to write as 0", () => {
    const items = [mattress(), { id: "p1", number: "IT9", itemCategoryCode: "مخدات" }];
    const variants = [...sizes, { id: "v3", itemId: "p1", code: "S", blocked: true }];
    expect([...blockedOrderableSkus(items, variants)]).toEqual(["IT08213-200*90"]);
  });
});

// A recording client: updateProduct only POSTs (and GETs option values when a size is new)
const recorder = () => {
  const posts = [];
  return { posts, medusa: { post: async (path, body) => void posts.push({ path, body }), get: async () => ({}) } };
};
const ctx = () => ({ summary: { descriptions_kept: 0, descriptions_written: 0 }, state: {}, note() {} });
const current = (metadata = {}) => ({
  id: "prod_1",
  status: "draft",
  metadata,
  variants: [
    { id: "var_1", sku: "IT08213-200*180" },
    { id: "var_2", sku: "IT08213-200*90" },
  ],
  options: [],
});

describe("updateProduct for a made-to-order product", () => {
  it("makes the sizes BC has orderable and turns a blocked size off", async () => {
    const { posts, medusa } = recorder();
    const { products } = mapItems([mattress()], sizes, "sar");
    await updateProduct(ctx(), medusa, products[0], current(), "cat_1", "published");
    const variantPosts = posts.filter((p) => p.path.includes("/variants/"));
    expect(variantPosts.find((p) => p.path.endsWith("var_1")).body.allow_backorder).toBe(true);
    expect(variantPosts.find((p) => p.path.endsWith("var_2")).body).toEqual({ allow_backorder: false });
  });

  it("writes the title, subtitle and category of an ordinary product, and none of them for a curated one", async () => {
    const { products } = mapItems([mattress()], sizes, "sar");
    const plain = recorder();
    await updateProduct(ctx(), plain.medusa, products[0], current(), "cat_1", undefined);
    expect(plain.posts[0].body.title).toBe("مرتبة هوفن كلاسيك");
    expect(plain.posts[0].body.categories).toEqual([{ id: "cat_1" }]);
    const curated = recorder();
    await updateProduct(ctx(), curated.medusa, products[0], current({ bc_curated: true }), "cat_1", undefined);
    expect("title" in curated.posts[0].body).toBe(false);
    expect("subtitle" in curated.posts[0].body).toBe(false);
    expect("categories" in curated.posts[0].body).toBe(false);
  });
});
