import { createClient } from "@supabase/supabase-js";
import { connection } from "next/server";

/**
 * GET /api/health — runs one tiny database query and answers { ok }.
 * A daily GitHub Action calls it so the free Supabase project never pauses from inactivity.
 * It returns no shop data.
 */
export async function GET() {
  await connection(); // always run at request time, never cached
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
  if (!url || !service) return Response.json({ ok: false, error: "Server is not configured" }, { status: 500 });

  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await admin.from("shops").select("id", { head: true, count: "exact" }).limit(1);
  if (error) return Response.json({ ok: false, error: "Database did not answer" }, { status: 503 });
  return Response.json({ ok: true, checked_at: new Date().toISOString() }, { headers: { "Cache-Control": "no-store" } });
}
