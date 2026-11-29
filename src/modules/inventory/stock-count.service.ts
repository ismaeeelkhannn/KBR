import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import {
  userCanAccessBranch,
  userHasPermission,
} from "@/modules/access-control/permissions";
import { writeAudit } from "@/modules/audit/audit";
import { computeExpectedRows } from "@/modules/reports/stock-report.service";
import {
  DEFAULT_ALERT_LIMITS,
  shouldAlert,
  varianceQty,
  varianceValuePaisa,
} from "@/modules/inventory/reconciliation";
import { InventoryError } from "@/modules/inventory/inventory.service";
import type { StockCountInput } from "@/modules/inventory/stock-count.schemas";

/**
 * Stock count entry (slice 4).
 *
 * Rules:
 * - Blind count: the counter sees item names and units only, never the expected qty.
 *   Expected and variance are shown after the count is saved.
 * - Every inventory item must be counted (partial counts would hide shortages).
 * - A variance needs a reason.
 * - One count per branch per business day. The count is locked once the day is closed.
 * - Idempotency: the same key returns the saved count (replayed = true).
 * - Expected stock is computed inside the same Serializable transaction as the save.
 *
 * PERMISSION: default is `employees.manage` (as agreed in the reconciliation plan).
 * Change STOCK_COUNT_PERMISSION if a dedicated permission is added later.
 */
export const STOCK_COUNT_PERMISSION = "employees.manage";

function todayInKarachi(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi" }).format(
    new Date()
  );
}

async function assertCountAccess(userId: string, branchId: string) {
  if (!(await userHasPermission(userId, STOCK_COUNT_PERMISSION))) {
    throw new InventoryError("Stock count ki ijazat nahi", 403);
  }
  if (!(await userCanAccessBranch(userId, branchId))) {
    throw new InventoryError("Is branch ka access aap ke paas nahi", 403);
  }
}

/** Blind count sheet: item list only, no expected quantities. */
export async function getCountSheet(
  userId: string,
  branchId: string,
  businessDate: string
) {
  await assertCountAccess(userId, branchId);

  const [items, count, closing] = await Promise.all([
    db.inventoryItem.findMany({
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true, unit: true },
    }),
    db.stockCount.findUnique({
      where: { branchId_businessDate: { branchId, businessDate } },
      select: { id: true, countedAt: true },
    }),
    db.dailyClosing.findUnique({
      where: { branchId_businessDate: { branchId, businessDate } },
      select: { id: true },
    }),
  ]);

  return {
    branchId,
    businessDate,
    items,
    countStatus: count ? ("COUNTED" as const) : ("NOT_COUNTED" as const),
    countedAt: count?.countedAt ?? null,
    isClosed: Boolean(closing),
  };
}

export async function createStockCount(
  userId: string,
  input: StockCountInput
) {
  await assertCountAccess(userId, input.branchId);

  if (input.businessDate > todayInKarachi()) {
    throw new InventoryError("Aaj se aage ki count nahi ho sakti", 422);
  }

  const existing = await db.stockCount.findUnique({
    where: { idempotencyKey: input.idempotencyKey },
    include: { lines: true },
  });
  if (existing) {
    if (existing.countedById !== userId) {
      throw new InventoryError("Ye idempotency key kisi aur user ki hai", 409);
    }
    return { stockCount: existing, replayed: true, alertCount: 0 };
  }

  try {
    return await db.$transaction(
      async (tx) => {
        const closing = await tx.dailyClosing.findUnique({
          where: {
            branchId_businessDate: {
              branchId: input.branchId,
              businessDate: input.businessDate,
            },
          },
        });
        if (closing) {
          throw new InventoryError(
            "Ye din band ho chuka hai, count ab nahi ho sakti",
            409
          );
        }

        const duplicate = await tx.stockCount.findUnique({
          where: {
            branchId_businessDate: {
              branchId: input.branchId,
              businessDate: input.businessDate,
            },
          },
        });
        if (duplicate) {
          throw new InventoryError("Is din ki count pehle se save ho chuki hai", 409);
        }

        const expected = await computeExpectedRows(
          tx,
          input.branchId,
          input.businessDate
        );
        const submitted = new Map(
          input.lines.map((line) => [line.inventoryItemId, line])
        );
        const expectedIds = new Set(expected.map((row) => row.itemId));

        const unknown = input.lines.filter(
          (line) => !expectedIds.has(line.inventoryItemId)
        );
        if (unknown.length > 0) {
          throw new InventoryError("Kuch items mojood nahi hain", 422);
        }

        const missing = expected.filter((row) => !submitted.has(row.itemId));
        if (missing.length > 0) {
          const codes = missing.slice(0, 5).map((row) => row.code).join(", ");
          throw new InventoryError(
            `Ye items count nahi hue: ${codes}${missing.length > 5 ? " ..." : ""}`,
            422
          );
        }

        let alertCount = 0;
        let totalValuePaisa = 0;
        const lines = expected.map((row) => {
          const line = submitted.get(row.itemId);
          if (!line) {
            // Unreachable: missing items were rejected above.
            throw new InventoryError(`Count missing: ${row.code}`, 422);
          }
          const variance = varianceQty(row.expectedQty, line.countedQty);
          const valuePaisa = varianceValuePaisa(variance, row.unitCostPaisa);
          if (variance !== 0 && !line.reason) {
            throw new InventoryError(`Farq ki wajah likhein: ${row.code}`, 422);
          }
          if (shouldAlert(row.expectedQty, variance, valuePaisa, DEFAULT_ALERT_LIMITS)) {
            alertCount += 1;
          }
          totalValuePaisa += valuePaisa;
          return {
            inventoryItemId: row.itemId,
            expectedQty: row.expectedQty,
            countedQty: line.countedQty,
            varianceQty: variance,
            unitCostPaisa: row.unitCostPaisa,
            varianceValuePaisa: valuePaisa,
            reason: line.reason ?? null,
          };
        });

        const created = await tx.stockCount.create({
          data: {
            branchId: input.branchId,
            businessDate: input.businessDate,
            countedById: userId,
            note: input.note ?? null,
            idempotencyKey: input.idempotencyKey,
            lines: { create: lines },
          },
          include: { lines: true },
        });

        await writeAudit(tx, {
          actorId: userId,
          action: "STOCK_COUNT_SAVED",
          entityType: "StockCount",
          entityId: created.id,
          after: {
            businessDate: input.businessDate,
            itemCount: lines.length,
            alertCount,
            totalVarianceValuePaisa: totalValuePaisa,
          },
        });

        return { stockCount: created, replayed: false, alertCount };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
    );
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      throw new InventoryError("Is din ki count pehle se save ho chuki hai", 409);
    }
    throw error;
  }
}
