type Line = { productId: number; quantity: number };
export type Receipt = {
  intentId: string | null; mode: string; items: Line[];
  trackingCode: string; ref: string; trackId: string;
};

export function matchingCart(receipt: Pick<Receipt, "mode" | "items">, mode: string, items: Line[]) {
  if (receipt.mode !== mode || !items.length || items.length !== receipt.items.length) return false;
  const quantities = new Map(receipt.items.map(line => [line.productId, line.quantity]));
  return quantities.size === items.length && items.every(line => quantities.get(line.productId) === line.quantity);
}
