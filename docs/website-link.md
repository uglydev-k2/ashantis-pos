# Linking ashantiskitchenware.com to the shop's till

For the website's developer.

The till holds the only stock count. The website stops keeping its own: it reads stock from the till, and tells the till when someone orders. An item that sells out in the shop is then sold out online, and the reverse.

Products are matched by **model code** (the SKU already on the website, e.g. `MMR-500`). Capital letters do not matter.

## Setup

The shop owner creates a key in the till: **More > Website stock > Create link key**. Put it in the website's server environment:

```
TILL_URL=https://ashantis-pos.vercel.app
TILL_KEY=akweb_...
```

Call these addresses **from the server only**. The key can change stock, so it must never reach the browser. Every request needs the header `Authorization: Bearer <TILL_KEY>`.

## 1. Show stock

`GET /api/website/stock`

```json
{
  "as_of": "2026-12-24T22:40:00Z",
  "products": [
    { "code": "MMR-500", "name": "Rice cooker, mixed colour", "available": 20, "sold_out": false }
  ]
}
```

Use this wherever the website shows stock or an "Add to cart" button. Caching it for up to 30 seconds is fine. A product missing from the list is not sold by the shop: treat it as sold out.

Product pages that are built ahead of time must refresh too, or they keep showing old stock.

## 2. Take stock when someone orders

`POST /api/website/orders`

```json
{ "order_ref": "AK-10234", "items": [{ "code": "MMR-500", "quantity": 1 }] }
```

- Call it when the customer places the order, **before taking payment**.
- `200`: the stock is taken. Carry on.
- `409 INSUFFICIENT_STOCK`: nothing was taken. `items` says what is short and how many are left. Show that to the customer.
- `order_ref` is the website's own order number. Sending the same order again is safe and takes the stock once, so **retry with the same `order_ref`** after a timeout.
- If the till cannot be reached, do not accept the order.

## 3. Put stock back

`POST /api/website/orders/cancel`

```json
{ "order_ref": "AK-10234" }
```

Call it when payment fails, the customer abandons payment, or the order is cancelled. Repeating it is safe. A cancelled `order_ref` cannot be used again.

## Errors

Errors look like `{ "error": "CODE", "message": "..." }`.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `BAD_JSON`, `BAD_ITEMS`, `BAD_ORDER_REF` | The request is not in the format above |
| 401 | `BAD_KEY` | Key missing, replaced or turned off |
| 404 | `ORDER_NOT_FOUND` | Cancel for an order the till never had |
| 409 | `INSUFFICIENT_STOCK` | Not enough left; nothing was taken |
| 409 | `ORDER_CHANGED`, `ORDER_CANCELLED` | That `order_ref` was used before; use a new one |
| 422 | `UNKNOWN_CODE` | A code does not match exactly one product in the till |
| 500 | `SERVER_ERROR` | Try again with the same `order_ref` |

## Example (Next.js, server side)

```ts
export async function till(path: string, body?: unknown) {
  const res = await fetch(`${process.env.TILL_URL}/api/website/${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${process.env.TILL_KEY}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
    ...(body ? {} : { next: { revalidate: 30 } }),
  });
  return { ok: res.ok, status: res.status, data: await res.json() };
}

// const stock = await till("stock");
// const taken = await till("orders", { order_ref: order.number, items: [{ code: "MMR-500", quantity: 1 }] });
// await till("orders/cancel", { order_ref: order.number });
```

## Going live, in this order

1. The shop counts its shelves in the till, so the starting figures are right.
2. Orders already paid for but not yet sent out: leave those items out of the count.
3. Switch the website over to the calls above.
4. Remove the stock box from the website's admin, or make it read-only. Stock is changed only in the till from then on.
5. Test with one item: sell its last piece in the till and check the website says sold out, then order a different one online and check the till's figure drops.
