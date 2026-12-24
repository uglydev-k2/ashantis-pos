"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PosApi, PosError, describeError, toPosError } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";
import {
  clearLocalSession, getCustomers, getDeviceId, getOpenShift, getProducts, kvGet, kvSet, outboxCounts, openPosDb, saveCatalogue,
  type PosDatabase, type Profile,
} from "@/lib/offline/db";
import { syncOutbox, type SyncResult } from "@/lib/offline/sync";
import { BASKET_KEY } from "@/lib/basketStore";
import type { Customer, Me, Product, Shift, Shop } from "@/lib/types";

export type Phase = "loading" | "signed_out" | "no_shop" | "app";

interface Toast {
  id: number;
  message: string;
  tone: "ok" | "danger" | "info";
  undo?: () => void;
}

interface PosContextValue {
  phase: Phase;
  db: PosDatabase | null;
  api: PosApi;
  deviceId: string;
  profile: Profile | null;
  me: Me | null;
  shop: Shop | null;
  isOwner: boolean;
  products: Product[];
  /** The credit book as this phone knows it (balances include book sales still queued here). */
  customers: Customer[];
  shift: Shift | null;
  counts: { pending: number; conflicts: number };
  /** Effective connectivity: browser online AND offline practice switched off. */
  online: boolean;
  networkOnline: boolean;
  /** false after the last request to the server got no answer (e.g. Wi-Fi up but no internet). */
  serverReachable: boolean;
  noteReachable: (ok: boolean) => void;
  practiceOffline: boolean;
  setPracticeOffline: (v: boolean) => void;
  dropNextReply: boolean;
  setDropNextReply: (v: boolean) => void;
  syncing: boolean;
  syncMessage: string | null;
  catalogueSyncedAt: string | null;
  bootError: string | null;
  refreshLocal: () => Promise<void>;
  pullCatalogue: () => Promise<boolean>;
  syncNow: (manual?: boolean) => Promise<SyncResult | null>;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  onShopCreated: () => Promise<void>;
  toast: (message: string, opts?: { tone?: Toast["tone"]; undo?: () => void }) => void;
  toasts: Toast[];
  dismissToast: (id: number) => void;
}

const Ctx = createContext<PosContextValue | null>(null);

export function usePos() {
  const v = useContext(Ctx);
  if (!v) throw new Error("usePos outside PosProvider");
  return v;
}

const PRACTICE_KEY = "akpos.practiceOffline";

function readFlag(key: string) {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function PosProvider({ children }: { children: ReactNode }) {
  const api = useMemo(() => new PosApi(getSupabase(), 8000), []);
  const [phase, setPhase] = useState<Phase>("loading");
  const [db, setDb] = useState<PosDatabase | null>(null);
  const [deviceId, setDeviceId] = useState("");
  const [profile, setProfile] = useState<Profile | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [shift, setShift] = useState<Shift | null>(null);
  const [counts, setCounts] = useState({ pending: 0, conflicts: 0 });
  const [networkOnline, setNetworkOnline] = useState(true);
  const [serverReachable, setServerReachable] = useState(true);
  const noteReachable = useCallback((ok: boolean) => setServerReachable(ok), []);
  const [practiceOffline, setPracticeOfflineState] = useState(false);
  const [dropNextReply, setDropNextReplyState] = useState(false);
  const dropRef = useRef(false);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [catalogueSyncedAt, setCatalogueSyncedAt] = useState<string | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const online = networkOnline && !practiceOffline;
  const onlineRef = useRef(online);
  useEffect(() => {
    onlineRef.current = online;
  }, [online]);

  const toast = useCallback((message: string, opts: { tone?: Toast["tone"]; undo?: () => void } = {}) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-1), { id, message, tone: opts.tone ?? "ok", undo: opts.undo }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), opts.undo ? 6000 : 4000);
  }, []);
  const dismissToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);

  const refreshLocal = useCallback(async () => {
    if (!db) return;
    const [p, s, c, meta, prof, cust] = await Promise.all([
      getProducts(db),
      getOpenShift(db),
      outboxCounts(db),
      kvGet<{ synced_at: string }>(db, "catalogue_meta"),
      kvGet<Profile>(db, "profile"),
      getCustomers(db),
    ]);
    setProducts(p);
    setCustomers(cust);
    setShift(s);
    setCounts(c);
    setCatalogueSyncedAt(meta?.synced_at ?? null);
    if (prof) setProfile(prof);
  }, [db]);

  /** Download catalogue, stock and shift. Returns false when offline or unreachable. */
  const pullWith = useCallback(
    async (database: PosDatabase, email?: string): Promise<boolean> => {
      const cat = await api.getCatalogue();
      const existing = await kvGet<Profile>(database, "profile");
      await saveCatalogue(database, cat, email ?? existing?.email ?? "");
      return true;
    },
    [api],
  );

  const pullCatalogue = useCallback(async () => {
    if (!db || !onlineRef.current) return false;
    try {
      await pullWith(db);
      setServerReachable(true);
      await refreshLocal();
      return true;
    } catch (e) {
      const err = toPosError(e);
      if (err.network) setServerReachable(false);
      else setSyncMessage(describeError(err));
      return false;
    }
  }, [db, pullWith, refreshLocal]);

  const syncNow = useCallback(
    async (manual = false) => {
      if (!db) return null;
      if (!onlineRef.current) {
        if (manual) setSyncMessage("Offline: sales stay saved on this phone and upload when you reconnect.");
        return null;
      }
      setSyncing(true);
      try {
        const r = await syncOutbox(db, api, {
          includeConflicts: manual,
          dropResponse: () => {
            if (dropRef.current) {
              dropRef.current = false;
              setDropNextReplyState(false);
              return true;
            }
            return false;
          },
        });
        setServerReachable(!r.networkFailed);
        if (r.synced || r.conflicts || r.networkFailed || r.authFailed || manual) {
          const parts: string[] = [];
          if (r.synced) parts.push(`${r.synced} sale${r.synced === 1 ? "" : "s"} uploaded${r.replayed ? ` (${r.replayed} already on the server, not counted twice)` : ""}`);
          if (r.conflicts) parts.push(`${r.conflicts} need${r.conflicts === 1 ? "s" : ""} attention`);
          if (r.networkFailed) parts.push("no answer from the server, will retry");
          if (r.authFailed) parts.push("sign in again to upload");
          if (!parts.length) parts.push(r.remaining ? `${r.remaining} still waiting` : "All sales are on the server");
          setSyncMessage(parts.join(" · "));
        }
        if (r.synced === 0 && manual && !r.networkFailed) await pullWith(db).catch(() => undefined);
        await refreshLocal();
        return r;
      } finally {
        setSyncing(false);
      }
    },
    [db, api, refreshLocal, pullWith],
  );

  // Boot: open the on-phone database and decide which screen to show — without needing the network.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const database = await openPosDb();
        const id = await getDeviceId(database);
        const prof = await kvGet<Profile>(database, "profile");
        if (cancelled) return;
        setPracticeOfflineState(readFlag(PRACTICE_KEY));
        setNetworkOnline(typeof navigator === "undefined" ? true : navigator.onLine);
        setDb(database);
        setDeviceId(id);
        if (prof) {
          setProfile(prof);
          setPhase("app");
          return;
        }
        let session = null;
        try {
          session = (await getSupabase().auth.getSession()).data.session;
        } catch {
          session = null;
        }
        if (!session) {
          setPhase("signed_out");
          return;
        }
        try {
          await pullWith(database, session.user.email ?? "");
          setProfile((await kvGet<Profile>(database, "profile")) ?? null);
          setPhase("app");
        } catch (e) {
          const err = toPosError(e);
          setPhase(err.code === "NO_SHOP_ACCESS" ? "no_shop" : "signed_out");
        }
      } catch (e) {
        setBootError(`This phone's storage could not be opened: ${(e as Error).message}`);
        setPhase("signed_out");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pullWith]);

  // Load local data whenever the database becomes available.
  useEffect(() => {
    if (!db || phase !== "app") return;
    const t = setTimeout(() => void refreshLocal(), 0);
    return () => clearTimeout(t);
  }, [db, phase, refreshLocal]);

  // Connectivity events.
  useEffect(() => {
    const on = () => setNetworkOnline(true);
    const off = () => setNetworkOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);

  // When we (re)gain connectivity: upload first, then refresh the catalogue.
  useEffect(() => {
    if (phase !== "app" || !db || !online) return;
    let stop = false;
    (async () => {
      await syncNow(false);
      if (!stop) await pullCatalogue();
    })();
    return () => {
      stop = true;
    };
  }, [phase, db, online, syncNow, pullCatalogue]);

  // Background retry while sales are waiting.
  useEffect(() => {
    if (phase !== "app" || !online || (counts.pending === 0 && serverReachable)) return;
    const t = setInterval(() => void (counts.pending ? syncNow(false) : pullCatalogue()), 20000);
    return () => clearInterval(t);
  }, [phase, online, counts.pending, serverReachable, syncNow, pullCatalogue]);

  // Website orders change the stock while the till is just sitting open, so keep its figures fresh.
  useEffect(() => {
    if (phase !== "app" || !online || !serverReachable || counts.pending > 0) return;
    const pull = () => {
      if (document.visibilityState === "visible") void pullCatalogue();
    };
    const t = setInterval(pull, 30000);
    document.addEventListener("visibilitychange", pull);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", pull);
    };
  }, [phase, online, counts.pending, serverReachable, pullCatalogue]);

  const setPracticeOffline = useCallback((v: boolean) => {
    try {
      localStorage.setItem(PRACTICE_KEY, v ? "1" : "0");
    } catch {
      /* ignore */
    }
    setPracticeOfflineState(v);
  }, []);

  const setDropNextReply = useCallback((v: boolean) => {
    dropRef.current = v;
    setDropNextReplyState(v);
  }, []);

  const signIn = useCallback(
    async (email: string, password: string) => {
      if (!db) throw new PosError("UNKNOWN", { message: "storage not ready" });
      const { error } = await getSupabase().auth.signInWithPassword({ email, password });
      if (error) {
        if (error.code === "email_not_confirmed" || /not confirmed/i.test(error.message))
          throw new PosError("SIGNUP_FAILED", { message: "Confirm your email first: open the link we sent you, then sign in." });
        throw new PosError(error.message.includes("fetch") ? "NETWORK" : "BAD_LOGIN", { message: error.message }, error.message.includes("fetch"));
      }
      let cat;
      try {
        cat = await api.getCatalogue();
      } catch (e) {
        const err = toPosError(e);
        if (err.code === "NO_SHOP_ACCESS") {
          setPhase("no_shop");
          return;
        }
        throw err;
      }
      const prev = await kvGet<Profile>(db, "profile");
      const c = await outboxCounts(db);
      if (prev && prev.shop.id !== cat.shop.id) {
        if (c.pending + c.conflicts > 0) {
          await getSupabase().auth.signOut();
          throw new PosError("OTHER_SHOP_PENDING", { message: `This phone still holds unsent sales for ${prev.shop.name}.` });
        }
        await clearLocalSession(db);
      }
      await saveCatalogue(db, cat, email);
      setProfile((await kvGet<Profile>(db, "profile")) ?? null);
      setPhase("app");
    },
    [db, api],
  );

  /** New shop owner: create a login, then the app asks for shop details (create_shop). */
  const signUp = useCallback(async (email: string, password: string) => {
    const { data, error } = await getSupabase().auth.signUp({ email, password });
    if (error) throw new PosError("SIGNUP_FAILED", { message: error.message });
    if (!data.session) throw new PosError("SIGNUP_FAILED", { message: "Account created. Confirm your email, then sign in." });
    setPhase("no_shop");
  }, []);

  const signOut = useCallback(async () => {
    if (!db) return;
    const c = await outboxCounts(db);
    if (c.pending + c.conflicts > 0) {
      throw new PosError("PENDING_SALES", { pending: c.pending + c.conflicts });
    }
    try {
      await getSupabase().auth.signOut();
    } catch {
      /* offline: local sign-out still proceeds */
    }
    await clearLocalSession(db);
    await kvSet(db, "profile", null);
    try {
      localStorage.removeItem(BASKET_KEY);
    } catch {
      /* ignore */
    }
    setProfile(null);
    setProducts([]);
    setCustomers([]);
    setShift(null);
    setPhase("signed_out");
  }, [db]);

  const onShopCreated = useCallback(async () => {
    if (!db) return;
    const { data } = await getSupabase().auth.getSession();
    await pullWith(db, data.session?.user.email ?? "");
    setProfile((await kvGet<Profile>(db, "profile")) ?? null);
    setPhase("app");
  }, [db, pullWith]);

  const value: PosContextValue = {
    phase, db, api, deviceId, profile, me: profile?.me ?? null, shop: profile?.shop ?? null,
    isOwner: profile?.me.role === "owner", products, customers, shift, counts, online, networkOnline, serverReachable, noteReachable, practiceOffline,
    setPracticeOffline, dropNextReply, setDropNextReply, syncing, syncMessage, catalogueSyncedAt, bootError,
    refreshLocal, pullCatalogue, syncNow, signIn, signUp, signOut, onShopCreated, toast, toasts, dismissToast,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
