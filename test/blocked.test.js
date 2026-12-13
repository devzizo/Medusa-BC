import { describe, it } from "node:test";
import { expect } from "./expect.js";
import { blockedPlan } from "../src/sync/blocked.js";
import { productHandle } from "../src/lib/map.js";

describe("draft blocked items", () => {
  it("drafts only published products of blocked items, counts the rest", () => {
    const blocked = [{ number: "1001" }, { number: "مخدة" }, { number: "9999" }];
    const products = [
      { id: "p1", handle: productHandle("1001"), title: "A", status: "published" },
      { id: "p2", handle: productHandle("مخدة"), title: "B", status: "draft" },
    ];
    const plan = blockedPlan(blocked, products);
    expect(plan.to_draft.map((p) => p.id)).toEqual(["p1"]);
    expect(plan.to_draft[0].item.number).toBe("1001");
    expect(plan.already_draft).toBe(1);
    expect(plan.not_in_medusa).toBe(1);
  });

  it("never touches a product whose handle is not a blocked item's", () => {
    const plan = blockedPlan([{ number: "1001" }], [{ id: "x", handle: "bc-2002", status: "published" }]);
    expect(plan.to_draft).toEqual([]);
  });
});
