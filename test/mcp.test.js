import { describe, it } from "node:test";
import { expect } from "./expect.js";
import { argumentError, mcpHandler, TOOLS } from "../src/mcp.js";

const post = (body, token) =>
  new Request("https://mw.example/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

describe("MCP lock", () => {
  it("is off without MCP_TOKEN and refuses a wrong or missing token", async () => {
    expect((await mcpHandler(post({ jsonrpc: "2.0", id: 1, method: "ping" }, "x"), {})).status).toBe(503);
    expect((await mcpHandler(post({ jsonrpc: "2.0", id: 1, method: "ping" }), { MCP_TOKEN: "secret" })).status).toBe(401);
    expect((await mcpHandler(post({ jsonrpc: "2.0", id: 1, method: "ping" }, "secreX"), { MCP_TOKEN: "secret" })).status).toBe(401);
  });
});

describe("MCP protocol", () => {
  const env = { MCP_TOKEN: "secret" };
  it("initializes with the client's version when known, lists tools without their internals", async () => {
    const init = await (await mcpHandler(post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, "secret"), env)).json();
    expect(init.result.protocolVersion).toBe("2025-03-26");
    expect(init.result.capabilities).toEqual({ tools: { listChanged: false } });
    const list = await (await mcpHandler(post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, "secret"), env)).json();
    expect(list.result.tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    expect(list.result.tools.every((t) => !("call" in t) && !("shape" in t) && t.inputSchema.type === "object")).toBe(true);
  });
  it("answers a notification with 202, an unknown method with -32601, bad JSON with -32700", async () => {
    expect((await mcpHandler(post({ jsonrpc: "2.0", method: "notifications/initialized" }, "secret"), env)).status).toBe(202);
    expect((await (await mcpHandler(post({ jsonrpc: "2.0", id: 3, method: "resources/list" }, "secret"), env)).json()).error.code).toBe(-32601);
    expect((await (await mcpHandler(post("{not json", "secret"), env)).json()).error.code).toBe(-32700);
  });
  it("refuses bad tool arguments as a tool error, before any call is made", async () => {
    const r = await (await mcpHandler(post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "start_sync", arguments: { kind: "orders" } } }, "secret"), env)).json();
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toBe("Invalid arguments: kind must be one of items, categories, images, inventory, customers");
  });
});

describe("argumentError", () => {
  const tool = (name) => TOOLS.find((t) => t.name === name);
  it("checks required fields, enums, types and unknown keys", () => {
    expect(argumentError(tool("list_runs"), {})).toBe("missing kind");
    expect(argumentError(tool("list_runs"), { kind: "items" })).toBe(null);
    expect(argumentError(tool("list_orders"), { offset: 1.5 })).toBe("offset must be an integer");
    expect(argumentError(tool("get_status"), { x: 1 })).toBe("unknown argument x");
    expect(argumentError(tool("search_bc_items"), { q: 5 })).toBe("q must be a string");
  });
  it("starts every sync button on the page", () => {
    const start = TOOLS.find((t) => t.name === "start_sync");
    expect(start.inputSchema.properties.kind.enum).toEqual(["items", "categories", "images", "inventory", "customers"]);
    expect(start.call({ kind: "inventory" })).toEqual(["POST", "inventory/run", {}]);
    const pic = TOOLS.find((t) => t.name === "transfer_item_picture");
    expect(pic.call({ item_id: "a b" })).toEqual(["POST", "pictures/a%20b/transfer", {}]);
  });

  it("posts one named order, never in bulk", () => {
    const post = TOOLS.find((t) => t.name === "post_order_to_bc");
    expect(post.inputSchema.required).toEqual(["order_id"]);
    expect(post.annotations.destructiveHint).toBe(true);
    expect(post.call({ order_id: "order_1" })).toEqual(["POST", "orders/order_1/sync", {}]);
  });

  it("never exposes bulk order posting, picture writing or settings", () => {
    const names = TOOLS.map((t) => t.name);
    expect(names.some((n) => /post_orders|sync_orders|bulk|upload|picture_write|settings|save_mapping/.test(n))).toBe(false);
  });
});
