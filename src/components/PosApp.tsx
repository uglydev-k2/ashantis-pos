"use client";
import { useEffect, useState } from "react";
import { PosProvider, usePos } from "./PosProvider";
import { Button, Field, Icon, Notice, inputClass, type IconName } from "./ui";
import { describeError, toPosError } from "@/lib/api";
import { supabaseConfigured } from "@/lib/supabase";
import { SellScreen } from "./SellScreen";
import { StockScreen } from "./StockScreen";
import { ReceiptsScreen } from "./ReceiptsScreen";
import { ShiftScreen } from "./ShiftScreen";
import { MoreScreen } from "./MoreScreen";
import { BasketProvider } from "./BasketProvider";

export type Tab = "sell" | "stock" | "receipts" | "shift" | "more";
const TAB_KEY = "akpos.tab";

export default function PosApp() {
  if (!supabaseConfigured()) return <NotConfigured />;
  return (
    <PosProvider>
      <Root />
    </PosProvider>
  );
}

/** Shown when the app was built without the Supabase settings, instead of crashing the build. */
function NotConfigured() {
  return (
    <main className="mx-auto max-w-md space-y-4 p-6">
      <Wordmark />
      <h1 className="text-2xl font-bold">This copy of the app is not connected to a database</h1>
      <Notice tone="warn">
        Set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY (or NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) for this deployment, then build it again.
      </Notice>
    </main>
  );
}

function Root() {
  const { phase, bootError } = usePos();
  useEffect(() => {
    if ("serviceWorker" in navigator && process.env.NODE_ENV === "production") {
      navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    }
  }, []);
  if (phase === "loading") {
    return (
      <main className="flex min-h-dvh items-center justify-center p-6" aria-busy="true">
        <p className="text-base font-semibold text-muted">Opening the till…</p>
      </main>
    );
  }
  if (phase === "signed_out") return <SignIn bootError={bootError} />;
  if (phase === "no_shop") return <CreateShop />;
  return (
    <BasketProvider>
      <Shell />
    </BasketProvider>
  );
}

function StatusLine() {
  const { online, counts, syncing, shop, practiceOffline, serverReachable } = usePos();
  const connected = online && serverReachable;
  let text: string;
  let tone: string;
  if (counts.conflicts > 0) {
    text = `${counts.conflicts} sale${counts.conflicts === 1 ? "" : "s"} need${counts.conflicts === 1 ? "s" : ""} attention · see Shift`;
    tone = "bg-danger text-paper";
  } else if (!connected) {
    text = counts.pending
      ? `Saved on this phone · ${counts.pending} sale${counts.pending === 1 ? "" : "s"} waiting to sync`
      : practiceOffline
        ? "Offline practice · sales save on this phone"
        : online
          ? "No connection to the server · sales save on this phone"
          : "Offline · sales save on this phone";
    tone = "bg-accent text-paper";
  } else if (counts.pending) {
    text = syncing ? `Uploading ${counts.pending} sale${counts.pending === 1 ? "" : "s"}…` : `Online · ${counts.pending} sale${counts.pending === 1 ? "" : "s"} waiting to sync`;
    tone = "bg-accent-soft text-accent";
  } else {
    text = "Online · all sales synced";
    tone = "bg-card text-ok";
  }
  return (
    <div className={`flex items-center justify-between gap-2 border-b border-line px-4 py-1.5 text-[13px] font-semibold ${tone}`} role="status" aria-live="polite">
      <span className="flex items-center gap-2">
        <span aria-hidden="true" className={`inline-block h-2 w-2 shrink-0 rounded-full ${connected ? "bg-current" : "border-2 border-current"}`} />
        {text}
      </span>
      <span className="hidden truncate opacity-80 sm:inline">{shop?.name}</span>
    </div>
  );
}

const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: "sell", label: "Sell", icon: "sell" },
  { id: "stock", label: "Stock", icon: "stock" },
  { id: "receipts", label: "Receipts", icon: "receipts" },
  { id: "shift", label: "Shift", icon: "shift" },
  { id: "more", label: "More", icon: "more" },
];

function Wordmark({ className = "w-44" }: { className?: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className={`block ${className}`}>
      {failed ? (
        <span className="font-display text-lg font-semibold leading-tight">Ashanti&apos;s Kitchenware</span>
      ) : (
        // Her own logo, served by her website and kept by the service worker for offline use.
        // eslint-disable-next-line @next/next/no-img-element
        <img src="https://ashantiskitchenware.com/logo.png?v=kitchenware" alt="Ashanti's Kitchenware" className="h-auto w-full" onError={() => setFailed(true)} />
      )}
    </span>
  );
}

function Shell() {
  const { shift, toasts, dismissToast, me, shop, counts } = usePos();
  const [tab, setTabState] = useState<Tab>(() => {
    try {
      const t = sessionStorage.getItem(TAB_KEY) as Tab | null;
      if (t && TABS.some((x) => x.id === t)) return t;
    } catch {
      /* ignore */
    }
    return "sell";
  });
  const setTab = (t: Tab) => {
    setTabState(t);
    try {
      sessionStorage.setItem(TAB_KEY, t);
    } catch {
      /* ignore */
    }
    window.scrollTo({ top: 0 });
  };

  return (
    <div className="flex min-h-dvh flex-col md:flex-row">
      {/* Side rail on wide screens */}
      <nav aria-label="Main" className="no-print sticky top-0 hidden h-dvh w-24 shrink-0 flex-col gap-1 border-r border-line bg-card p-2 md:flex">
        <Wordmark className="mb-4 w-full px-1 pt-3 text-center" />
        {TABS.map((t) => (
          <NavButton key={t.id} t={t} active={tab === t.id} onClick={() => setTab(t.id)} badge={t.id === "shift" ? counts.conflicts : 0} rail />
        ))}
      </nav>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="no-print sticky top-0 z-30 bg-paper">
          <div className="flex items-center justify-between gap-2 border-b border-line bg-paper px-4 py-2 md:hidden">
            <span className="truncate font-bold">{shop?.name ?? "Ashanti's Kitchenware"}</span>
            <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted">
              {me?.display_name} ·{" "}
              <span className={shift ? "font-semibold text-ok" : "font-semibold text-accent"}>{shift ? "shift open" : "no shift"}</span>
            </span>
          </div>
          <StatusLine />
        </header>

        <main className="flex-1 pb-24 md:pb-6">
          {tab === "sell" && <SellScreen goTo={setTab} />}
          {tab === "stock" && <StockScreen />}
          {tab === "receipts" && <ReceiptsScreen />}
          {tab === "shift" && <ShiftScreen />}
          {tab === "more" && <MoreScreen />}
        </main>

        {/* Bottom tabs on phones */}
        <nav aria-label="Main" className="no-print safe-bottom fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t border-line-strong bg-card md:hidden">
          {TABS.map((t) => (
            <NavButton key={t.id} t={t} active={tab === t.id} onClick={() => setTab(t.id)} badge={t.id === "shift" ? counts.conflicts : 0} />
          ))}
        </nav>
      </div>

      <div className="no-print pointer-events-none fixed inset-x-0 top-20 z-40 flex flex-col items-center gap-2 px-4 md:top-auto md:bottom-6" aria-live="polite">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`pointer-events-auto flex w-full max-w-md items-center justify-between gap-3 rounded-lg border-2 bg-card px-4 py-2.5 text-sm font-semibold text-ink shadow-[0_8px_24px_rgba(26,26,26,0.18)] ${
              t.tone === "danger" ? "border-danger" : t.tone === "info" ? "border-line-strong" : "border-ok"
            }`}
          >
            <span>{t.message}</span>
            {t.undo ? (
              <button
                type="button"
                className="min-h-10 rounded-md bg-ink px-3 font-bold text-paper"
                onClick={() => {
                  t.undo!();
                  dismissToast(t.id);
                }}
              >
                Undo
              </button>
            ) : (
              <button type="button" aria-label="Dismiss" className="flex min-h-10 items-center px-2 text-muted hover:text-ink" onClick={() => dismissToast(t.id)}>
                <Icon name="close" size={18} />
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function NavButton({ t, active, onClick, badge, rail }: { t: (typeof TABS)[number]; active: boolean; onClick: () => void; badge: number; rail?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={
        rail
          ? `relative flex min-h-16 flex-col items-center justify-center gap-1 rounded-lg text-sm font-semibold ${active ? "bg-brand-soft text-brand" : "text-muted hover:bg-ink/8 hover:text-ink"}`
          : `relative flex min-h-16 flex-col items-center justify-center gap-1 text-xs font-semibold ${active ? "text-brand" : "text-muted"}`
      }
    >
      {!rail && active && <span aria-hidden="true" className="absolute inset-x-4 top-0 h-0.5 bg-brand" />}
      <Icon name={t.icon} />
      <span>{t.label}</span>
      {badge > 0 && (
        <span className="tabular absolute right-3 top-1 rounded-full bg-danger px-1.5 text-xs font-bold text-paper" aria-label={`${badge} need attention`}>
          {badge}
        </span>
      )}
    </button>
  );
}

function SignIn({ bootError }: { bootError: string | null }) {
  const { signIn, signUp, networkOnline } = usePos();
  const [mode, setMode] = useState<"in" | "up">("in");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-6 p-6">
      <div>
        <Wordmark />
        <h1 className="mt-6 font-display text-3xl font-semibold leading-tight">{mode === "in" ? "Sign in to your shop" : "Create an owner account"}</h1>
        <p className="mt-2 text-muted">Sign in once with internet. After that, this device can keep selling when the network drops.</p>
      </div>
      {bootError && <Notice tone="danger">{bootError}</Notice>}
      {!networkOnline && <Notice tone="warn">This phone is offline. The first sign-in needs internet.</Notice>}
      <form
        className="flex flex-col gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            if (mode === "in") await signIn(email.trim(), password);
            else await signUp(email.trim(), password);
          } catch (err) {
            const pe = toPosError(err);
            setError(
              pe.code === "BAD_LOGIN"
                ? "Email or password is not correct."
                : pe.code === "SIGNUP_FAILED"
                  ? String(pe.detail.message)
                : pe.code === "OTHER_SHOP_PENDING"
                  ? String(pe.detail.message)
                  : describeError(pe),
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field label="Email">{(id) => <input id={id} className={inputClass} type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />}</Field>
        <Field label="Password" error={error}>
          {(id) => <input id={id} className={inputClass} type="password" autoComplete={mode === "in" ? "current-password" : "new-password"} minLength={mode === "up" ? 8 : undefined} value={password} onChange={(e) => setPassword(e.target.value)} required />}
        </Field>
        <Button type="submit" size="lg" disabled={busy}>
          {busy ? "Please wait…" : mode === "in" ? "Sign in" : "Create account"}
        </Button>
      </form>
      <p className="text-sm text-muted">
        {mode === "in" ? "Cashiers: ask the shop owner for your login. " : "Already have a login? "}
        <button type="button" className="min-h-11 font-bold text-brand underline" onClick={() => { setMode(mode === "in" ? "up" : "in"); setError(null); }}>
          {mode === "in" ? "Setting up a new shop? Create an owner account" : "Sign in instead"}
        </button>
      </p>
    </main>
  );
}

function CreateShop() {
  const { api, onShopCreated, signOut } = usePos();
  const [name, setName] = useState("Ashanti's Kitchenware");
  const [location, setLocation] = useState("108 Dansoman-Sakaman, Alui Mahama Street, Accra");
  const [owner, setOwner] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-5 p-6">
      <div>
        <Wordmark />
        <h1 className="mt-6 font-display text-3xl font-semibold">Set up your shop</h1>
      </div>
      <p className="text-muted">This account is not linked to a shop yet. Create one and you become its owner. If you are a cashier, ask your owner to add you instead.</p>
      <form
        className="flex flex-col gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await api.createShop(name, location, owner);
            await onShopCreated();
          } catch (err) {
            setError(describeError(toPosError(err)));
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field label="Shop name">{(id) => <input id={id} className={inputClass} value={name} onChange={(e) => setName(e.target.value)} required />}</Field>
        <Field label="Location">{(id) => <input id={id} className={inputClass} value={location} onChange={(e) => setLocation(e.target.value)} />}</Field>
        <Field label="Your name (shown on receipts)" error={error}>
          {(id) => <input id={id} className={inputClass} value={owner} onChange={(e) => setOwner(e.target.value)} required />}
        </Field>
        <Button type="submit" size="lg" disabled={busy}>
          Create shop
        </Button>
        <Button variant="ghost" onClick={() => void signOut()}>
          Sign out
        </Button>
      </form>
    </main>
  );
}
