import { PosError, toPosError, type PosApi } from "./api";
import { basketTotal, findShortages, receiptCodeFor, toPayloadLines, type ResolvedLine } from "./basket";
import type { Customer, Me, PaymentMethod, Receipt, SalePayload, Shift, Shop } from "./types";
import { recordServerSale, saveOfflineSale, type PosDatabase } from "./offline/db";

export interface CheckoutInput {
  clientSaleId: string;
  resolved: ResolvedLine[];
  payment: {
    method: PaymentMethod;
    tendered?: number;
    momoConfirmed?: boolean;
    momoReference?: string;
    /** credit: the customer, as the phone knows them (balance includes book sales still queued here). */
    customer?: Customer | null;
    overLimitOk?: boolean;
  };
  shift: Shift | null;
  deviceId: string;
  me: Me;
  shop: Shop;
  /** false = the phone believes it is offline (or offline practice is on): go straight to the local queue. */
  online: boolean;
  now?: Date;
}

export interface CheckoutResult {
  receipt: Receipt;
  savedOffline: boolean;
}

function accraDate(d: Date, tz: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz || "Africa/Accra", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

export function buildPayload(input: CheckoutInput, origin: "online" | "offline"): SalePayload {
  return {
    client_sale_id: input.clientSaleId,
    receipt_code: receiptCodeFor(input.clientSaleId),
    shift_id: input.shift!.id,
    device_id: input.deviceId,
    origin,
    sold_at: (input.now ?? new Date()).toISOString(),
    cashier_id: input.me.user_id,
    payment:
      input.payment.method === "cash"
        ? { method: "cash", tendered: input.payment.tendered }
        : input.payment.method === "credit"
          ? {
              method: "credit",
              customer_id: input.payment.customer?.id,
              // Saved on the phone, the owner already decided with the balance the phone knew: never bounce it later.
              over_limit_ok: origin === "offline" ? true : !!input.payment.overLimitOk,
            }
          : { method: "momo", momo_confirmed: input.payment.momoConfirmed, momo_reference: input.payment.momoReference || undefined },
    lines: toPayloadLines(input.resolved),
  };
}

/** Receipt as the phone will show it before the server answers. Prices are the ones the cashier saw. */
export function localReceipt(input: CheckoutInput, payload: SalePayload): Receipt {
  const total = basketTotal(input.resolved);
  const soldAt = new Date(payload.sold_at);
  return {
    id: null,
    client_sale_id: payload.client_sale_id,
    receipt_no: null,
    receipt_code: payload.receipt_code,
    shop_id: input.shop.id,
    shop_name: input.shop.name,
    shift_id: payload.shift_id,
    cashier_id: input.me.user_id,
    cashier_name: input.me.display_name,
    sold_at: payload.sold_at,
    business_date: accraDate(soldAt, input.shop.timezone),
    payment_method: input.payment.method,
    total,
    status: "completed",
    origin: "offline",
    payment: {
      method: input.payment.method,
      amount: total,
      tendered: input.payment.method === "cash" ? (input.payment.tendered ?? null) : null,
      change_given: input.payment.method === "cash" ? (input.payment.tendered ?? 0) - total : null,
      momo_reference: input.payment.method === "momo" ? (input.payment.momoReference || null) : null,
    },
    customer:
      input.payment.method === "credit" && input.payment.customer
        ? {
            id: input.payment.customer.id,
            name: input.payment.customer.name,
            phone: input.payment.customer.phone,
            balance: input.payment.customer.balance + total,
            credit_limit: input.payment.customer.credit_limit,
          }
        : null,
    lines: input.resolved.map((r, i) => ({
      line_no: i + 1,
      product_id: r.product.id,
      unit_id: r.unit.id,
      product_name: r.product.name,
      variant: r.product.variant,
      base_unit: r.product.base_unit,
      unit_name: r.unit.name,
      unit_base_qty: r.unit.base_qty,
      quantity: r.line.quantity,
      price_tier: r.line.tier,
      unit_price: r.unitPrice!,
      line_total: r.lineTotal,
      base_qty_total: r.baseQty,
    })),
    reversal: null,
  };
}

/** Checks the phone can make before anything is saved anywhere. */
export function validateCheckout(input: CheckoutInput) {
  if (!input.shift || input.shift.status !== "open") throw new PosError("SHIFT_NOT_OPEN");
  if (input.shift.device_id !== input.deviceId) throw new PosError("WRONG_DEVICE");
  if (input.resolved.length === 0) throw new PosError("EMPTY_BASKET");
  if (input.resolved.some((r) => r.unitPrice === null)) throw new PosError("INVALID_PRICE");
  const short = findShortages(input.resolved);
  if (short.length) throw new PosError("INSUFFICIENT_STOCK", { items: short });
  const total = basketTotal(input.resolved);
  if (input.payment.method === "cash" && (input.payment.tendered ?? -1) < total) {
    throw new PosError("INSUFFICIENT_PAYMENT", { total, tendered: input.payment.tendered });
  }
  if (input.payment.method === "momo" && !input.payment.momoConfirmed) throw new PosError("MOMO_NOT_CONFIRMED");
  if (input.payment.method === "credit") {
    if (input.me.role !== "owner") throw new PosError("OWNER_ONLY", { message: "Only the owner can sell on book" });
    const c = input.payment.customer;
    if (!c) throw new PosError("CUSTOMER_REQUIRED");
    if (!c.active) throw new PosError("CUSTOMER_INACTIVE", { name: c.name });
    if (c.balance + total > c.credit_limit && !input.payment.overLimitOk) {
      throw new PosError("OVER_CREDIT_LIMIT", { name: c.name, balance: c.balance, limit: c.credit_limit, total });
    }
  }
}

/**
 * Complete a sale.
 *  - Online: the server commits it (one DB transaction). Business errors are shown and NOTHING is saved.
 *  - No answer (offline / timeout): the sale is saved on the phone with its receipt, stock deduction and
 *    queued upload in one IndexedDB transaction. The same client_sale_id makes a later replay safe even if
 *    the server did commit it.
 */
export async function checkout(db: PosDatabase, api: PosApi | null, input: CheckoutInput): Promise<CheckoutResult> {
  validateCheckout(input);
  if (input.online && api) {
    try {
      const receipt = await api.completeSale(buildPayload(input, "online"));
      await recordServerSale(db, receipt);
      return { receipt: { ...receipt, sync: "synced" }, savedOffline: false };
    } catch (e) {
      const err = toPosError(e);
      if (!err.network) throw err;
      // fall through: outcome unknown, keep it safe on the phone
    }
  }
  const payload = buildPayload(input, "offline");
  const receipt = await saveOfflineSale(db, payload, localReceipt(input, payload));
  return { receipt, savedOffline: true };
}
