import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleGet as handleGetCategories } from "../functions/api/analysis/categories.ts";
import { handleGet as handleGetMonthly } from "../functions/api/analysis/monthly.ts";
import type {
  CategoryBreakdownResponse,
  MonthlyAnalysisResponse,
} from "../functions/api/analysis-helpers.ts";
import {
  handleGet as handleGetTransactions,
  handlePost,
  type PaginatedTransactionsResponse,
} from "../functions/api/transactions.ts";
import insertTransactionQuery from "../queries/insert_transaction.sql";
import selectMonthSummaryQuery from "../queries/select_month_summary.sql";
import {
  convertToUsd,
  formatStoredAmount,
  fxProductIsFinite,
  roundHalfAwayFromZero,
} from "../src/config/intake.ts";
import { createTestDatabase } from "./helpers/db.ts";

const TEST_TOKEN = "fx-test-token";

function createD1Adapter() {
  const sqlite = createTestDatabase();
  const db = {
    prepare(sql: string) {
      const stmt = sqlite.prepare(sql);
      let args: unknown[] = [];
      const prepared = {
        bind(...values: unknown[]) {
          args = values;
          return prepared;
        },
        async first() {
          return stmt.get(...(args as [])) ?? null;
        },
        async all() {
          return { results: stmt.all(...(args as [])) };
        },
        async run() {
          stmt.run(...(args as []));
          return { success: true };
        },
      };
      return prepared;
    },
  } as unknown as D1Database;
  return { db, sqlite };
}

function postRequest(body: Record<string, unknown>): Request {
  return new Request("https://example.com/api/transactions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TEST_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function getRequest(path: string): Request {
  return new Request(`https://example.com${path}`, {
    headers: { Authorization: `Bearer ${TEST_TOKEN}` },
  });
}

describe("FX conversion and half-away-from-zero rounding", () => {
  it("rounds positive and negative half-cent ties away from zero without -0", () => {
    assert.strictEqual(roundHalfAwayFromZero(1.005, 2), 1.01);
    assert.strictEqual(roundHalfAwayFromZero(35.855, 2), 35.86);
    assert.strictEqual(roundHalfAwayFromZero(-12.345, 2), -12.35);
    assert.strictEqual(roundHalfAwayFromZero(-0.0001, 2), 0);
    assert.strictEqual(Object.is(roundHalfAwayFromZero(-0.0001, 2), -0), false);
    assert.strictEqual(roundHalfAwayFromZero(3_100_000.004999, 2), 3_100_000);
    assert.strictEqual(roundHalfAwayFromZero(-3_100_000.004999, 2), -3_100_000);
    assert.throws(() => roundHalfAwayFromZero(Number.NaN, 2), RangeError);
    assert.throws(() => roundHalfAwayFromZero(0.01 * Number.MAX_VALUE, 2), RangeError);
  });

  it("converts CAD, TWD, HKD, and VND only when positive finite fx_rate is present", () => {
    assert.strictEqual(convertToUsd(100, "CAD", 0.72), 72);
    assert.strictEqual(convertToUsd(12.35, "CAD", 0.73), 9.02);
    assert.strictEqual(convertToUsd(355, "TWD", 0.035), 12.43);
    assert.strictEqual(convertToUsd(50_000, "VND", 0.0000395), 1.98);
    assert.strictEqual(convertToUsd(-50_000, "VND", 0.0000395), -1.98);
    assert.strictEqual(convertToUsd(88.5, "HKD", 0.1285), 11.37);
    assert.strictEqual(convertToUsd(100_000_000, "VND", 0.0000395), 3950);
    assert.strictEqual(convertToUsd(100_000_000, "TWD", 0.03100000004999), 3_100_000);
    assert.strictEqual(fxProductIsFinite(0.01, Number.MAX_VALUE), false);
    assert.strictEqual(fxProductIsFinite(Number.NaN, 1), false);
    assert.strictEqual(fxProductIsFinite(1, Number.NaN), false);

    // USD passes through rounded; unrated CAD/TWD/HKD/VND return null
    assert.strictEqual(convertToUsd(19.99, "USD", null), 19.99);
    assert.strictEqual(convertToUsd(100, "CAD", null), null);
    assert.strictEqual(convertToUsd(100, "CAD", 0), null);
    assert.strictEqual(convertToUsd(100, "CAD", -0.72), null);
    assert.strictEqual(convertToUsd(350, "TWD", null), null);
    assert.strictEqual(convertToUsd(350, "TWD", 0), null);
    assert.strictEqual(convertToUsd(350, "TWD", -0.03), null);
    assert.strictEqual(convertToUsd(Number.POSITIVE_INFINITY, "TWD", 0.03), null);
  });

  it("formats activity amounts in the stored currency", () => {
    assert.strictEqual(formatStoredAmount(12.5, "USD", false), "$12.50");
    assert.strictEqual(formatStoredAmount(12.5, "USD", true), "+$12.50");
    assert.strictEqual(formatStoredAmount(-4, "USD", false), "-$4.00");
    assert.strictEqual(formatStoredAmount(12.5, "CAD", false), "CAD $12.50");
    assert.strictEqual(formatStoredAmount(80, "HKD", true), "HKD +$80.00");
    assert.strictEqual(formatStoredAmount(50_000, "VND", false), "VND 50000");
    assert.strictEqual(formatStoredAmount(-355, "TWD", false), "TWD -355");
    assert.strictEqual(formatStoredAmount(355, "TWD", true), "TWD +355");
    assert.strictEqual(formatStoredAmount(12.5, "eur", false), "EUR 12.50");
    assert.strictEqual(formatStoredAmount(12.5, "  ", false), "$12.50");
  });
});

describe("Mixed-currency SQLite and API accounting (Issue #215)", () => {
  it("never sums raw mixed currencies and converts only foreign cash with persisted fx_rate", async () => {
    const { db, sqlite } = createD1Adapter();
    try {
      const entries: Array<Record<string, unknown>> = [
        // USD card expense abroad: $25.00
        {
          id: "tx-usd-card",
          date: "2026-12-13",
          card: "Sapphire",
          parent_bucket: "Guilt-Free",
          subcategory: "Dining",
          merchant: "Airport Meal",
          gross_amount: 25.0,
          currency: "USD",
        },
        // Unrated CAD expense: 100 CAD with fx_rate null must NEVER be added to USD totals
        {
          id: "tx-cad-excluded",
          date: "2026-12-14",
          card: "RBC Visa",
          parent_bucket: "Guilt-Free",
          subcategory: "Dining",
          merchant: "Montreal Bistro",
          gross_amount: 100.0,
          currency: "CAD",
        },
        // Rated CAD expense with reimbursement: net 40 CAD * 0.72 = $28.80 USD
        {
          id: "tx-cad-rated",
          date: "2026-12-14",
          card: "RBC Visa",
          parent_bucket: "Fixed Costs",
          subcategory: "Groceries",
          merchant: "IGA Montreal",
          gross_amount: 50.0,
          reimbursement: 10.0,
          currency: "CAD",
          fx_rate: 0.72,
        },
        // Rated TWD cash with reimbursement: net 355 TWD * 0.035 = 12.425 -> $12.43 USD
        {
          id: "tx-twd-rated",
          date: "2026-12-15",
          card: "Cash",
          parent_bucket: "Guilt-Free",
          subcategory: "Dining",
          merchant: "Taipei Noodle",
          gross_amount: 455,
          reimbursement: 100,
          currency: "TWD",
          fx_rate: 0.035,
        },
        // Unrated TWD cash: 5000 TWD with fx_rate null must NEVER be summed into USD totals
        {
          id: "tx-twd-unrated",
          date: "2026-12-16",
          card: "Cash",
          parent_bucket: "Guilt-Free",
          subcategory: "Shopping",
          merchant: "Night Market",
          gross_amount: 5000,
          currency: "TWD",
          fx_rate: null,
        },
        // Rated HKD cash: 88.50 HKD * 0.1285 = 11.37225 -> $11.37 USD
        {
          id: "tx-hkd-rated",
          date: "2026-12-18",
          card: "Cash",
          parent_bucket: "Fixed Costs",
          subcategory: "Transit",
          merchant: "MTR",
          gross_amount: 88.5,
          currency: "HKD",
          fx_rate: 0.1285,
        },
        // Rated VND > 1,000,000: 1,500,000 VND * 0.0000395 = $59.25 USD
        {
          id: "tx-vnd-large",
          date: "2026-12-20",
          card: "Cash",
          parent_bucket: "Guilt-Free",
          subcategory: "Dining",
          merchant: "Saigon Dinner",
          gross_amount: 1_500_000,
          currency: "VND",
          fx_rate: 0.0000395,
        },
        // Rated VND refund: -50,000 VND * 0.0000395 = -1.975 -> -$1.98 USD
        {
          id: "tx-vnd-refund",
          date: "2026-12-21",
          card: "Cash",
          parent_bucket: "Guilt-Free",
          subcategory: "Dining",
          merchant: "Saigon Dinner",
          gross_amount: -50_000,
          currency: "VND",
          fx_rate: 0.0000395,
        },
        // Unrated VND > 1,000,000: must be persisted as native VND and excluded from USD totals
        {
          id: "tx-vnd-unrated",
          date: "2026-12-22",
          card: "Cash",
          parent_bucket: "Fixed Costs",
          subcategory: "Transit",
          merchant: "Sleeper Bus",
          gross_amount: 2_000_000,
          currency: "VND",
        },
      ];

      for (const entry of entries) {
        const res = await handlePost(postRequest(entry), db, insertTransactionQuery, TEST_TOKEN);
        assert.strictEqual(res.status, 201, `failed to insert ${String(entry.id)}`);
      }

      // Expected USD total:
      // Dining: 25.00 (USD) + 12.43 (TWD) + 59.25 (VND) - 1.98 (VND refund) = 94.70
      // Fixed Costs: 11.37 (HKD) + 28.80 (CAD) = 40.17
      // Total: 94.70 + 40.17 = 134.87 across 6 USD-valued rows
      const listRes = await handleGetTransactions(
        getRequest("/api/transactions?month=2026-12"),
        db,
        TEST_TOKEN,
      );
      assert.strictEqual(listRes.status, 200);
      const listBody = (await listRes.json()) as PaginatedTransactionsResponse;
      assert.strictEqual(listBody.total_count, 9);
      assert.deepStrictEqual(listBody.month_summary, {
        month: "2026-12",
        net_spend: 134.87,
        total_count: 6,
      });

      const unratedVnd = listBody.transactions.find((t) => t.id === "tx-vnd-unrated");
      assert.ok(unratedVnd);
      assert.strictEqual(unratedVnd.currency, "VND");
      assert.strictEqual(unratedVnd.gross_amount, 2_000_000);
      assert.strictEqual(unratedVnd.fx_rate, undefined);

      const ratedVnd = listBody.transactions.find((t) => t.id === "tx-vnd-large");
      assert.ok(ratedVnd);
      assert.strictEqual(ratedVnd.fx_rate, 0.0000395);

      const monthlyRes = await handleGetMonthly(
        getRequest("/api/analysis/monthly?month=2026-12"),
        db,
        TEST_TOKEN,
        new Date("2026-12-22T12:00:00Z"),
      );
      assert.strictEqual(monthlyRes.status, 200);
      const monthlyBody = (await monthlyRes.json()) as MonthlyAnalysisResponse;
      assert.strictEqual(monthlyBody.total_net_spend, 134.87);
      const guiltFree = monthlyBody.buckets.find((b) => b.parent_bucket === "Guilt-Free");
      const fixedCosts = monthlyBody.buckets.find((b) => b.parent_bucket === "Fixed Costs");
      assert.strictEqual(guiltFree?.net_spend, 94.7);
      assert.strictEqual(guiltFree?.transaction_count, 4);
      assert.strictEqual(fixedCosts?.net_spend, 40.17);
      assert.strictEqual(fixedCosts?.transaction_count, 2);

      const catRes = await handleGetCategories(
        getRequest("/api/analysis/categories?month=2026-12&bucket=Guilt-Free"),
        db,
        TEST_TOKEN,
      );
      assert.strictEqual(catRes.status, 200);
      const catBody = (await catRes.json()) as CategoryBreakdownResponse;
      assert.strictEqual(catBody.net_spend, 94.7);
      assert.deepStrictEqual(catBody.categories, [
        {
          parent_bucket: "Guilt-Free",
          subcategory: "Dining",
          net_spend: 94.7,
          target_amount: 0,
          variance: -94.7,
          utilization_percent: null,
          transaction_count: 4,
        },
      ]);

      // Direct SQLite month summary also matches and handles months with only unrated/CAD rows as 0
      const unratedOnlyRow = {
        id: "tx-jan-unrated",
        date: "2027-01-05",
        card: "Cash",
        parent_bucket: "Guilt-Free",
        subcategory: "Dining",
        merchant: "Cash Stall",
        gross_amount: 100_000,
        currency: "VND",
      };
      assert.strictEqual(
        (await handlePost(postRequest(unratedOnlyRow), db, insertTransactionQuery, TEST_TOKEN))
          .status,
        201,
      );
      const janSummary = sqlite.prepare(selectMonthSummaryQuery).get("2027-01") as {
        month_net_spend: number;
        month_count: number;
      };
      assert.deepStrictEqual({ ...janSummary }, { month_net_spend: 0, month_count: 0 });

      const boundaryRes = await handlePost(
        postRequest({
          id: "tx-boundary",
          date: "2026-11-02",
          card: "Cash",
          parent_bucket: "Guilt-Free",
          subcategory: "Dining",
          merchant: "Boundary",
          gross_amount: 100_000_000,
          currency: "TWD",
          fx_rate: 0.03100000004999,
        }),
        db,
        insertTransactionQuery,
        TEST_TOKEN,
      );
      assert.strictEqual(boundaryRes.status, 201);
      const boundarySummary = sqlite.prepare(selectMonthSummaryQuery).get("2026-11") as {
        month_net_spend: number;
        month_count: number;
      };
      assert.strictEqual(boundarySummary.month_net_spend, 3_100_000);
      assert.strictEqual(boundarySummary.month_count, 1);
    } finally {
      sqlite.close();
    }
  });

  it("preserves net cents before SQL FX conversion when reimbursement subtraction leaves float noise", async () => {
    const { db, sqlite } = createD1Adapter();
    try {
      const postRes = await handlePost(
        postRequest({
          id: "tx-cad-float-net",
          date: "2026-12-14",
          card: "RBC Visa",
          parent_bucket: "Fixed Costs",
          subcategory: "Groceries",
          merchant: "Float Check",
          gross_amount: 99.99,
          reimbursement: 99.97,
          currency: "CAD",
          fx_rate: 0.75,
        }),
        db,
        insertTransactionQuery,
        TEST_TOKEN,
      );
      assert.strictEqual(postRes.status, 201);

      const listRes = await handleGetTransactions(
        getRequest("/api/transactions?month=2026-12"),
        db,
        TEST_TOKEN,
      );
      assert.strictEqual(listRes.status, 200);
      const listBody = (await listRes.json()) as PaginatedTransactionsResponse;
      assert.deepStrictEqual(listBody.month_summary, {
        month: "2026-12",
        net_spend: 0.02,
        total_count: 1,
      });

      const monthlyRes = await handleGetMonthly(
        getRequest("/api/analysis/monthly?month=2026-12"),
        db,
        TEST_TOKEN,
        new Date("2026-12-15T12:00:00Z"),
      );
      assert.strictEqual(monthlyRes.status, 200);
      const monthlyBody = (await monthlyRes.json()) as MonthlyAnalysisResponse;
      assert.strictEqual(monthlyBody.total_net_spend, 0.02);
      const fixedCosts = monthlyBody.buckets.find((b) => b.parent_bucket === "Fixed Costs");
      assert.strictEqual(fixedCosts?.net_spend, 0.02);

      const catRes = await handleGetCategories(
        getRequest("/api/analysis/categories?month=2026-12&bucket=Fixed%20Costs"),
        db,
        TEST_TOKEN,
      );
      assert.strictEqual(catRes.status, 200);
      const catBody = (await catRes.json()) as CategoryBreakdownResponse;
      assert.strictEqual(catBody.net_spend, 0.02);
      assert.strictEqual(catBody.categories[0]?.net_spend, 0.02);
    } finally {
      sqlite.close();
    }
  });
});
