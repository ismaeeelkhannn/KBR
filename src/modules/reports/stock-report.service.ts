import type { Prisma } from "@prisma/client";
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
 * Daily stock report (read model). Read-only.
 *
 * Opening  = on-hand stock before the business day starts (ledger sum).
 * Flows    = movements created inside the business day.
 * Expected = opening + received + adjustment - issued - consumed.
 * Counted  = StockCount line for the day, if a count was taken.
 *
 * KNOWN LIMITATION: the ledger has one location per branch. STORE_ISSUE and
 * SALE_DEDUCTION both reduce the same balance, so items issued to the kitchen
 * can be counted twice. Fix with a stock location (STORE / KITCHEN) in a later
 * slice. Until then, treat "issued" and "consumed" as ledger facts.
 */

type DbClient = Prisma.TransactionClient;

export type ExpectedRow = {
  itemId: string;
  code: string;
  name: string;
  unit: string;
  openingQty: number;
  receivedQty: number;
  adjustmentQty: number;
  issuedQty: number;
  consumedQty: number;
  wastageQty: number; // info only, never part of expected
  expectedQty: number;
  unitCostPaisa: number | null;
};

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

/**
 * Expected stock for every inventory item on a branch's business day.
 * No permission check here: callers must check first. Pass a transaction
 * client when the result must match the data written in the same transaction.
 */
export async function computeExpectedRows(
  client: DbClient,
  branchId: string,
  date: string
): Promise<ExpectedRow[]> {
  const { start, end } = dayRange(date);

  const [items, openingRows, flowRows, purchaseLines] = await Promise.all([
    client.inventoryItem.findMany({
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true, unit: true },
    }),
    client.stockMovement.groupBy({
      by: ["inventoryItemId"],
      where: { branchId, createdAt: { lt: start }, ...onHandWhere },
      _sum: { quantityBase: true },
    }),
    client.stockMovement.groupBy({
      by: ["inventoryItemId", "type"],
      where: { branchId, createdAt: { gte: start, lt: end } },
      _sum: { quantityBase: true },
    }),
    // All-time purchases for the weighted average cost.
    // Later: limit to a recent window if this table grows large.
    client.purchaseLine.findMany({
      where: { purchase: { branchId } },
      select: { inventoryItemId: true, quantityBase: true, lineTotalPaisa: true },
    }),
  ]);

  const opening = new Map(
    openingRows.map((row) => [row.inventoryItemId, row._sum?.quantityBase ?? 0])
  );

  type Flow = {
    received: number;
    adjustment: number;
    issued: number;
    consumed: number;
    wastage: number;
  };
  const flows = new Map<string, Flow>();
  for (const row of flowRows) {
    let flow = flows.get(row.inventoryItemId);
    if (!flow) {
      flow = { received: 0, adjustment: 0, issued: 0, consumed: 0, wastage: 0 };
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

  const purchasesByItem = new Map<
    string,
    { quantityBase: number; lineTotalPaisa: number }[]
  >();
  for (const line of purchaseLines) {
    const list = purchasesByItem.get(line.inventoryItemId) ?? [];
    list.push({ quantityBase: line.quantityBase, lineTotalPaisa: line.lineTotalPaisa });
    purchasesByItem.set(line.inventoryItemId, list);
  }

  return items.map((item) => {
    const flow = flows.get(item.id);
    const openingQty = opening.get(item.id) ?? 0;
    const received = flow?.received ?? 0;
    const adjustment = flow?.adjustment ?? 0;
    const issued = flow?.issued ?? 0;
    const consumed = flow?.consumed ?? 0;
    return {
      itemId: item.id,
      code: item.code,
      name: item.name,
      unit: item.unit,
      openingQty,
      receivedQty: received,
      adjustmentQty: adjustment,
      issuedQty: issued,
      consumedQty: consumed,
      wastageQty: flow?.wastage ?? 0,
      expectedQty: expectedClosingQty({
        openingQty,
        receivedQty: received,
        adjustmentQty: adjustment,
        issuedQty: issued,
        consumedQty: consumed,
      }),
      unitCostPaisa: unitCostPaisa(purchasesByItem.get(item.id) ?? []),
    };
  });
}

async function assertReportAccess(userId: string, branchId: string) {
  if (!(await userHasPermission(userId, "inventory.view"))) {
    throw new InventoryError("Stock dekhne ki ijazat nahi", 403);
  }
  if (!(await userCanAccessBranch(userId, branchId))) {
    throw new InventoryError("Is branch ka access aap ke paas nahi", 403);
  }
}

export async function getDailyStockReport(
  userId: string,
  branchId: string,
  date: string
) {
  await assertReportAccess(userId, branchId);
  dayRange(date);

  const [expectedRows, count] = await Promise.all([
    computeExpectedRows(db, branchId, date),
    db.stockCount.findUnique({
      where: { branchId_businessDate: { branchId, businessDate: date } },
      include: { lines: true },
    }),
  ]);

  const counted = new Map(
    (count?.lines ?? []).map((line) => [line.inventoryItemId, line.countedQty])
  );

  const rows = expectedRows.map((row) => {
    const countedQty = counted.get(row.itemId) ?? null;
    let variance: number | null = null;
    let valuePaisa: number | null = null;
    let alert = false;
    if (countedQty !== null) {
      variance = varianceQty(row.expectedQty, countedQty);
      valuePaisa = varianceValuePaisa(variance, row.unitCostPaisa);
      alert = shouldAlert(row.expectedQty, variance, valuePaisa, DEFAULT_ALERT_LIMITS);
    }
    return {
      ...row,
      countedQty,
      varianceQty: variance,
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
