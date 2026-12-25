import type { SupabaseClient } from "@supabase/supabase-js";
import type { Catalogue, Customer, CustomerPaymentResult, CustomerStatement, MoneyMethod, Receipt, SalePayload, ShiftTotals, Shift } from "./types";
import { formatGHS } from "./money";
import { plural } from "./units";

/** A failure from the POS server. `network` means we never got an answer and the outcome is unknown. */
export class PosError extends Error {
  constructor(
    public code: string,
    public detail: Record<string, unknown> = {},
    public network = false,
  ) {
    super(code);
    this.name = "PosError";
  }
}

const NETWORK_HINTS = ["Failed to fetch", "NetworkError", "Load failed", "fetch failed", "network", "ECONNREFUSED", "timeout", "aborted"];

export function toPosError(err: unknown): PosError {
  if (err instanceof PosError) return err;
  const e = err as { message?: string; details?: string; code?: string; name?: string } | null;
  const message = e?.message ?? String(err);
  if (e?.code === "P0001") {
    let detail: Record<string, unknown> = {};
    try {
      detail = e.details ? JSON.parse(e.details) : {};
    } catch {
      detail = { raw: e.details };
    }
    return new PosError(message, detail);
  }
  if (e?.code === "42501") return new PosError("PERMISSION_DENIED", { message });
  if (!e?.code && NETWORK_HINTS.some((h) => message.toLowerCase().includes(h.toLowerCase()))) {
    return new PosError("NETWORK", { message }, true);
  }
  if (e?.name === "AbortError" || e?.name === "TimeoutError") return new PosError("NETWORK", { message }, true);
  if (e?.code === "PGRST301" || /JWT/i.test(message)) return new PosError("SESSION_EXPIRED", { message });
  return new PosError(e?.code ? `DB_${e.code}` : "UNKNOWN", { message });
}

type Item = { name?: string; available?: number; requested?: number; base_unit?: string; unit?: string; recorded?: number; current?: number | null; type?: string; tier?: string };

/** Plain-language message for the cashier. */
export function describeError(err: PosError): string {
  const items = (err.detail.items as Item[] | undefined) ?? [];
  switch (err.code) {
    case "NETWORK":
      return "No answer from the server. Check the connection.";
    case "INSUFFICIENT_STOCK":
      return items
        .map((i) => `Not enough ${i.name}: ${i.available} ${plural(i.base_unit ?? "unit", i.available ?? 0)} in stock, basket needs ${i.requested}.`)
        .join(" ");
    case "CATALOGUE_CHANGED":
      return (
        "The catalogue changed since this phone last synced. " +
        items
          .map((i) =>
            i.type === "price"
              ? `${i.name} (${i.unit}, ${i.tier}) this sale says ${formatGHS(i.recorded)}, now ${i.current == null ? "no price" : formatGHS(i.current)}.`
              : i.type === "conversion"
                ? `${i.name} ${i.unit} this sale counts ${i.recorded}, catalogue now ${i.current}.`
                : `${i.name} (${i.unit}) is no longer sold.`,
          )
          .join(" ")
      );
    case "INSUFFICIENT_PAYMENT":
      return `Cash tendered is less than the total ${formatGHS(err.detail.total as number)}.`;
    case "MOMO_NOT_CONFIRMED":
      return "Confirm the MoMo money has arrived in the shop wallet first.";
    case "EMPTY_BASKET":
      return "The basket is empty.";
    case "SHIFT_NOT_OPEN":
      return "No shift is open. Open a shift before selling.";
    case "SHIFT_ALREADY_OPEN":
      return "A shift is already open for this shop.";
    case "WRONG_DEVICE":
      return "This shift is held by another phone. Only one checkout phone can sell per shop.";
    case "OWNER_ONLY":
      return "Only the owner can do this.";
    case "PRICE_OVERRIDE_NOT_ALLOWED":
      return "Only the owner can set a custom price.";
    case "ALREADY_REVERSED":
      return "This sale has already been reversed.";
    case "REASON_REQUIRED":
      return "Please give a reason (at least 3 characters).";
    case "PENDING_SALES":
      return "Sales on this phone still need to sync before the shift can close.";
    case "CASH_REFUND_NEEDS_OPEN_SHIFT":
      return "Open a shift first: cash refunds come out of the drawer.";
    case "INVALID_REFUND":
      return `Refund cannot exceed the sale total ${formatGHS(err.detail.max as number)}.`;
    case "NOT_SIGNED_IN":
    case "SESSION_EXPIRED":
      return "Your sign-in has expired. Sign in again.";
    case "NO_SHOP_ACCESS":
      return "This account has no active access to a shop.";
    case "PERMISSION_DENIED":
      return "You do not have permission for that.";
    case "LOCAL_DUPLICATE":
      return "That sale is already saved on this phone.";
    case "OVER_CREDIT_LIMIT":
      return `${err.detail.name} owes ${formatGHS(err.detail.balance as number)}. This sale would take them over their ${formatGHS(err.detail.limit as number)} limit. Tick \"Sell anyway\" to go ahead.`;
    case "CUSTOMER_REQUIRED":
      return "Choose the customer this sale is for.";
    case "CUSTOMER_NOT_FOUND":
      return "That customer is not in this shop's book.";
    case "CUSTOMER_INACTIVE":
      return `Selling on book to ${err.detail.name ?? "this customer"} has been stopped.`;
    case "PAYMENT_EXCEEDS_BALANCE":
      return `${err.detail.name} only owes ${formatGHS(err.detail.balance as number)}.`;
    case "CREDIT_SALE_NO_REFUND":
      return "This was a book sale, so no money was taken. Reversing it clears the debt; there is nothing to refund.";
    case "PHONE_IN_USE":
      return `That phone number already belongs to ${err.detail.name}.`;
    case "INVALID_PHONE":
      return "Enter a phone number like 024 412 3456.";
    case "NAME_REQUIRED":
      return "Enter the customer's name.";
    case "INVALID_AMOUNT":
      return "Enter an amount above zero.";
    default:
      return `Something went wrong (${err.code}).`;
  }
}

export async function withTimeout<T>(p: PromiseLike<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => {
    t = setTimeout(() => rej(new PosError("NETWORK", { message: "timeout" }, true)), ms);
  });
  try {
    return await Promise.race([Promise.resolve(p), timeout]);
  } finally {
    clearTimeout(t);
  }
}

/** Typed wrapper over the Postgres functions. Works with any authenticated supabase client. */
export class PosApi {
  constructor(
    public sb: SupabaseClient,
    public timeoutMs = 12000,
  ) {}

  async rpc<T>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
    let res;
    try {
      res = await withTimeout(this.sb.rpc(fn, args), this.timeoutMs);
    } catch (e) {
      throw toPosError(e);
    }
    if (res.error) throw toPosError(res.error);
    return res.data as T;
  }

  getCatalogue() {
    return this.rpc<Catalogue>("get_catalogue");
  }
  createShop(name: string, location: string, displayName: string) {
    return this.rpc<{ shop_id: string }>("create_shop", { p_name: name, p_location: location, p_display_name: displayName });
  }
  saveProduct(p: unknown) {
    return this.rpc<{ product_id: string }>("save_product", { p });
  }
  setArchived(productId: string, archived: boolean) {
    return this.rpc<void>("set_product_archived", { p_product_id: productId, p_archived: archived });
  }
  updateShop(name: string, location: string, phone: string, momoWallet: string) {
    return this.rpc<void>("update_shop", { p_name: name, p_location: location, p_phone: phone, p_momo_wallet: momoWallet });
  }
  receiveStock(clientId: string, productId: string, unitId: string, unitQty: number, kind: "opening" | "delivery" = "delivery", note?: string) {
    return this.rpc<{ added: number; balance: number }>("receive_stock", {
      p_client_id: clientId, p_product_id: productId, p_unit_id: unitId, p_unit_qty: unitQty, p_kind: kind, p_note: note ?? null,
    });
  }
  adjustStock(clientId: string, productId: string, kind: "damage" | "count_correction", qty: number, reason: string) {
    return this.rpc<{ delta: number; balance: number }>("adjust_stock", {
      p_client_id: clientId, p_product_id: productId, p_kind: kind, p_qty: qty, p_reason: reason,
    });
  }
  openShift(clientId: string, openingFloat: number, deviceId: string) {
    return this.rpc<Shift>("open_shift", { p_client_id: clientId, p_opening_float: openingFloat, p_device_id: deviceId });
  }
  moveShiftToDevice(shiftId: string, deviceId: string) {
    return this.rpc<void>("move_shift_to_device", { p_shift_id: shiftId, p_device_id: deviceId });
  }
  cashMovement(clientId: string, shiftId: string, kind: "in" | "out", amount: number, reason: string) {
    return this.rpc<unknown>("record_cash_movement", {
      p_client_id: clientId, p_shift_id: shiftId, p_kind: kind, p_amount: amount, p_reason: reason,
    });
  }
  shiftSummary(shiftId: string) {
    return this.rpc<ShiftTotals>("shift_summary", { p_shift_id: shiftId });
  }
  closeShift(shiftId: string, counted: number, pendingOnDevice: number, note?: string) {
    return this.rpc<ShiftTotals>("close_shift", {
      p_shift_id: shiftId, p_counted_cash: counted, p_pending_on_device: pendingOnDevice, p_note: note ?? null,
    });
  }
  completeSale(p: SalePayload) {
    return this.rpc<Receipt>("complete_sale", { p });
  }
  getReceipt(saleId: string) {
    return this.rpc<Receipt>("get_receipt", { p_sale_id: saleId });
  }
  reverseSale(args: {
    clientId: string; saleId: string; kind: "duplicate" | "return"; reason: string;
    refundAmount?: number; refundMethod?: "cash" | "momo" | null; goodsReturned?: boolean;
  }) {
    return this.rpc<Receipt>("reverse_sale", {
      p_client_id: args.clientId, p_sale_id: args.saleId, p_kind: args.kind, p_reason: args.reason,
      p_refund_amount: args.refundAmount ?? 0, p_refund_method: args.refundMethod ?? null, p_goods_returned: args.goodsReturned ?? true,
    });
  }
  listCustomers() {
    return this.rpc<Customer[]>("list_customers");
  }
  saveCustomer(p: { client_id?: string; id?: string; name: string; phone?: string | null; credit_limit?: number; note?: string | null; active?: boolean }) {
    return this.rpc<Customer & { replayed: boolean }>("save_customer", { p });
  }
  customerStatement(customerId: string) {
    return this.rpc<CustomerStatement>("customer_statement", { p_customer_id: customerId });
  }
  recordCustomerPayment(clientId: string, customerId: string, method: MoneyMethod, amount: number, momoReference?: string) {
    return this.rpc<CustomerPaymentResult>("record_customer_payment", {
      p_client_id: clientId, p_customer_id: customerId, p_method: method, p_amount: amount, p_momo_reference: momoReference ?? null,
    });
  }
  websiteLinkStatus() {
    return this.rpc<{ linked: boolean; created_at?: string; last_used_at?: string | null; unmatched?: { code: string; problem: string }[]; sold_twice?: { code: string; name: string; quantity: number }[] }>("website_link_status");
  }
  createWebsiteKey() {
    return this.rpc<{ key: string }>("create_website_key");
  }
  removeWebsiteKey() {
    return this.rpc<void>("remove_website_key");
  }
  updateMember(userId: string, role: "owner" | "cashier", active: boolean, displayName: string) {
    return this.rpc<void>("update_member", { p_user_id: userId, p_role: role, p_active: active, p_display_name: displayName });
  }
}
