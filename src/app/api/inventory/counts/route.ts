import { NextResponse } from "next/server";
import { getCurrentUser } from "@/modules/auth/session";
import { InventoryError } from "@/modules/inventory/inventory.service";
import {
  countSheetQuerySchema,
  stockCountSchema,
} from "@/modules/inventory/stock-count.schemas";
import {
  createStockCount,
  getCountSheet,
} from "@/modules/inventory/stock-count.service";

/** src/app/api/inventory/counts/route.ts */

export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Login zaroori hai" }, { status: 401 });
  }

  const url = new URL(request.url);
  const parsed = countSheetQuerySchema.safeParse({
    branchId: url.searchParams.get("branchId"),
    businessDate: url.searchParams.get("date"),
  });
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Ghalat request" },
      { status: 400 }
    );
  }

  try {
    const sheet = await getCountSheet(
      user.id,
      parsed.data.branchId,
      parsed.data.businessDate
    );
    return NextResponse.json({ ok: true, sheet });
  } catch (error) {
    if (error instanceof InventoryError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Stock count sheet error:", error);
    return NextResponse.json({ error: "Server mein masla aaya" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Login zaroori hai" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "JSON body ghalat hai" }, { status: 400 });
  }

  const parsed = stockCountSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Ghalat request" },
      { status: 400 }
    );
  }

  try {
    const result = await createStockCount(user.id, parsed.data);
    return NextResponse.json(
      { ok: true, ...result },
      { status: result.replayed ? 200 : 201 }
    );
  } catch (error) {
    if (error instanceof InventoryError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Stock count save error:", error);
    return NextResponse.json({ error: "Server mein masla aaya" }, { status: 500 });
  }
}
