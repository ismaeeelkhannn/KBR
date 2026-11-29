import { z } from "zod";

const businessDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date YYYY-MM-DD format mein do");

export const stockCountSchema = z
  .object({
    branchId: z.string().min(1),
    businessDate,
    idempotencyKey: z.string().min(8).max(100),
    note: z.string().trim().max(300).optional(),
    lines: z
      .array(
        z.object({
          inventoryItemId: z.string().min(1),
          countedQty: z.number().int().min(0).max(10_000_000),
          reason: z.string().trim().max(200).optional(),
        })
      )
      .min(1, "Kam se kam ek item ki count chahiye"),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.lines.forEach((line, index) => {
      if (seen.has(line.inventoryItemId)) {
        ctx.addIssue({
          code: "custom",
          message: "Ek item do baar count nahi ho sakta",
          path: ["lines", index, "inventoryItemId"],
        });
      }
      seen.add(line.inventoryItemId);
    });
  });

export type StockCountInput = z.infer<typeof stockCountSchema>;

export const countSheetQuerySchema = z.object({
  branchId: z.string().min(1),
  businessDate,
});
