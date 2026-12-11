import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleGet, onRequestGet } from "../functions/api/export.ts";
import insertTransactionQuery from "../queries/insert_transaction.sql";
import selectTransactionsForExportQuery from "../queries/select_transactions_for_export.sql";
import { createTestDatabase } from "./helpers/db.ts";

const token = "export-test-token";

function authRequest(path: string, authorization = `Bearer ${token}`): Request {
  return new Request(`https://example.com${path}`, {
    headers: { Authorization: authorization },
  });
}

// response.text() UTF-8-decodes and drops a leading BOM. Excel needs the raw EF BB BF bytes.
async function csvText(response: Response): Promise<string> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  return new TextDecoder().decode(bytes.subarray(3));
}

function shim(sqlite: ReturnType<typeof createTestDatabase>) {
  let prepared = 0;
  const db = {
    prepare(sql: string) {
      prepared += 1;
      const stmt = sqlite.prepare(sql);
      let args: unknown[] = [];
      const preparedStmt = {
        bind(...values: unknown[]) {
          args = values;
          return preparedStmt;
        },
        async all() {
          return { results: stmt.all(...(args as [])) };
        },
      };
      return preparedStmt;
    },
  } as unknown as D1Database;
  return { db, prepared: () => prepared };
}

describe("GET /api/export", () => {
  it("rejects a missing token before querying", async () => {
    let prepared = false;
    const db = {
      prepare() {
        prepared = true;
        throw new Error("DB should not be called");
      },
    } as unknown as D1Database;

    const response = await handleGet(new Request("https://example.com/api/export"), db, token);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "Unauthorized" });
    assert.equal(prepared, false);
  });

  it("rejects a wrong bearer token before querying", async () => {
    let prepared = false;
    const db = {
      prepare() {
        prepared = true;
        throw new Error("DB should not be called");
      },
    } as unknown as D1Database;

    const response = await handleGet(authRequest("/api/export", "Bearer wrong-token"), db, token);
    assert.equal(response.status, 401);
    assert.equal(prepared, false);
  });

  it("returns 400 for an invalid or reversed date filter and does not query", async () => {
    let prepared = false;
    const db = {
      prepare() {
        prepared = true;
        throw new Error("DB should not be called");
      },
    } as unknown as D1Database;

    for (const path of [
      "/api/export?from=2026-02-31",
      "/api/export?to=yesterday",
      "/api/export?from=2026-02-02&to=2026-02-01",
    ]) {
      const response = await handleGet(authRequest(path), db, token);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "Invalid date filter" });
    }
    assert.equal(prepared, false);
  });

  it("treats a blank date bound as unbounded and renders an empty snapshot", async () => {
    let bound: unknown[] = [];
    const db = {
      prepare(sql: string) {
        assert.equal(sql, selectTransactionsForExportQuery);
        return {
          bind(...values: unknown[]) {
            bound = values;
            return {
              async all() {
                return {};
              },
            };
          },
        };
      },
    } as unknown as D1Database;

    const response = await handleGet(authRequest("/api/export?from=%20%20"), db, token);
    assert.equal(response.status, 200);
    assert.deepEqual(bound, [null, null]);
    assert.equal(
      await csvText(response),
      "id,date,card,parent_bucket,subcategory,merchant,gross_amount,reimbursement,net_spend,currency,fx_rate,created_at\r\n",
    );
  });

  it("keeps negative amounts numeric and neutralizes a leading minus in text", async () => {
    const db = {
      prepare() {
        return {
          bind() {
            return {
              async all() {
                return {
                  results: [
                    {
                      id: "tx-credit",
                      date: "2026-03-01",
                      card: "Visa",
                      parent_bucket: "Food",
                      subcategory: "Groceries",
                      merchant: "-cmd",
                      gross_amount: -12.5,
                      reimbursement: 0,
                      net_spend: -12.5,
                      currency: "USD",
                      fx_rate: null,
                      created_at: "2026-03-01 00:00:00",
                    },
                  ],
                };
              },
            };
          },
        };
      },
    } as unknown as D1Database;

    const response = await handleGet(authRequest("/api/export"), db, token);
    const csv = await response.text();
    assert.equal(csv.includes(",'-12.5,"), false);
    assert.match(csv, /,-12\.5,0,-12\.5,USD,,2026-03-01 00:00:00/);
    assert.match(csv, /,'-cmd,/);
  });

  it("returns 500 when the query fails", async () => {
    const db = {
      prepare() {
        throw new Error("disk full");
      },
    } as unknown as D1Database;
    const response = await handleGet(authRequest("/api/export"), db, token);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "Database error during transaction export" });
  });

  it("neutralizes a formula prefix hidden by leading spaces", async () => {
    const sqlite = createTestDatabase();
    const { db } = shim(sqlite);
    sqlite
      .prepare(insertTransactionQuery)
      .run("tx-space", "2026-01-05", "Visa", "Food", "Groceries", " =SUM(1,1)", 4, 0, "USD", null);
    sqlite
      .prepare(insertTransactionQuery)
      .run("tx-break", "2026-01-06", "Visa", "Food", "Groceries", "\n=SUM(1,1)", 4, 0, "USD", null);
    const response = await handleGet(authRequest("/api/export"), db, token);
    assert.equal(response.status, 200);
    const csv = await csvText(response);
    assert.match(csv, /"' =SUM\(1,1\)"/);
    assert.match(csv, /"'\n=SUM\(1,1\)"/);
    assert.equal(csv.includes(", =SUM(1,1),"), false);
    sqlite.close();
  });

  it("writes an RFC 4180 snapshot, neutralizes formulas, and does not change stored rows", async () => {
    const sqlite = createTestDatabase();
    const { db } = shim(sqlite);
    sqlite
      .prepare(insertTransactionQuery)
      .run(
        "tx-normal",
        "2026-01-02",
        "Amex Gold",
        "Guilt-Free",
        "Dining",
        "Cafe",
        12.5,
        0.5,
        "USD",
        null,
      );
    sqlite
      .prepare(insertTransactionQuery)
      .run("tx-formula", "2026-01-03", "Visa", "Food", "Groceries", "=SUM(1,1)", 4, 0, "CAD", 0.75);
    sqlite
      .prepare(insertTransactionQuery)
      .run(
        "tx-quote",
        "2026-01-04",
        'Say "hi", pal',
        "Food",
        "Groceries",
        "Market",
        8,
        0,
        "USD",
        null,
      );
    sqlite
      .prepare(insertTransactionQuery)
      .run("tx-later", "2026-02-01", "Visa", "Food", "Groceries", "Later", 3, 0, "USD", null);

    const response = await handleGet(
      authRequest("/api/export?from=2026-01-03&to=2026-01-04"),
      db,
      token,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "text/csv; charset=utf-8");
    assert.equal(
      response.headers.get("Content-Disposition"),
      'attachment; filename="snaptally-transactions.csv"',
    );
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    const csv = await csvText(response);
    const expected = [
      "id,date,card,parent_bucket,subcategory,merchant,gross_amount,reimbursement,net_spend,currency,fx_rate,created_at",
      `tx-formula,2026-01-03,Visa,Food,Groceries,"'=SUM(1,1)",4,0,4,CAD,0.75,${createdAt(sqlite, "tx-formula")}`,
      `tx-quote,2026-01-04,"Say ""hi"", pal",Food,Groceries,Market,8,0,8,USD,,${createdAt(sqlite, "tx-quote")}`,
    ].join("\r\n");
    assert.equal(csv, `${expected}\r\n`);
    assert.equal(csv.includes(",=SUM(1,1),"), false);
    const count = sqlite.prepare("SELECT COUNT(*) AS total FROM transactions").get() as {
      total: number;
    };
    assert.equal(count.total, 4);
    sqlite.close();
  });

  it("onRequestGet uses the Pages environment binding", async () => {
    const sqlite = createTestDatabase();
    const { db } = shim(sqlite);
    try {
      const response = await onRequestGet({
        request: authRequest("/api/export"),
        env: { DB: db, API_BEARER_TOKEN: token },
      } as unknown as Parameters<typeof onRequestGet>[0]);
      assert.equal(response.status, 200);
      assert.match(await csvText(response), /^id,date,/);
    } finally {
      sqlite.close();
    }
  });
});

function createdAt(sqlite: ReturnType<typeof createTestDatabase>, id: string): string {
  const row = sqlite.prepare("SELECT created_at FROM transactions WHERE id = ?").get(id) as {
    created_at: string;
  };
  return row.created_at;
}
