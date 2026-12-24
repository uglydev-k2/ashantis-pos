import type { BasketLine, PaymentMethod } from "./types";

/**
 * The open basket and its payment step, persisted on the phone so the cashier can leave the app
 * (e.g. to check the MoMo wallet) and come back to exactly the same basket.
 * The checkout id is created once per basket and reused on every retry / double tap.
 */
export interface BasketState {
  version: 1;
  lines: BasketLine[];
  clientSaleId: string;
  /**
   * Set once a checkout was submitted with clientSaleId. If the cashier then edits the basket, a new id is
   * issued so the edited basket can never be mistaken for a replay of the earlier attempt.
   */
  attempted?: boolean;
  payment: {
    method: PaymentMethod | null;
    tenderedText: string;
    momoReference: string;
    /** MoMo requested from the customer; waiting for the cashier to see the money arrive. */
    momoWaitingSince: string | null;
    /** Book (credit) sale: the customer who will pay later. Missing in baskets saved before the credit book. */
    customerId?: string | null;
    /** The owner saw the credit-limit warning and chose to sell anyway. */
    overLimitOk?: boolean;
  };
  updatedAt: string;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const BASKET_KEY = "akpos.basket.v1";

export function emptyBasket(newId: () => string = () => crypto.randomUUID()): BasketState {
  return {
    version: 1,
    lines: [],
    clientSaleId: newId(),
    payment: { method: null, tenderedText: "", momoReference: "", momoWaitingSince: null, customerId: null, overLimitOk: false },
    updatedAt: new Date().toISOString(),
  };
}

export function loadBasket(storage: KeyValueStorage | null, newId?: () => string): BasketState {
  try {
    const raw = storage?.getItem(BASKET_KEY);
    if (raw) {
      const s = JSON.parse(raw) as BasketState;
      if (s.version === 1 && Array.isArray(s.lines) && typeof s.clientSaleId === "string") return s;
    }
  } catch {
    /* corrupt or unavailable storage: start fresh */
  }
  return emptyBasket(newId);
}

export function saveBasket(storage: KeyValueStorage | null, s: BasketState) {
  try {
    storage?.setItem(BASKET_KEY, JSON.stringify({ ...s, updatedAt: new Date().toISOString() }));
  } catch {
    /* storage full / private mode: basket still works in memory */
  }
}

/** Apply a change to the basket lines, rotating the checkout id if an earlier attempt used it. */
export function withLines(s: BasketState, lines: BasketState["lines"], newId: () => string = () => crypto.randomUUID()): BasketState {
  if (s.attempted) return { ...s, lines, clientSaleId: newId(), attempted: false };
  return { ...s, lines };
}
