import { websiteCall } from "@/lib/websiteLink";

/** POST /api/website/orders/cancel { order_ref }: puts the stock back, once. */
export const POST = (req: Request) => websiteCall(req, "website_cancel", (b) => ({ p_order_ref: String(b.order_ref ?? "") }));
