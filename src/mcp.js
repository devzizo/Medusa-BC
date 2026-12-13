import { middlewareApi } from "./api.js";

// An MCP server (Streamable HTTP, stateless, JSON responses) at /mcp, so an AI
// client can read the middleware and start its syncs the way the admin page
// does. Every tool calls the same /api/middleware routes as the page, so it
// sees the same settings, mappings and runs, and adds no logic of its own.
//
// Locked unless the MCP_TOKEN secret is set: then each request must carry
// "Authorization: Bearer <MCP_TOKEN>". Orders go to BC one at a time, only when
// asked (post_order_to_bc, like the page's button). Left out on purpose:
// writing pictures into BC, and changing
// settings or mappings — those stay on the page.

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SYNC_KINDS = ["items", "categories", "images", "inventory", "customers"];
const MAPPING_KINDS = ["locations", "payments", "shipping"];
// Runs can carry up to 2000 notes; a model needs the counts and a sample.
const NOTES_SHOWN = 30;

const readOnly = { readOnlyHint: true, openWorldHint: true };

export const TOOLS = [
  {
    name: "get_status",
    title: "Middleware status",
    description:
      "Which connection settings are set or missing (never their values), the chosen BC company, the saved settings (posting groups, page names, sync options) and their defaults.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: readOnly,
    call: () => ["GET", "status"],
  },
  {
    name: "check_connection",
    title: "Check a connection",
    description:
      "Live check of one side: 'bc' (Entra token, companies, the chosen company), 'medusa' (the secret key against the Admin API), or 'marketing_text' (reads the Marketing Text web service as the item sync would: rows, items with a text, whether it is cut at 1024 characters). Writes nothing.",
    inputSchema: {
      type: "object",
      properties: { side: { type: "string", enum: ["bc", "medusa", "marketing_text"] } },
      required: ["side"],
      additionalProperties: false,
    },
    annotations: readOnly,
    call: ({ side }) => ["POST", side === "marketing_text" ? "check/marketing-text" : `check/${side}`, {}],
  },
  {
    name: "list_runs",
    title: "Sync history",
    description: `The last 10 runs of one sync (newest first) with their number, status, times, stage, summary counts and the first ${NOTES_SHOWN} notes of each.`,
    inputSchema: {
      type: "object",
      properties: { kind: { type: "string", enum: SYNC_KINDS } },
      required: ["kind"],
      additionalProperties: false,
    },
    annotations: readOnly,
    call: ({ kind }) => ["GET", `${kind}/runs`],
    shape: (data) => ({
      ...data,
      runs: (data.runs ?? []).map((run) => ({ ...run, issues: run.issues?.slice(0, NOTES_SHOWN), issues_total: run.issues?.length ?? 0 })),
    }),
  },
  {
    name: "start_sync",
    title: "Start a sync",
    description:
      "Starts one sync BC → Medusa in the background, exactly as the page's start buttons do — every sync button on the page: items («بدء المزامنة»: products, prices, price lists), categories («بدء مزامنة الفئات»), images («بدء نقل الصور»), inventory («بدء مزامنة المخزون», mapped locations only) or customers («بدء نقل العملاء»). Only one sync runs at a time; follow it with list_runs. It writes to Medusa.",
    inputSchema: {
      type: "object",
      properties: { kind: { type: "string", enum: SYNC_KINDS } },
      required: ["kind"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    call: ({ kind }) => ["POST", `${kind}/run`, {}],
  },
  {
    name: "draft_blocked_items",
    title: "Hide blocked items",
    description:
      "The page's «إخفاء الأصناف المحظورة» button: every item marked Blocked in BC has its Medusa product changed to draft now, without a full item sync. Only hides; never publishes or deletes. Returns counts and the products changed.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    call: () => ["POST", "items/draft-blocked", {}],
  },
  {
    name: "get_mappings",
    title: "Mappings",
    description: "One mapping as saved, with both sides' live lists: Medusa stock locations ↔ BC locations, payment providers ↔ BC payment methods, or shipping options ↔ BC shipping agents.",
    inputSchema: {
      type: "object",
      properties: { kind: { type: "string", enum: MAPPING_KINDS } },
      required: ["kind"],
      additionalProperties: false,
    },
    annotations: readOnly,
    call: ({ kind }) => ["GET", `mappings/${kind}`],
  },
  {
    name: "list_price_lists",
    title: "BC price lists",
    description: "BC's sales price lists, and for each whether the item sync can import it and, if not, why.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: readOnly,
    call: () => ["GET", "price-lists"],
  },
  {
    name: "list_orders",
    title: "Medusa orders and their BC state",
    description: "20 Medusa orders, newest first, each with what was posted to BC (sales order number, BC status, shipments, invoices, last check). Page with offset (0, 20, 40, ...).",
    inputSchema: {
      type: "object",
      properties: { offset: { type: "integer", minimum: 0, default: 0 } },
      additionalProperties: false,
    },
    annotations: readOnly,
    call: ({ offset = 0 }) => ["GET", `orders?offset=${Math.max(0, Math.floor(Number(offset) || 0))}`],
  },
  {
    name: "post_order_to_bc",
    title: "Post one order to BC",
    description:
      "The orders page's «Sync» button for ONE order: creates it in BC as a sales order (or retries a failed one; an order already in BC is not posted twice). Creates a real record in BC, so call it only when the user names this order and asks for it to be posted now; never for several orders in one go.",
    inputSchema: {
      type: "object",
      properties: { order_id: { type: "string", description: "Medusa order id (order_…)" } },
      required: ["order_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    call: ({ order_id }) => ["POST", `orders/${encodeURIComponent(order_id)}/sync`, {}],
  },
  {
    name: "refresh_order_status",
    title: "Refresh an order's BC status",
    description:
      "For an order already posted to BC: reads BC's sales order, shipments and invoices now and writes them on the Medusa order's metadata (bc_status, bc_shipments, bc_invoices…). Never posts an order to BC and never changes Medusa's own order status.",
    inputSchema: {
      type: "object",
      properties: { order_id: { type: "string", description: "Medusa order id (order_…)" } },
      required: ["order_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    call: ({ order_id }) => ["POST", `orders/${encodeURIComponent(order_id)}/refresh`, {}],
  },
  {
    name: "search_bc_items",
    title: "Search BC items",
    description: "BC items by number or name (as the pictures tab searches), with whether each has a picture.",
    inputSchema: {
      type: "object",
      properties: { q: { type: "string", minLength: 1 } },
      required: ["q"],
      additionalProperties: false,
    },
    annotations: readOnly,
    call: ({ q }) => ["GET", `pictures/search?q=${encodeURIComponent(q)}`],
  },
  {
    name: "get_bc_item",
    title: "One BC item and its product",
    description: "One BC item (by its BC id from search_bc_items): its picture (has one, size) and the Medusa product made from it.",
    inputSchema: {
      type: "object",
      properties: { item_id: { type: "string" } },
      required: ["item_id"],
      additionalProperties: false,
    },
    annotations: readOnly,
    call: ({ item_id }) => ["GET", `pictures/${encodeURIComponent(item_id)}`],
  },
  {
    name: "transfer_item_picture",
    title: "Sync one item's picture now",
    description:
      "The page's «إظهارها في المتجر الآن» button: copies one BC item's picture onto its Medusa product now, without waiting for the images sync (and hides or shows the product per the saved option). Needs the product to exist (made by the items sync). Reads BC, writes to Medusa only.",
    inputSchema: {
      type: "object",
      properties: { item_id: { type: "string" } },
      required: ["item_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    call: ({ item_id }) => ["POST", `pictures/${encodeURIComponent(item_id)}/transfer`, {}],
  },
];

const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));

/** A tool's arguments against its schema: required fields, enums, types. Returns an error message or null. */
export const argumentError = (tool, args) => {
  const schema = tool.inputSchema;
  if (args === null || typeof args !== "object" || Array.isArray(args)) return "arguments must be an object";
  for (const key of schema.required ?? []) if (args[key] === undefined || args[key] === "") return `missing ${key}`;
  for (const [key, value] of Object.entries(args)) {
    const rule = schema.properties[key];
    if (!rule) return `unknown argument ${key}`;
    if (rule.enum && !rule.enum.includes(value)) return `${key} must be one of ${rule.enum.join(", ")}`;
    if (rule.type === "string" && typeof value !== "string") return `${key} must be a string`;
    if (rule.type === "integer" && !Number.isInteger(value)) return `${key} must be an integer`;
  }
  return null;
};

const value = (env, name) => (typeof env[name] === "string" ? env[name].trim() : "");

const sameToken = (expected, header) => {
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
};

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

/** Runs one tool through the middleware's own API and returns MCP content. */
async function callTool(env, origin, tool, args) {
  const [method, path, body] = tool.call(args);
  const headers = { "content-type": "application/json" };
  // The page's API has its own optional lock; the MCP caller already passed MCP_TOKEN.
  const adminToken = value(env, "MIDDLEWARE_ADMIN_TOKEN");
  if (adminToken) headers.authorization = `Bearer ${adminToken}`;
  const url = new URL(`/api/middleware/${path}`, origin);
  const request = new Request(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let response;
  try {
    response = await middlewareApi(request, env, url.pathname);
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: error?.message || String(error) }] };
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) return { isError: true, content: [{ type: "text", text: data.error || `HTTP ${response.status}` }] };
  const shaped = tool.shape ? tool.shape(data) : data;
  return { content: [{ type: "text", text: JSON.stringify(shaped, null, 2) }], structuredContent: shaped };
}

async function handleMessage(env, origin, message) {
  const { id, method, params } = message ?? {};
  if (message?.jsonrpc !== "2.0" || typeof method !== "string") return rpcError(id, -32600, "Invalid Request");
  const isNotification = id === undefined;
  switch (method) {
    case "initialize": {
      const asked = params?.protocolVersion;
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "medusa-bc", title: "Medusa-BC middleware", version: "1.0.0" },
        instructions:
          "Hoven's middleware between Business Central (the source of truth) and Medusa. Read with get_status, list_runs and the other read tools; start_sync writes to Medusa, one sync at a time. post_order_to_bc posts one named order to BC, only when the user asks for that order.",
      });
    }
    case "ping":
      return isNotification ? null : rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOLS.map(({ call, shape, ...tool }) => tool) });
    case "tools/call": {
      const tool = byName.get(params?.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${params?.name}`);
      const args = params?.arguments ?? {};
      const problem = argumentError(tool, args);
      if (problem) return rpcResult(id, { isError: true, content: [{ type: "text", text: `Invalid arguments: ${problem}` }] });
      return rpcResult(id, await callTool(env, origin, tool, args));
    }
    default:
      // Notifications (initialized, cancelled, …) need no answer.
      return isNotification ? null : rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export async function mcpHandler(request, env) {
  const expected = value(env, "MCP_TOKEN");
  if (!expected) return Response.json({ error: "The MCP server is off: set the MCP_TOKEN secret to turn it on." }, { status: 503 });
  if (!sameToken(expected, request.headers.get("authorization") ?? "")) {
    return Response.json({ error: "Unauthorized" }, { status: 401, headers: { "www-authenticate": 'Bearer realm="medusa-bc-mcp"' } });
  }
  // Stateless server: no SSE stream to open, no session to end.
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });

  let payload;
  try {
    payload = await request.json();
  } catch {
    return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 });
  }
  const origin = new URL(request.url).origin;
  const messages = Array.isArray(payload) ? payload : [payload];
  const answers = (await Promise.all(messages.map((message) => handleMessage(env, origin, message)))).filter(Boolean);
  if (!answers.length) return new Response(null, { status: 202 });
  return Response.json(Array.isArray(payload) ? answers : answers[0], { headers: { "cache-control": "no-store" } });
}
