import { websiteCall } from "@/lib/websiteLink";

/** GET /api/website/stock: what the website can sell right now. See docs/website-link.md. */
export const GET = (req: Request) => websiteCall(req, "website_stock");
