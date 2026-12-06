import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type {
  CategoryBreakdownResponse,
  MonthlyAnalysisResponse,
} from "../../functions/api/analysis-helpers.ts";
import type { PaginatedTransactionsResponse } from "../../functions/api/transactions.ts";
import { stop } from "./process.ts";

if (process.platform === "win32") {
  throw new Error("The local integration harness supports macOS and Linux process groups.");
}

const baseURL = "http://127.0.0.1:8798";
const token = randomUUID();
const analysisMonth = "2024-04";
const analysisMonthly = `/api/analysis/monthly?month=${analysisMonth}`;
const analysisCategories = `/api/analysis/categories?month=${analysisMonth}&bucket=Guilt-Free`;
const wrangler = resolve("node_modules/.bin/wrangler");
const env = {
  ...process.env,
  CI: "true",
  WRANGLER_SEND_METRICS: "false",
  BROWSER: "none",
};
let directory: string;
let server: ChildProcess | undefined;
let state: string;
let output = "";
const children = new Set<ChildProcess>();

function launch(args: string[]): ChildProcess {
  const child = spawn(wrangler, args, { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  child.once("exit", () => children.delete(child));
  // Wrangler prints bindings at startup. Keep credentials out of failure diagnostics.
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on("data", (chunk) => {
      output = (output + String(chunk)).replaceAll(token, "[test token]").slice(-20_000);
    });
  }
  return child;
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${baseURL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
    signal: AbortSignal.timeout(10_000),
  });
}

async function listing(query = ""): Promise<PaginatedTransactionsResponse> {
  const response = await request(`/api/transactions${query}`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /application\/json/);
  return response.json();
}

async function merchants(query = ""): Promise<string[]> {
  const response = await request(`/api/merchants${query}`);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { merchants: string[] };
  assert.deepEqual(Object.keys(body), ["merchants"]);
  return body.merchants;
}

function payload(overrides: Record<string, unknown> = {}) {
  return {
    date: "2026-11-01",
    card: " Test Card ",
    parent_bucket: "Guilt-Free",
    subcategory: "Coffee",
    merchant: " cafe example ",
    gross_amount: 12.5,
    reimbursement: 2.5,
    currency: "usd",
    ...overrides,
  };
}

async function insert(overrides: Record<string, unknown> = {}): Promise<string> {
  const response = await request("/api/transactions", {
    method: "POST",
    body: JSON.stringify(payload(overrides)),
  });
  assert.equal(response.status, 201, await response.clone().text());
  const body = (await response.json()) as { ok: boolean; id: string };
  assert.equal(body.ok, true);
  assert.equal(typeof body.id, "string");
  assert.ok(body.id.length > 0);
  return body.id;
}

async function rateLimitCounters(): Promise<ReadonlyMap<string, number>> {
  const child = launch([
    "d1",
    "execute",
    "budget-db",
    "--local",
    "--persist-to",
    state,
    "--file",
    resolve("tests/integration/select-api-rate-limit-counters.sql"),
    "--json",
  ]);
  let stdout = "";
  child.stdout?.on("data", (chunk) => {
    stdout += String(chunk);
  });
  try {
    const code = await new Promise<number | null>((done, reject) => {
      child.once("error", reject);
      child.once("close", done);
    });
    assert.equal(code, 0, output);
  } finally {
    await stop(child);
  }

  const queryOutput: unknown = JSON.parse(stdout);
  assert.ok(Array.isArray(queryOutput) && queryOutput.length === 1);
  const [query]: unknown[] = queryOutput;
  assert.ok(
    query !== null &&
      typeof query === "object" &&
      "results" in query &&
      Array.isArray(query.results),
  );
  const rows: readonly unknown[] = query.results;
  const counts = new Map<string, number>();
  for (const row of rows) {
    assert.ok(
      row !== null &&
        typeof row === "object" &&
        "key" in row &&
        typeof row.key === "string" &&
        "request_count" in row &&
        typeof row.request_count === "number",
    );
    counts.set(row.key, row.request_count);
  }
  return counts;
}

before(
  async () => {
    directory = await mkdtemp(join(tmpdir(), "snaptally-integration-"));
    state = join(directory, "state");
    const assets = join(directory, "assets");
    await mkdir(assets);
    await writeFile(join(assets, "index.html"), "Integration fixture");
    const migration = launch([
      "d1",
      "migrations",
      "apply",
      "budget-db",
      "--local",
      "--persist-to",
      state,
    ]);
    try {
      const code = await new Promise<number | null>((done, reject) => {
        migration.once("error", reject);
        migration.once("exit", done);
      });
      assert.equal(code, 0, output);
    } finally {
      await stop(migration);
    }
    server = launch([
      "pages",
      "dev",
      assets,
      "--ip",
      "127.0.0.1",
      "--port",
      "8798",
      "--persist-to",
      state,
      "--binding",
      `API_BEARER_TOKEN=${token}`,
    ]);
    let spawnError: Error | undefined;
    server.once("error", (error) => {
      spawnError = error;
    });
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      assert.equal(server.exitCode, null, output);
      try {
        // A migrated API response proves both route discovery and the D1 binding are ready.
        const response = await request("/api/transactions");
        if (response.status === 200) return;
      } catch {
        /* The local listener may not be ready yet. */
      }
      await delay(200);
    }
    throw new Error(`Pages did not become ready:\n${output}`);
  },
  { timeout: 150_000 },
);

async function cleanup(): Promise<void> {
  try {
    await Promise.all([...children].map(stop));
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

after(cleanup);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void cleanup().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  });
}

test("HTTP API through Pages Functions and migrated local D1", async (t) => {
  await t.test(
    "rejects missing, empty, malformed and invalid credentials on every endpoint",
    async () => {
      for (const [path, method] of [
        ["/api/transactions", "GET"],
        ["/api/transactions", "POST"],
        ["/api/merchants", "GET"],
      ]) {
        for (const authorization of [undefined, "Bearer ", "Basic invalid", "Bearer invalid"]) {
          const response = await fetch(`${baseURL}${path}`, {
            method,
            headers: authorization === undefined ? {} : { Authorization: authorization },
            // Authentication must run even before malformed JSON validation.
            ...(method === "POST" ? { body: "{" } : {}),
            signal: AbortSignal.timeout(10_000),
          });
          assert.equal(response.status, 401);
          assert.deepEqual(await response.json(), { error: "Unauthorized" });
        }
      }
      assert.equal((await listing()).total_count, 0);
    },
  );

  await t.test(
    "POST returns an ID and GET exposes persisted normalized and generated fields",
    async () => {
      const id = await insert();
      const body = await listing("?month=2026-11");
      assert.deepEqual(Object.keys(body).sort(), [
        "has_more",
        "month_summary",
        "next_offset",
        "total_count",
        "transactions",
      ]);
      assert.equal(body.total_count, 1);
      assert.equal(body.has_more, false);
      assert.equal(body.next_offset, null);
      assert.deepEqual(body.month_summary, { month: "2026-11", net_spend: 10, total_count: 1 });
      const { created_at, ...record } = body.transactions[0];
      assert.equal(typeof created_at, "string");
      assert.ok(Number.isFinite(Date.parse(created_at)));
      assert.deepEqual(record, {
        id,
        date: "2026-11-01",
        card: "Test Card",
        parent_bucket: "Guilt-Free",
        subcategory: "Coffee",
        merchant: "Cafe Example",
        gross_amount: 12.5,
        reimbursement: 2.5,
        net_spend: 10,
        currency: "USD",
      });
    },
  );

  await t.test(
    "rejects malformed JSON, invalid dates and invalid amounts without writes",
    async () => {
      for (const body of [
        "{",
        JSON.stringify(payload({ date: "2026-02-30" })),
        ...[0, "12.50", null, 1_000_001].map((gross_amount) =>
          JSON.stringify(payload({ gross_amount })),
        ),
      ]) {
        const response = await request("/api/transactions", { method: "POST", body });
        assert.equal(response.status, 400);
        assert.equal(typeof ((await response.json()) as { error: string }).error, "string");
      }
      assert.equal((await listing()).total_count, 1);
    },
  );

  await t.test("orders by date and insertion recency and paginates over HTTP", async () => {
    const old = await insert({ date: "2026-10-01", merchant: "Older" });
    const first = await insert({ date: "2026-12-01", merchant: "Repeated" });
    const last = await insert({ date: "2026-12-01", merchant: "Repeated" });
    const body = await listing("?limit=2");
    assert.deepEqual(
      body.transactions.map((row) => row.id),
      [last, first],
    );
    assert.equal(body.total_count, 4);
    assert.equal(body.has_more, true);
    assert.equal(body.next_offset, 2);
    const next = await listing("?limit=2&offset=2");
    assert.equal(next.transactions[1].id, old);
    assert.equal(next.has_more, false);
    assert.equal(next.next_offset, null);
    assert.deepEqual(await merchants("?limit=10"), ["Repeated", "Older", "Cafe Example"]);
  });

  await t.test(
    "enforces default, maximum and invalid limit boundaries on persisted rows",
    async () => {
      // Seed volume through local D1 so boundary tests do not consume the API's abuse quota.
      // All behavior and ordering assertions above exercise insertion over HTTP.
      const seed = join(directory, "boundaries.sql");
      const rows = Array.from(
        { length: 202 },
        (_, index) =>
          `('boundary-${index}', '2026-09-01', 'Test Card', 'Guilt-Free', 'Coffee', 'Boundary ${index}', 1)`,
      );
      await writeFile(
        seed,
        `INSERT INTO transactions (id, date, card, parent_bucket, subcategory, merchant, gross_amount) VALUES ${rows.join(",")};`,
      );
      const child = launch([
        "d1",
        "execute",
        "budget-db",
        "--local",
        "--persist-to",
        state,
        "--file",
        seed,
      ]);
      try {
        const code = await new Promise<number | null>((done, reject) => {
          child.once("error", reject);
          child.once("exit", done);
        });
        assert.equal(code, 0, output);
      } finally {
        await stop(child);
      }
      for (const value of ["", "0", "-1", "nope", "1.5"]) {
        const query = `?limit=${encodeURIComponent(value)}`;
        assert.equal((await listing(query)).transactions.length, 20);
        assert.equal((await merchants(query)).length, 50);
      }
      assert.equal((await listing()).total_count, 206);
      assert.equal((await listing()).transactions.length, 20);
      assert.equal((await merchants()).length, 50);
      assert.equal((await listing("?limit=999999")).transactions.length, 100);
      assert.equal((await merchants("?limit=999999")).length, 200);
      assert.equal((await listing("?limit=1")).transactions.length, 1);
      assert.deepEqual(await merchants("?limit=1"), ["Repeated"]);
      assert.equal((await listing("?offset=999999")).transactions.length, 0);
    },
  );

  await t.test(
    "filters by search and bucket, validates filter bounds, and computes month_summary exclusions",
    async () => {
      const dining = await insert({
        date: "2026-07-01",
        card: "Filter Visa",
        parent_bucket: "Guilt-Free",
        subcategory: "Dining",
        merchant: "Bistro Filter",
        gross_amount: 45,
        reimbursement: 15,
        currency: "USD",
      });
      const credit = await insert({
        date: "2026-07-15",
        card: "Filter Visa",
        parent_bucket: "Guilt-Free",
        subcategory: "Shopping",
        merchant: "Refund Store",
        gross_amount: -12.5,
        reimbursement: 0,
        currency: "USD",
      });
      const income = await insert({
        date: "2026-07-20",
        card: "Checking",
        parent_bucket: "Income",
        subcategory: "Salary",
        merchant: "Acme Payroll",
        gross_amount: 4000,
        reimbursement: 0,
        currency: "USD",
      });
      const cad = await insert({
        date: "2026-07-22",
        card: "Filter CAD",
        parent_bucket: "Fixed Costs",
        subcategory: "Transit",
        merchant: "Montreal Transit",
        gross_amount: 75,
        reimbursement: 0,
        currency: "CAD",
      });
      const groceries = await insert({
        date: "2026-07-31",
        card: "Filter Amex",
        parent_bucket: "Fixed Costs",
        subcategory: "Groceries",
        merchant: "100% Market_Check\\Co",
        gross_amount: 50,
        reimbursement: 0,
        currency: "USD",
      });
      const savings = await insert({
        date: "2026-08-01",
        card: "Filter Visa",
        parent_bucket: "Savings",
        subcategory: "Emergency Fund",
        merchant: "Vault Transfer",
        gross_amount: 200,
        reimbursement: 0,
        currency: "USD",
      });

      const july = await listing("?month=2026-07");
      // The activity summary counts every USD non-Income row, including Savings and credits.
      assert.deepEqual(july.month_summary, { month: "2026-07", net_spend: 67.5, total_count: 3 });

      const august = await listing("?month=2026-08");
      assert.deepEqual(august.month_summary, { month: "2026-08", net_spend: 200, total_count: 1 });

      const june = await listing("?month=2026-06");
      assert.deepEqual(june.month_summary, { month: "2026-06", net_spend: 0, total_count: 0 });

      const incomeOnly = await listing("?month=2026-07&bucket=Income");
      assert.deepEqual(
        incomeOnly.transactions.map((row) => row.id),
        [income],
      );
      assert.equal(incomeOnly.total_count, 1);
      assert.equal(incomeOnly.has_more, false);
      assert.equal(incomeOnly.next_offset, null);
      assert.deepEqual(incomeOnly.month_summary, {
        month: "2026-07",
        net_spend: 67.5,
        total_count: 3,
      });

      const fixedCosts = await listing("?bucket=Fixed%20Costs");
      assert.deepEqual(
        fixedCosts.transactions.map((row) => row.id),
        [groceries, cad],
      );
      assert.equal(fixedCosts.total_count, 2);

      const savingsOnly = await listing("?bucket=Savings");
      assert.deepEqual(
        savingsOnly.transactions.map((row) => row.id),
        [savings],
      );
      assert.equal(savingsOnly.total_count, 1);

      const emptyBucket = await listing("?bucket=Unknown");
      assert.deepEqual(emptyBucket.transactions, []);
      assert.equal(emptyBucket.total_count, 0);
      assert.equal(emptyBucket.has_more, false);
      assert.equal(emptyBucket.next_offset, null);

      const byMerchant = await listing("?search=bistro");
      assert.deepEqual(
        byMerchant.transactions.map((row) => row.id),
        [dining],
      );
      assert.equal(byMerchant.total_count, 1);

      const byCard = await listing("?search=Filter%20Visa");
      assert.deepEqual(
        byCard.transactions.map((row) => row.id),
        [savings, credit, dining],
      );
      assert.equal(byCard.total_count, 3);

      const combinedPage1 = await listing("?search=Filter%20Visa&bucket=Guilt-Free&limit=1");
      assert.deepEqual(
        combinedPage1.transactions.map((row) => row.id),
        [credit],
      );
      assert.equal(combinedPage1.total_count, 2);
      assert.equal(combinedPage1.has_more, true);
      assert.equal(combinedPage1.next_offset, 1);

      const combinedPage2 = await listing(
        "?search=Filter%20Visa&bucket=Guilt-Free&limit=1&offset=1",
      );
      assert.deepEqual(
        combinedPage2.transactions.map((row) => row.id),
        [dining],
      );
      assert.equal(combinedPage2.total_count, 2);
      assert.equal(combinedPage2.has_more, false);
      assert.equal(combinedPage2.next_offset, null);

      for (const term of ["%", "_", "\\", "100%", "Market_", "Check\\Co"]) {
        const escaped = await listing(`?search=${encodeURIComponent(term)}`);
        assert.deepEqual(
          escaped.transactions.map((row) => row.id),
          [groceries],
          term,
        );
        assert.equal(escaped.total_count, 1, term);
      }

      for (const query of [
        `search=${"x".repeat(101)}`,
        `search=${encodeURIComponent("%".repeat(25))}`,
        `bucket=${"x".repeat(65)}`,
      ]) {
        const response = await request(`/api/transactions?${query}`);
        assert.equal(response.status, 400, query);
        assert.equal(typeof ((await response.json()) as { error: string }).error, "string");
      }
    },
  );

  await t.test("invalid months use current UTC month totals from persisted rows", async () => {
    const now = new Date();
    const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    // Seed both possible request months so crossing midnight cannot hide a zero-total regression.
    for (const month of [now, nextMonth]) {
      await insert({
        date: `${month.toISOString().slice(0, 7)}-01`,
        merchant: "Current Month Fallback",
        gross_amount: 123.45,
        reimbursement: 0,
      });
    }

    const monthBefore = new Date().toISOString().slice(0, 7);
    const invalidMonth = await listing("?month=2026-13");
    const monthAfter = new Date().toISOString().slice(0, 7);
    const summary = invalidMonth.month_summary;
    assert.ok(summary);
    assert.ok(summary.month === monthBefore || summary.month === monthAfter);
    const explicitMonth = await listing(`?month=${summary.month}`);
    assert.deepEqual(summary, explicitMonth.month_summary);
    assert.ok(summary.total_count > 0);
    assert.ok(summary.net_spend > 0);
  });

  await t.test(
    "DELETE /api/transactions/:id removes targeted row and enforces auth/bounds",
    async () => {
      const keepId = await insert({
        date: "2026-05-10",
        merchant: "Keep Integration Cafe",
        gross_amount: 30,
        reimbursement: 0,
        currency: "USD",
      });
      const deleteId = await insert({
        date: "2026-05-11",
        merchant: "Delete Integration Cafe",
        gross_amount: 18.5,
        reimbursement: 0,
        currency: "USD",
      });

      const beforeMonth = await listing("?month=2026-05&search=Integration%20Cafe");
      assert.deepEqual(beforeMonth.month_summary, {
        month: "2026-05",
        net_spend: 48.5,
        total_count: 2,
      });

      const unauthRes = await request(`/api/transactions/${deleteId}`, {
        method: "DELETE",
        headers: { Authorization: "Bearer wrong-token" },
      });
      assert.equal(unauthRes.status, 401);

      const overlongRes = await request(`/api/transactions/${"a".repeat(129)}`, {
        method: "DELETE",
      });
      assert.equal(overlongRes.status, 400);

      const blankRes = await request("/api/transactions/%20%20", {
        method: "DELETE",
      });
      assert.equal(blankRes.status, 400);

      const deleteRes = await request(`/api/transactions/${deleteId}`, {
        method: "DELETE",
      });
      assert.equal(deleteRes.status, 200);
      assert.deepEqual(await deleteRes.json(), { ok: true, id: deleteId });

      const missingRes = await request(`/api/transactions/${deleteId}`, {
        method: "DELETE",
      });
      assert.equal(missingRes.status, 404);

      const afterMonth = await listing("?month=2026-05&search=Integration%20Cafe");
      assert.deepEqual(
        afterMonth.transactions.map((row) => row.id),
        [keepId],
      );
      assert.deepEqual(afterMonth.month_summary, {
        month: "2026-05",
        net_spend: 30,
        total_count: 1,
      });
    },
  );

  await t.test("analyzes persisted USD transactions for the requested month", async () => {
    const date = `${analysisMonth}-01`;
    await insert({ date, subcategory: "Dining" });
    await insert({
      date,
      subcategory: "Shopping",
      gross_amount: -3,
      reimbursement: 0,
    });
    await insert({
      date,
      parent_bucket: "Fixed Costs",
      subcategory: "Groceries",
      gross_amount: 40,
      reimbursement: 0,
    });
    await insert({ date, currency: "CAD", gross_amount: 100 });
    await insert({
      date,
      parent_bucket: "Guilt-Free",
      subcategory: "Dining",
      currency: "CAD",
      gross_amount: 50,
      reimbursement: 0,
      fx_rate: 0.72,
    });
    await insert({ date: "2024-05-01", gross_amount: 100 });
    await insert({
      date,
      parent_bucket: "Income",
      subcategory: "Salary",
      gross_amount: 300,
      reimbursement: 0,
    });

    const monthlyResponse = await request(analysisMonthly);
    assert.equal(monthlyResponse.status, 200);
    const monthly: MonthlyAnalysisResponse = await monthlyResponse.json();
    assert.equal(monthly.month, analysisMonth);
    assert.equal(monthly.currency, "USD");
    assert.equal(monthly.total_net_spend, 83);
    assert.deepEqual(monthly.excluded_income, { net_spend: 300, transaction_count: 1 });
    assert.deepEqual(monthly.unrecognized_categories, []);

    const listMonth = await listing(`?month=${analysisMonth}`);
    assert.deepEqual(listMonth.month_summary, {
      month: analysisMonth,
      net_spend: 83,
      total_count: 4,
    });

    const categoriesResponse = await request(analysisCategories);
    assert.equal(categoriesResponse.status, 200);
    const breakdown: CategoryBreakdownResponse = await categoriesResponse.json();
    assert.equal(breakdown.month, analysisMonth);
    assert.equal(breakdown.currency, "USD");
    assert.equal(breakdown.bucket, "Guilt-Free");
    assert.equal(breakdown.net_spend, 43);
    assert.equal(breakdown.transaction_count, 3);
    assert.deepEqual(
      breakdown.categories.map(({ subcategory, net_spend, transaction_count }) => ({
        subcategory,
        net_spend,
        transaction_count,
      })),
      [
        { subcategory: "Dining", net_spend: 46, transaction_count: 2 },
        { subcategory: "Shopping", net_spend: -3, transaction_count: 1 },
      ],
    );
    assert.deepEqual(breakdown.unrecognized_categories, []);
  });

  await t.test("counts both analysis routes in the shared D1 limiter", async () => {
    for (const path of [analysisMonthly, analysisCategories]) {
      const before = await rateLimitCounters();

      const response = await fetch(`${baseURL}${path}`, { signal: AbortSignal.timeout(10_000) });
      const after = await rateLimitCounters();

      assert.equal(response.status, 401, path);
      assert.deepEqual(await response.json(), { error: "Unauthorized" });
      const increments = [...after]
        .map(([key, count]) => [key.split(":")[1], count - (before.get(key) ?? 0)] as const)
        .filter(([, count]) => count > 0)
        .sort(([left], [right]) => left.localeCompare(right));
      assert.deepEqual(
        increments,
        [
          ["auth", 1],
          ["requests", 1],
        ],
        path,
      );
    }
  });
});
