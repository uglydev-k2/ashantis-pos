"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { addToBasket, basketItemCount, basketTotal, resolveLines, type ResolvedLine } from "@/lib/basket";
import { emptyBasket, loadBasket, saveBasket, withLines, type BasketState } from "@/lib/basketStore";
import type { PriceTier } from "@/lib/types";
import { usePos } from "./PosProvider";

interface BasketCtx {
  state: BasketState;
  resolved: ResolvedLine[];
  total: number;
  itemCount: number;
  add: (productId: string, unitId: string, tier: PriceTier) => string;
  setQty: (key: string, qty: number) => void;
  setTier: (key: string, tier: PriceTier, customPrice?: number) => void;
  remove: (key: string) => void;
  restore: (s: BasketState) => void;
  clear: () => void;
  setPayment: (p: Partial<BasketState["payment"]>) => void;
  markAttempted: () => void;
  /** Undo one tap: remove exactly one of this unit/tier (the line goes when it reaches zero). */
  undoAdd: (productId: string, unitId: string, tier: PriceTier) => void;
  /** Start a fresh basket with a new checkout id (after a completed sale). */
  finish: () => void;
}

const Ctx = createContext<BasketCtx | null>(null);
export const useBasket = () => {
  const v = useContext(Ctx);
  if (!v) throw new Error("useBasket outside BasketProvider");
  return v;
};

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function BasketProvider({ children }: { children: ReactNode }) {
  const { products } = usePos();
  const [state, setState] = useState<BasketState>(() => loadBasket(storage()));

  useEffect(() => saveBasket(storage(), state), [state]);

  const resolved = useMemo(() => resolveLines(state.lines, products), [state.lines, products]);

  const update = useCallback((fn: (s: BasketState) => BasketState) => setState((s) => fn(s)), []);

  const add = useCallback(
    (productId: string, unitId: string, tier: PriceTier) => {
      const key = crypto.randomUUID();
      update((s) => withLines(s, addToBasket(s.lines, productId, unitId, tier, key)));
      return key;
    },
    [update],
  );
  const setQty = useCallback(
    (key: string, qty: number) =>
      update((s) => withLines(s, qty <= 0 ? s.lines.filter((l) => l.key !== key) : s.lines.map((l) => (l.key === key ? { ...l, quantity: qty } : l)))),
    [update],
  );
  const setTier = useCallback(
    (key: string, tier: PriceTier, customPrice?: number) =>
      update((s) => withLines(s, s.lines.map((l) => (l.key === key ? { ...l, tier, customPrice: tier === "custom" ? customPrice : undefined } : l)))),
    [update],
  );
  const remove = useCallback((key: string) => update((s) => withLines(s, s.lines.filter((l) => l.key !== key))), [update]);
  const restore = useCallback((s: BasketState) => setState(s), []);
  // Clearing keeps the same checkout id only if nothing was ever submitted; a fresh id is always safe.
  const clear = useCallback(() => setState(emptyBasket()), []);
  const finish = useCallback(() => setState(emptyBasket()), []);
  const setPayment = useCallback((p: Partial<BasketState["payment"]>) => update((s) => ({ ...s, payment: { ...s.payment, ...p } })), [update]);

  const markAttempted = useCallback(() => update((s) => ({ ...s, attempted: true })), [update]);

  const undoAdd = useCallback(
    (productId: string, unitId: string, tier: PriceTier) =>
      update((s) => {
        const i = s.lines.findLastIndex((l) => l.productId === productId && l.unitId === unitId && l.tier === tier);
        if (i < 0) return s;
        const l = s.lines[i];
        return withLines(s, l.quantity > 1 ? s.lines.map((x, j) => (j === i ? { ...x, quantity: x.quantity - 1 } : x)) : s.lines.filter((_, j) => j !== i));
      }),
    [update],
  );

  const value: BasketCtx = {
    state, resolved, total: basketTotal(resolved), itemCount: basketItemCount(state.lines),
    add, setQty, setTier, remove, restore, clear, setPayment, finish, markAttempted, undoAdd,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
