import { bcGetAll, companyPath } from "../lib/bc.js";
import { productHandle } from "../lib/map.js";

// The "draft blocked items" button: every item BC marks Blocked, and its
// Medusa product (matched by handle, as the item sync does) turned to draft
// now, without waiting for a full item sync. It only ever hides: a product
// already a draft, or with no BC item behind it, is left alone, and nothing
// is published or deleted. Small enough to answer in one request.

const LOOKUP = 100;

/** Which products to draft: the blocked items' products that are not drafts yet. */
export const blockedPlan = (blockedItems, products) => {
  const items = new Map(blockedItems.map((item) => [productHandle(item.number), item]));
  const found = products.filter((product) => items.has(product.handle));
  return {
    to_draft: found.filter((product) => product.status !== "draft").map((product) => ({ ...product, item: items.get(product.handle) })),
    already_draft: found.filter((product) => product.status === "draft").length,
    not_in_medusa: items.size - found.length,
  };
};

export async function draftBlockedItems({ bc, medusa, companyId }) {
  const blocked = (
    await bcGetAll(bc, `${companyPath(companyId)}/items?$filter=${encodeURIComponent("blocked eq true")}&$select=id,number,displayName,blocked`)
  ).filter((item) => item.blocked === true);
  const handles = blocked.map((item) => productHandle(item.number));
  const products = [];
  for (let i = 0; i < handles.length; i += LOOKUP) {
    const chunk = handles.slice(i, i + LOOKUP);
    const { products: page } = await medusa.get("/admin/products", { handle: chunk, limit: chunk.length, fields: "id,handle,title,status" });
    products.push(...page);
  }
  const plan = blockedPlan(blocked, products);
  for (let i = 0; i < plan.to_draft.length; i += LOOKUP) {
    const batch = plan.to_draft.slice(i, i + LOOKUP);
    await medusa.post("/admin/products/batch", { update: batch.map((product) => ({ id: product.id, status: "draft" })) });
  }
  return {
    bc_blocked: blocked.length,
    drafted: plan.to_draft.length,
    already_draft: plan.already_draft,
    not_in_medusa: plan.not_in_medusa,
    products: plan.to_draft.map((product) => ({ number: product.item.number, title: product.title, was: product.status })),
  };
}
