import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_ALERT_LIMITS,
  expectedClosingQty,
  shouldAlert,
  theoreticalUsage,
  unitCostPaisa,
  varianceQty,
  varianceValuePaisa,
} from "./reconciliation";

describe("expectedClosingQty", () => {
  it("carries yesterday's stock forward and applies today's flows", () => {
    // 20 + 10 received - 4 issued - 8 consumed = 18
    assert.equal(
      expectedClosingQty({
        openingQty: 20,
        receivedQty: 10,
        adjustmentQty: 0,
        issuedQty: 4,
        consumedQty: 8,
      }),
      18,
    );
  });

  it("adds found stock and removes lost stock from adjustments", () => {
    assert.equal(
      expectedClosingQty({
        openingQty: 5,
        receivedQty: 0,
        adjustmentQty: -2,
        issuedQty: 0,
        consumedQty: 0,
      }),
      3,
    );
  });

  it("is the opening stock when nothing moved", () => {
    assert.equal(
      expectedClosingQty({
        openingQty: 5,
        receivedQty: 0,
        adjustmentQty: 0,
        issuedQty: 0,
        consumedQty: 0,
      }),
      5,
    );
  });
});

describe("variance", () => {
  it("is negative when less is counted than expected (shortage)", () => {
    assert.equal(varianceQty(17, 15), -2);
  });

  it("is positive when more is counted than expected (overage)", () => {
    assert.equal(varianceQty(17, 18), 1);
  });
});

describe("unitCostPaisa", () => {
  it("uses the weighted average across purchases", () => {
    // 10 units for Rs 1,000 and 10 units for Rs 1,400: average Rs 120/unit = 12000 paisa
    assert.equal(
      unitCostPaisa([
        { quantityBase: 10, lineTotalPaisa: 100_000 },
        { quantityBase: 10, lineTotalPaisa: 140_000 },
      ]),
      12_000,
    );
  });

  it("returns null when there were no purchases", () => {
    assert.equal(unitCostPaisa([]), null);
  });
});

describe("varianceValuePaisa", () => {
  it("values a shortage in paisa", () => {
    assert.equal(varianceValuePaisa(-2, 12_000), -24_000);
  });

  it("is zero without a cost", () => {
    assert.equal(varianceValuePaisa(-2, null), 0);
  });
});

describe("shouldAlert", () => {
  it("does not alert when counted equals expected", () => {
    assert.equal(shouldAlert(17, 0, 0), false);
  });

  it("alerts on a percentage breach even when the value is small", () => {
    // 1 of 10 is 10%, above the 2% limit, but Rs 10 is below Rs 500
    assert.equal(shouldAlert(10, -1, -1_000), true);
  });

  it("alerts on a value breach even when the percentage is small", () => {
    // 5 of 1000 is 0.5%, below 2%, but Rs 600 is above Rs 500
    assert.equal(shouldAlert(1000, -5, -60_000), true);
  });

  it("does not alert for a small change within both limits", () => {
    // 1 of 1000 is 0.1% and Rs 120 is under Rs 500
    assert.equal(shouldAlert(1000, -1, -12_000), false);
  });

  it("alerts when something is counted but nothing was expected", () => {
    assert.equal(shouldAlert(0, 3, 0), true);
  });

  it("uses the default limits", () => {
    assert.deepEqual(DEFAULT_ALERT_LIMITS, { percent: 2, paisa: 50_000 });
  });
});

describe("theoreticalUsage", () => {
  it("multiplies sold quantity by recipe quantity and sums per item", () => {
    const usage = theoreticalUsage([
      { soldQty: 3, recipe: [{ inventoryItemId: "bun", quantityBase: 1 }, { inventoryItemId: "patty", quantityBase: 1 }] },
      { soldQty: 2, recipe: [{ inventoryItemId: "bun", quantityBase: 1 }] },
    ]);
    assert.equal(usage.get("bun"), 5);
    assert.equal(usage.get("patty"), 3);
  });

  it("is empty when nothing was sold", () => {
    assert.equal(theoreticalUsage([]).size, 0);
  });
});
