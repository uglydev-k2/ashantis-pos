export type Role = "owner" | "cashier";
export type PriceTier = "retail" | "wholesale" | "custom";
/** How a sale was paid. "credit" = on book: the customer pays later. */
export type PaymentMethod = "cash" | "momo" | "credit";
/** Money that actually moves: refunds and book repayments. */
export type MoneyMethod = "cash" | "momo";

export interface Unit {
  id: string;
  name: string;
  base_qty: number;
  is_base: boolean;
  sort_order: number;
  active: boolean;
  prices: Partial<Record<"retail" | "wholesale", number>>;
}

export interface Product {
  id: string;
  name: string;
  variant: string;
  category: string;
  base_unit: string;
  low_stock_threshold: number;
  stock_on_hand: number;
  favourite: boolean;
  archived: boolean;
  /** Link to the product photo on the shop's website. */
  image_url?: string | null;
  units: Unit[];
}

export interface Shop {
  id: string;
  name: string;
  location: string | null;
  phone: string | null;
  momo_wallet: string | null;
  timezone: string;
  is_demo: boolean;
}

export interface Shift {
  id: string;
  shop_id: string;
  device_id: string;
  status: "open" | "closed";
  opened_by: string;
  opened_at: string;
  business_date: string;
  opening_float: number;
}

export interface Me {
  user_id: string;
  role: Role;
  display_name: string;
}

export interface Customer {
  id: string;
  name: string;
  phone: string | null;
  /** Pesewas. The owner is warned before a book sale takes the balance over it. */
  credit_limit: number;
  note: string | null;
  /** false = no more selling on book to this customer. */
  active: boolean;
  created_at: string;
  /** Pesewas owed now (credit sales still standing minus repayments). */
  balance: number;
  last_payment_at: string | null;
  last_credit_at: string | null;
}

export interface CustomerEntry {
  type: "sale" | "payment";
  id: string;
  at: string;
  amount: number;
  by: string;
  // sale
  client_sale_id?: string;
  receipt_no?: number;
  receipt_code?: string;
  status?: "completed" | "reversed";
  items?: string;
  // payment
  method?: MoneyMethod;
  momo_reference?: string | null;
}

export interface CustomerStatement {
  customer: Customer;
  entries: CustomerEntry[];
}

export interface CustomerPaymentResult {
  id: string;
  customer_id: string;
  amount: number;
  method: MoneyMethod;
  balance: number;
  replayed: boolean;
}

export interface Catalogue {
  server_time: string;
  me: Me;
  shop: Shop;
  open_shift: Shift | null;
  products: Product[];
  customers: Customer[];
}

export interface BasketLine {
  key: string;
  productId: string;
  unitId: string;
  quantity: number;
  tier: PriceTier;
  /** Only used for owner "custom" price overrides. */
  customPrice?: number;
}

export interface SaleLinePayload {
  product_id: string;
  unit_id: string;
  quantity: number;
  price_tier: PriceTier;
  unit_price: number;
  unit_base_qty: number;
}

export interface SalePayload {
  client_sale_id: string;
  receipt_code: string;
  shift_id: string;
  device_id: string;
  origin: "online" | "offline";
  sold_at: string;
  cashier_id: string;
  accept_recorded?: boolean;
  payment: {
    method: PaymentMethod;
    tendered?: number;
    momo_confirmed?: boolean;
    momo_reference?: string;
    /** credit only */
    customer_id?: string;
    /** credit only: the owner saw the limit warning and chose to go over it. */
    over_limit_ok?: boolean;
  };
  lines: SaleLinePayload[];
}

export interface ReceiptLine {
  line_no: number;
  product_id: string;
  unit_id: string | null;
  product_name: string;
  variant: string;
  base_unit: string;
  unit_name: string;
  unit_base_qty: number;
  quantity: number;
  price_tier: PriceTier;
  unit_price: number;
  line_total: number;
  base_qty_total: number;
}

export interface Reversal {
  id: string;
  kind: "duplicate" | "return";
  reason: string;
  refund_amount: number;
  refund_method: MoneyMethod | null;
  goods_returned: boolean;
  actor_name: string;
  created_at: string;
}

export interface Receipt {
  id: string | null; // null until the server has it
  client_sale_id: string;
  receipt_no: number | null;
  receipt_code: string;
  shop_id: string;
  shop_name: string;
  shift_id: string;
  cashier_id: string;
  cashier_name: string;
  sold_at: string;
  recorded_at?: string | null;
  business_date: string;
  payment_method: PaymentMethod;
  total: number;
  status: "completed" | "reversed";
  origin: "online" | "offline";
  payment: {
    method: PaymentMethod;
    amount: number;
    tendered: number | null;
    change_given: number | null;
    momo_reference: string | null;
  };
  lines: ReceiptLine[];
  reversal: Reversal | null;
  /** Book sales only. balance = what the customer owes now (when the receipt was fetched). */
  customer?: { id: string; name: string; phone: string | null; balance: number; credit_limit: number } | null;
  /** Local-only state for receipts saved on this phone. */
  sync?: "synced" | "pending" | "conflict";
  replayed?: boolean;
}

export interface ShiftTotals {
  shift_id: string;
  status: "open" | "closed";
  opening_float: number;
  business_date: string;
  opened_at: string;
  closed_at: string | null;
  counted_cash: number | null;
  cash_sales: number;
  momo_sales: number;
  credit_sales: number;
  credit_repaid_cash: number;
  credit_repaid_momo: number;
  cash_refunds: number;
  momo_refunds: number;
  cash_in: number;
  cash_out: number;
  sale_count: number;
  duplicates_removed: number;
  earlier_shift_corrections: number;
  expected_cash: number;
  variance: number | null;
}
