import { createClient } from "@supabase/supabase-js";

/**
 * POST /api/staff — owner creates a staff login for their own shop.
 * The service-role key is read on the server only and never sent to the browser.
 * The caller's own access token decides which shop, and only an active owner may call it.
 */
export async function POST(req: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
  if (!url || !service) return Response.json({ error: "Server is not configured" }, { status: 500 });

  const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return Response.json({ error: "Sign in first" }, { status: 401 });

  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: userData, error: userErr } = await admin.auth.getUser(token);
  if (userErr || !userData.user) return Response.json({ error: "Sign in again" }, { status: 401 });

  const { data: membership } = await admin
    .from("memberships")
    .select("shop_id, role, active")
    .eq("user_id", userData.user.id)
    .maybeSingle();
  if (!membership || !membership.active || membership.role !== "owner") {
    return Response.json({ error: "Only the shop owner can add staff" }, { status: 403 });
  }

  let body: { email?: string; password?: string; display_name?: string; role?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid request" }, { status: 400 });
  }
  const email = String(body.email ?? "").trim().toLowerCase();
  const password = String(body.password ?? "");
  const displayName = String(body.display_name ?? "").trim();
  const role = body.role === "owner" ? "owner" : "cashier";
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return Response.json({ error: "Enter a valid email" }, { status: 400 });
  if (password.length < 8) return Response.json({ error: "Password must be at least 8 characters" }, { status: 400 });
  if (displayName.length < 1 || displayName.length > 60) return Response.json({ error: "Enter a name (max 60 characters)" }, { status: 400 });

  const { data: created, error: createErr } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (createErr || !created.user) {
    return Response.json({ error: createErr?.message.includes("already") ? "That email already has a login" : "Could not create the login" }, { status: 400 });
  }
  const { error: memErr } = await admin
    .from("memberships")
    .insert({ shop_id: membership.shop_id, user_id: created.user.id, role, display_name: displayName });
  if (memErr) {
    await admin.auth.admin.deleteUser(created.user.id);
    return Response.json({ error: "Could not link the login to your shop" }, { status: 400 });
  }
  return Response.json({ user_id: created.user.id, display_name: displayName, role }, { status: 201 });
}
