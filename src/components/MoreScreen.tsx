"use client";
import { useCallback, useEffect, useState } from "react";
import { usePos } from "./PosProvider";
import { Badge, Button, Card, Field, Notice, Segmented, inputClass } from "./ui";
import { describeError, toPosError } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";
import { formatAccra } from "./ReceiptView";
import { CustomersScreen } from "./CustomersScreen";
import { formatGHS } from "@/lib/money";

interface Member {
  user_id: string;
  role: "owner" | "cashier";
  display_name: string;
  active: boolean;
}

export function MoreScreen() {
  const { me, shop, isOwner, customers } = usePos();
  const [view, setView] = useState<"main" | "customers">("main");
  if (view === "customers") return <CustomersScreen onBack={() => setView("main")} />;
  const owed = customers.reduce((s, c) => s + Math.max(0, c.balance), 0);
  const owing = customers.filter((c) => c.balance > 0).length;
  return (
    <div className="mx-auto max-w-3xl space-y-4 p-3 md:p-4">
      <h1 className="font-display text-3xl font-semibold">More</h1>
      <Card>
        <p className="font-bold">{me?.display_name}</p>
        <p className="text-muted">
          {me?.role === "owner" ? "Owner" : "Cashier"} · {shop?.name}
          {shop?.is_demo && (
            <>
              {" "}
              <Badge tone="warn">Demo shop</Badge>
            </>
          )}
        </p>
      </Card>
      <button
        type="button"
        onClick={() => setView("customers")}
        className="flex min-h-20 w-full items-center justify-between gap-3 rounded-lg border border-line-strong bg-card p-4 text-left hover:bg-raised"
      >
        <span>
          <span className="block text-lg font-bold">Customer book</span>
          <span className="text-sm text-muted">
            {customers.length === 0
              ? isOwner
                ? "Sell on book and keep track of who owes what"
                : "Take payments for goods bought on book"
              : `${owing} customer${owing === 1 ? "" : "s"} owe${owing === 1 ? "s" : ""} you`}
          </span>
        </span>
        <span className="tabular shrink-0 text-xl font-bold">{customers.length ? formatGHS(owed) : "›"}</span>
      </button>
      <PhoneCard />
      {isOwner && <ShopCard />}
      {isOwner && <WebsiteCard />}
      {isOwner && <StaffCard />}
      <SignOutCard />
    </div>
  );
}

function PhoneCard() {
  const { deviceId, practiceOffline, setPracticeOffline, dropNextReply, setDropNextReply, shop, networkOnline, catalogueSyncedAt, pullCatalogue, online, toast } = usePos();
  return (
    <Card className="space-y-3">
      <h2 className="text-lg font-bold">This phone</h2>
      <p className="text-sm text-muted">
        Phone ID {deviceId.slice(0, 8)} · network {networkOnline ? "available" : "not available"} · catalogue downloaded {formatAccra(catalogueSyncedAt)}
      </p>
      <Button
        variant="secondary"
        disabled={!online}
        onClick={async () => {
          if (await pullCatalogue()) toast("Catalogue, prices and stock updated");
        }}
      >
        Download latest prices &amp; stock
      </Button>
      <label className="flex min-h-12 items-center justify-between gap-3 rounded-lg border-2 border-line p-3 font-semibold">
        <span>
          Practise offline
          <span className="block text-sm font-normal text-muted">Behave as if there is no internet (for training and demos). Sales save on this phone.</span>
        </span>
        <input type="checkbox" role="switch" aria-label="Practise offline" className="h-7 w-7 shrink-0" checked={practiceOffline} onChange={(e) => setPracticeOffline(e.target.checked)} />
      </label>
      {shop?.is_demo && (
        <label className="flex min-h-12 items-center justify-between gap-3 rounded-lg border-2 border-dashed border-warn p-3 font-semibold">
          <span>
            Demo: lose the next server reply
            <span className="block text-sm font-normal text-muted">The next upload reaches the server but the phone pretends it never heard back. Retrying must not double-count.</span>
          </span>
          <input type="checkbox" role="switch" aria-label="Demo: lose the next server reply" className="h-7 w-7 shrink-0" checked={dropNextReply} onChange={(e) => setDropNextReply(e.target.checked)} />
        </label>
      )}
    </Card>
  );
}

function ShopCard() {
  const { shop, api, pullCatalogue, toast, online } = usePos();
  const [name, setName] = useState(shop?.name ?? "");
  const [location, setLocation] = useState(shop?.location ?? "");
  const [phone, setPhone] = useState(shop?.phone ?? "");
  const [wallet, setWallet] = useState(shop?.momo_wallet ?? "");
  const [error, setError] = useState<string | null>(null);
  return (
    <Card className="space-y-3">
      <h2 className="text-lg font-bold">Shop details</h2>
      <Field label="Shop name">{(id) => <input id={id} className={inputClass} value={name} onChange={(e) => setName(e.target.value)} />}</Field>
      <Field label="Location">{(id) => <input id={id} className={inputClass} value={location} onChange={(e) => setLocation(e.target.value)} />}</Field>
      <Field label="Shop phone">{(id) => <input id={id} className={inputClass} value={phone} onChange={(e) => setPhone(e.target.value)} />}</Field>
      <Field label="Shop MoMo wallet (shown to cashiers at payment)" error={error}>
        {(id) => <input id={id} className={inputClass} value={wallet} onChange={(e) => setWallet(e.target.value)} />}
      </Field>
      <Button
        disabled={!online}
        onClick={async () => {
          try {
            await api.updateShop(name, location, phone, wallet);
            await pullCatalogue();
            toast("Shop details saved");
          } catch (e) {
            setError(describeError(toPosError(e)));
          }
        }}
      >
        Save shop details
      </Button>
    </Card>
  );
}

function WebsiteCard() {
  const { api, online, toast } = usePos();
  const [status, setStatus] = useState<Awaited<ReturnType<typeof api.websiteLinkStatus>> | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const [ask, setAsk] = useState<"replace" | "off" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setStatus(await api.websiteLinkStatus());
    } catch (e) {
      setError(describeError(toPosError(e)));
    }
  }, [api]);
  useEffect(() => {
    if (!online) return;
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [online, load]);
  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setAsk(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(describeError(toPosError(e)));
    }
  };
  const create = () => run(async () => setKey((await api.createWebsiteKey()).key));
  return (
    <Card className="space-y-3">
      <h2 className="text-lg font-bold">Website stock</h2>
      <p className="text-sm text-muted">
        {!status
          ? online
            ? "Checking…"
            : "Connect to see the website link."
          : !status.linked
            ? "Not linked. The website still keeps its own stock figures."
            : status.last_used_at
              ? `Linked. The website last checked stock ${formatAccra(status.last_used_at)}.`
              : "Key created. The website has not used it yet, so stock is not shared yet."}
      </p>
      {!!status?.sold_twice?.length && (
        <Notice tone="danger">
          <p className="font-bold">Sold in the shop and online at the same time</p>
          <ul>
            {status.sold_twice.map((x) => (
              <li key={x.code}>
                {x.name} {x.code}: {x.quantity} too many. Restock it, or contact the online customer.
              </li>
            ))}
          </ul>
        </Notice>
      )}
      {!!status?.unmatched?.length && (
        <Notice tone="warn">
          <p className="font-bold">Not sharing stock yet</p>
          <p>These website codes do not match one product here: {status.unmatched.map((x) => `${x.code} (${x.problem})`).join(", ")}.</p>
        </Notice>
      )}
      {key && (
        <Notice>
          <p>Send this key privately to the website&apos;s developer. It is shown only once.</p>
          <p className="my-2 rounded border border-line bg-card p-2 font-mono text-sm break-all select-all">{key}</p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => navigator.clipboard.writeText(key).then(() => toast("Key copied"), () => toast("Could not copy. Select the key and copy it.", { tone: "danger" }))}
          >
            Copy key
          </Button>
        </Notice>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
      {status && !status.linked && (
        <Button disabled={!online} onClick={create}>
          Create link key
        </Button>
      )}
      {status?.linked && !ask && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" disabled={!online} onClick={() => setAsk("replace")}>
            Replace key
          </Button>
          <Button size="sm" variant="danger" disabled={!online} onClick={() => setAsk("off")}>
            Turn off link
          </Button>
        </div>
      )}
      {ask && (
        <Notice tone="warn">
          <p>The website stops seeing the till&apos;s stock straight away{ask === "replace" ? ", until its developer puts in the new key" : ""}.</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="danger"
              onClick={() =>
                ask === "replace"
                  ? create()
                  : run(async () => {
                      await api.removeWebsiteKey();
                      setKey(null);
                    })
              }
            >
              {ask === "replace" ? "Replace it" : "Turn it off"}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setAsk(null)}>
              Keep it
            </Button>
          </div>
        </Notice>
      )}
    </Card>
  );
}

function StaffCard() {
  const { api, online, me, toast } = usePos();
  const [members, setMembers] = useState<Member[]>([]);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<"cashier" | "owner">("cashier");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const { data } = await api.sb.from("memberships").select("user_id, role, display_name, active").order("role");
    setMembers((data as Member[]) ?? []);
  }, [api]);
  useEffect(() => {
    if (!online) return;
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [online, load]);

  return (
    <Card className="space-y-3">
      <h2 className="text-lg font-bold">Staff access</h2>
      <ul className="divide-y divide-line">
        {members.map((m) => (
          <li key={m.user_id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span>
              <strong>{m.display_name}</strong> <Badge tone={m.role === "owner" ? "brand" : "neutral"}>{m.role}</Badge> {!m.active && <Badge tone="danger">No access</Badge>}
            </span>
            {m.user_id !== me?.user_id && (
              <Button
                size="sm"
                variant={m.active ? "danger" : "secondary"}
                disabled={!online}
                onClick={async () => {
                  try {
                    await api.updateMember(m.user_id, m.role, !m.active, m.display_name);
                    await load();
                    toast(m.active ? `${m.display_name} can no longer sign in to this shop` : `${m.display_name} has access again`);
                  } catch (e) {
                    toast(describeError(toPosError(e)), { tone: "danger" });
                  }
                }}
              >
                {m.active ? "Remove access" : "Restore access"}
              </Button>
            )}
          </li>
        ))}
      </ul>
      <form
        className="space-y-3 rounded-lg border border-line p-3"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            const { data } = await getSupabase().auth.getSession();
            const res = await fetch("/api/staff", {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session?.access_token ?? ""}` },
              body: JSON.stringify({ display_name: name, email, password, role }),
            });
            const body = await res.json();
            if (!res.ok) throw new Error(body.error ?? "Could not add staff");
            setName("");
            setEmail("");
            setPassword("");
            await load();
            toast(`${body.display_name} added. Share the email and password with them in person.`);
          } catch (err) {
            setError((err as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <h3 className="font-bold">Add a staff login</h3>
        <Field label="Name shown on sales">{(id) => <input id={id} className={inputClass} value={name} onChange={(e) => setName(e.target.value)} required />}</Field>
        <Field label="Email (used to sign in)">{(id) => <input id={id} type="email" className={inputClass} value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="off" />}</Field>
        <Field label="Temporary password (8+ characters)">
          {(id) => <input id={id} type="text" className={inputClass} value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} autoComplete="new-password" />}
        </Field>
        <Segmented label="Role" value={role} onChange={setRole} options={[{ value: "cashier", label: "Cashier" }, { value: "owner", label: "Owner" }]} />
        <p className="text-sm text-muted">Cashiers can sell, look up sales and submit the closing count. They cannot change prices, stock, staff or reverse sales.</p>
        {error && <Notice tone="danger">{error}</Notice>}
        <Button type="submit" disabled={busy || !online}>
          Add staff
        </Button>
      </form>
    </Card>
  );
}

function SignOutCard() {
  const { signOut, counts } = usePos();
  const [error, setError] = useState<string | null>(null);
  const blocked = counts.pending + counts.conflicts > 0;
  return (
    <Card className="space-y-2">
      {blocked && <Notice tone="warn">Sign-out is blocked while {counts.pending + counts.conflicts} sale(s) on this phone are not on the server.</Notice>}
      {error && <Notice tone="danger">{error}</Notice>}
      <Button
        variant="secondary"
        className="w-full"
        disabled={blocked}
        onClick={async () => {
          try {
            await signOut();
          } catch (e) {
            setError(describeError(toPosError(e)));
          }
        }}
      >
        Sign out of this phone
      </Button>
    </Card>
  );
}
