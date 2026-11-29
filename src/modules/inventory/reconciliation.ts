/**
 * Daily stock reconciliation: pure calculations.
 *
 * Expected closing = opening + received + adjustment - issued - consumed.
 * Variance = counted - expected. Quantities are integer base units; money is
 * integer paisa. No database access here, so every rule is unit-tested.
 *
 * Wastage is NOT part of expected stock. WASTAGE rows are loss records (a
 * cancelled order's SALE_DEDUCTION copied for reporting). The stock already left
 * when the SALE_DEDUCTION was written, so subtracting WASTAGE again would show
 * a false shortage. The report shows wastage as a separate info line instead.
 */

export type ItemDayFlows = {
  openingQty: number;
  receivedQty: number; // PURCHASE today (stock in)
  adjustmentQty: number; // ADJUSTMENT today, signed: + found, - lost
  issuedQty: number; // STORE_ISSUE today, positive number (stock out)
  consumedQty: number; // SALE_DEDUCTION today, positive number (recipe usage)
};

export type AlertLimits = {
  /** Alert when |variance| is at least this percent of expected. */
  percent: number;
  /** Alert when |variance value| is at least this many paisa. */
  paisa: number;
};

export const DEFAULT_ALERT_LIMITS: AlertLimits = { percent: 2, paisa: 50_000 };

export function expectedClosingQty(flows: ItemDayFlows): number {
  return (
    flows.openingQty +
    flows.receivedQty +
    flows.adjustmentQty -
    flows.issuedQty -
    flows.consumedQty
  );
}

export function varianceQty(expected: number, counted: number): number {
  return counted - expected;
}

/** Weighted-average cost per base unit, in paisa (integer). Null when no purchases. */
export function unitCostPaisa(
  purchases: ReadonlyArray<{ quantityBase: number; lineTotalPaisa: number }>,
): number | null {
  const qty = purchases.reduce((s, p) => s + p.quantityBase, 0);
  const total = purchases.reduce((s, p) => s + p.lineTotalPaisa, 0);
  if (qty <= 0) return null;
  return Math.round(total / qty);
}

export function varianceValuePaisa(varianceQtyValue: number, costPaisa: number | null): number {
  if (costPaisa === null) return 0;
  return Math.round(varianceQtyValue * costPaisa);
}

export function shouldAlert(
  expected: number,
  varianceQtyValue: number,
  valuePaisa: number,
  limits: AlertLimits = DEFAULT_ALERT_LIMITS,
): boolean {
  if (varianceQtyValue === 0) return false;
  const pct =
    expected > 0
      ? (Math.abs(varianceQtyValue) / expected) * 100
      : 100; // nothing expected, but something counted: always worth a look
  return pct >= limits.percent || Math.abs(valuePaisa) >= limits.paisa;
}

/**
 * Theoretical usage from sales: sold quantity x recipe quantity per item.
 * This is "what should have been used" for comparison with the physical count.
 */
export function theoreticalUsage(
  sales: ReadonlyArray<{
    soldQty: number;
    recipe: ReadonlyArray<{ inventoryItemId: string; quantityBase: number }>;
  }>,
): Map<string, number> {
  const usage = new Map<string, number>();
  for (const sale of sales) {
    for (const line of sale.recipe) {
      usage.set(
        line.inventoryItemId,
        (usage.get(line.inventoryItemId) ?? 0) + sale.soldQty * line.quantityBase,
      );
    }
  }
  return usage;
}
