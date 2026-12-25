import { websiteCall } from "@/lib/websiteLink";

/** POST /api/website/sync { items, dry }: called by the website's database, see website-db/install.sql. */
export const POST = (req: Request) => websiteCall(req, "website_sync", (b) => ({ p_items: b.items ?? null, p_dry: b.dry === true }));
