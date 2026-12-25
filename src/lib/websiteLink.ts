import { createClient } from "@supabase/supabase-js";

/** Server only. The website's key decides which shop; the database checks it on every call. */
const ERRORS: Record<string, [number, string]> = {
  BAD_KEY: [401, "The link key is missing or no longer valid"],
  BAD_ORDER_REF: [400, "order_ref must be 1 to 64 characters"],
  BAD_ITEMS: [400, "items must be a list of { code, quantity } with whole quantities from 1 to 99999"],
  UNKNOWN_CODE: [422, "A model code does not match exactly one product in the till"],
  INSUFFICIENT_STOCK: [409, "Not enough stock"],
  ORDER_CHANGED: [409, "This order_ref was already used with different items"],
  ORDER_CANCELLED: [409, "This order was cancelled. Use a new order_ref"],
  ORDER_NOT_FOUND: [404, "No order with this order_ref"],
};

const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function websiteCall(req: Request, fn: "website_stock" | "website_order" | "website_cancel" | "website_sync", args: (body: Record<string, unknown>) => Record<string, unknown> = () => ({})) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
  if (!url || !service) return reply({ error: "NOT_CONFIGURED", message: "Server is not configured" }, 500);

  const key = req.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!key) return reply({ error: "BAD_KEY", message: ERRORS.BAD_KEY[1] }, 401);

  let body: Record<string, unknown> = {};
  if (req.method === "POST") {
    try {
      body = await req.json();
    } catch {
      body = null as never;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return reply({ error: "BAD_JSON", message: "Send a JSON object" }, 400);
  }

  const db = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await db.rpc(fn, { p_key: key, ...args(body) });
  if (!error) return reply(data);
  const known = ERRORS[error.message];
  if (!known) {
    console.error("website link", fn, error.code, error.message);
    return reply({ error: "SERVER_ERROR", message: "Try again" }, 500);
  }
  let items: unknown;
  try {
    items = JSON.parse(error.details ?? "{}").items;
  } catch {
    /* no detail */
  }
  return reply({ error: error.message, message: known[1], ...(items ? { items } : {}) }, known[0]);
}
