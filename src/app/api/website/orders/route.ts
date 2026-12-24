import { websiteCall } from "@/lib/websiteLink";

/** POST /api/website/orders { order_ref, items: [{ code, quantity }] }: takes the stock, or refuses the whole order. */
export const POST = (req: Request) =>
  websiteCall(req, "website_order", (b) => ({ p_order_ref: String(b.order_ref ?? ""), p_items: b.items ?? null }));
