import { db } from "@/lib/db";
import {
  userCanAccessBranch,
  userHasPermission,
} from "@/modules/access-control/permissions";
import { InventoryError } from "@/modules/inventory/inventory.service";
import { onHandWhere } from "@/modules/inventory/on-hand";
import {
  DEFAULT_ALERT_LIMITS,
  expectedClosingQty,
  shouldAlert,
  unitCostPaisa,
  varianceQty,
  varianceValuePaisa,
} from "@/modules/inventory/reconciliation";

/**
 * Daily stock report (read model). Read-only: no writes here.
 *
 * Opening  = on-hand stock before the business day starts (ledger sum).
 * Flows    = movements created inside the business day.
 * Expected = opening + received + adjustment - issued - consumed.
 * Counted  = StockCount line for the day, if a count was taken.
 *
 * KNOWN LIMITATION (decide before relying on issued/consumed numbers):
 * the ledger has one location per branch. STORE_ISSUE reduces the branch
 * balance and SALE_DEDUCTION reduces it again, so items issued to the kitchen
 * can be counted twice. Fix with a stock location (STORE / KITCHEN) in a
 * later slice. Until then, treat "issued" and "consumed" as ledger facts.
 */

type Flow = {
  received: number;
  adjustment: number;
  issued: number;
  consumed: number;
  wastage: number; // info only, never part of expected
};

function emptyFlow(): Flow {
  return { received: 0, adjustment: 0, issued: 0, consumed: 0, wastage: 0 };
}

/** Business day start/end, same rule as daily-report.service (Asia/Karachi, +05:00). */
function dayRange(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new InventoryError("Date YYYY-MM-DD format mein do", 400);
  }
  const start = new Date(`${date}T00:00:00+05:00`);
  if (Number.isNaN(start.getTime())) {
    throw new InventoryError("Date ghalat hai", 400);
  }
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}

export async function getDailyStockReport(
  userId: string,
  branchId: string,
  date: string
) {
  if (!(await userHasPermission(userId, "inventory.view"))) {
    throw new InventoryError("Stock dekhne ki ijazat nahi", 403);
  }
  if (!(await userCanAccessBranch(userId, branchId))) {
    throw new InventoryError("Is branch ka access aap ke paas nahi", 403);
  }

  const { start, end } = dayRange(date);

  const [items, openingRows, flowRows, count, purchaseLines] =
    await Promise.all([
      db.inventoryItem.findMany({
        orderBy: { code: "asc" },
        select: { id: true, code: true, name: true, unit: true },
      }),
      db.stockMovement.groupBy({
        by: ["inventoryItemId"],
        where: { branchId, createdAt: { lt: start }, ...onHandWhere },
        _sum: { quantityBase: true },
      }),
      db.stockMovement.groupBy({
        by: ["inventoryItemId", "type"],
        where: { branchId, createdAt: { gte: start, lt: end } },
        _sum: { quantityBase: true },
      }),
      db.stockCount.findUnique({
        where: { branchId_businessDate: { branchId, businessDate: date } },
        include: { lines: true },
      }),
      // All-time purchases for the weighted average cost.
      // Later: limit to a recent window if this table grows large.
      db.purchaseLine.findMany({
        where: { purchase: { branchId } },
        select: { inventoryItemId: true, quantityBase: true, lineTotalPaisa: true },
      }),
    ]);

  const opening = new Map(
    openingRows.map((row) => [row.inventoryItemId, row._sum?.quantityBase ?? 0])
  );

  const flows = new Map<string, Flow>();
  for (const row of flowRows) {
    let flow = flows.get(row.inventoryItemId);
    if (!flow) {
      flow = emptyFlow();
      flows.set(row.inventoryItemId, flow);
    }
    const qty = row._sum?.quantityBase ?? 0;
    switch (row.type) {
      case "PURCHASE":
        flow.received += qty;
        break;
      case "ADJUSTMENT":
        flow.adjustment += qty; // signed
        break;
      case "STORE_ISSUE":
        flow.issued += -qty; // stored as negative
        break;
      case "SALE_DEDUCTION":
        flow.consumed += -qty; // stored as negative
        break;
      case "WASTAGE":
        flow.wastage += -qty; // copy of a deduction, info only
        break;
    }
  }

  const purchasesByItem = new Map<string, { quantityBase: number; lineTotalPaisa: number }[]>();
  for (const line of purchaseLines) {
    const list = purchasesByItem.get(line.inventoryItemId) ?? [];
    list.push({ quantityBase: line.quantityBase, lineTotalPaisa: line.lineTotalPaisa });
    purchasesByItem.set(line.inventoryItemId, list);
  }

  const counted = new Map(
    (count?.lines ?? []).map((line) => [line.inventoryItemId, line.countedQty])
  );

  const rows = items.map((item) => {
    const flow = flows.get(item.id) ?? emptyFlow();
    const openingQty = opening.get(item.id) ?? 0;
    const expectedQty = expectedClosingQty({
      openingQty,
      receivedQty: flow.received,
      adjustmentQty: flow.adjustment,
      issuedQty: flow.issued,
      consumedQty: flow.consumed,
    });
    const costPaisa = unitCostPaisa(purchasesByItem.get(item.id) ?? []);
    const countedQty = counted.get(item.id) ?? null;

    let variance: number | null = null;
    let valuePaisa: number | null = null;
    let alert = false;
    if (countedQty !== null) {
      variance = varianceQty(expectedQty, countedQty);
      valuePaisa = varianceValuePaisa(variance, costPaisa);
      alert = shouldAlert(expectedQty, variance, valuePaisa, DEFAULT_ALERT_LIMITS);
    }

    return {
      itemId: item.id,
      code: item.code,
      name: item.name,
      unit: item.unit,
      openingQty,
      receivedQty: flow.received,
      adjustmentQty: flow.adjustment,
      issuedQty: flow.issued,
      consumedQty: flow.consumed,
      wastageQty: flow.wastage, // info only
      expectedQty,
      countedQty,
      varianceQty: variance,
      unitCostPaisa: costPaisa,
      varianceValuePaisa: valuePaisa,
      alert,
    };
  });

  return {
    date,
    branchId,
    countStatus: count ? ("COUNTED" as const) : ("NOT_COUNTED" as const),
    countedAt: count?.countedAt ?? null,
    alertCount: rows.filter((row) => row.alert).length,
    rows,
  };
}
