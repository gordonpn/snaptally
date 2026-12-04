import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, mock } from "node:test";
import { handleDelete, onRequestDelete } from "../functions/api/transactions/[id].ts";
import deleteTransactionQuery from "../queries/delete_transaction.sql";
import insertTransactionQuery from "../queries/insert_transaction.sql";
import { createTestDatabase } from "./helpers/db.ts";

function createD1FromSqlite() {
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
          const info = stmt.run(...(args as []));
          return { success: true, meta: { changes: Number(info.changes) } };
        },
      };
      return prepared;
    },
  } as unknown as D1Database;
  return { db, sqlite };
}

function seedRow(
  db: ReturnType<typeof createD1FromSqlite>["sqlite"],
  id: string,
  merchant: string,
) {
  db.prepare(insertTransactionQuery).run(
    id,
    "2026-11-10",
    "Amex Gold",
    "Guilt-Free",
    "Dining",
    merchant,
    24.5,
    0,
    "USD",
  );
}

describe("DELETE /api/transactions/:id", () => {
  const token = "delete-test-secret";

  it("loads parameterized SQL from queries/delete_transaction.sql", () => {
    const fileSql = readFileSync(resolve("queries/delete_transaction.sql"), "utf8").trim();
    assert.strictEqual(fileSql, "DELETE FROM transactions WHERE id = ?;");
    assert.strictEqual(deleteTransactionQuery.trim(), fileSql);
  });

  it("rejects missing, invalid, or unconfigured bearer tokens", async () => {
    const { db, sqlite } = createD1FromSqlite();
    try {
      const missingAuth = new Request("https://example.com/api/transactions/tx-1", {
        method: "DELETE",
      });
      assert.strictEqual((await handleDelete(missingAuth, db, "tx-1", token)).status, 401);

      const badAuth = new Request("https://example.com/api/transactions/tx-1", {
        method: "DELETE",
        headers: { Authorization: "Bearer wrong" },
      });
      assert.strictEqual((await handleDelete(badAuth, db, "tx-1", token)).status, 401);

      const validAuth = new Request("https://example.com/api/transactions/tx-1", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.strictEqual((await handleDelete(validAuth, db, "tx-1", undefined)).status, 500);
    } finally {
      sqlite.close();
    }
  });

  it("validates id bounds and rejects blank or overlong ids with 400", async () => {
    const { db, sqlite } = createD1FromSqlite();
    try {
      for (const invalidId of [undefined, null, "", "   ", 123, "a".repeat(129)]) {
        const req = new Request("https://example.com/api/transactions/invalid", {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
        });
        const res = await handleDelete(req, db, invalidId, token);
        assert.strictEqual(res.status, 400);
        const body = (await res.json()) as { error: string };
        assert.match(body.error, /Invalid transaction id/);
      }
    } finally {
      sqlite.close();
    }
  });

  it("deletes only the targeted transaction and returns 200 { ok: true, id }", async () => {
    const { db, sqlite } = createD1FromSqlite();
    try {
      seedRow(sqlite, "tx-keep", "Keep Cafe");
      seedRow(sqlite, "tx-remove", "Remove Diner");

      const req = new Request("https://example.com/api/transactions/tx-remove", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      const res = await handleDelete(req, db, " tx-remove ", token);
      assert.strictEqual(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, id: "tx-remove" });

      const rows = sqlite.prepare("SELECT id FROM transactions").all() as { id: string }[];
      assert.deepEqual(
        rows.map((r) => r.id),
        ["tx-keep"],
      );
    } finally {
      sqlite.close();
    }
  });

  it("accepts a 128-character id and returns 404 when no row matches without modifying others", async () => {
    const { db, sqlite } = createD1FromSqlite();
    try {
      seedRow(sqlite, "tx-existing", "Existing Store");
      const maxId = "x".repeat(128);
      const req = new Request(`https://example.com/api/transactions/${maxId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      const res = await handleDelete(req, db, maxId, token);
      assert.strictEqual(res.status, 404);
      assert.deepEqual(await res.json(), { error: "Transaction not found" });

      const rows = sqlite.prepare("SELECT id FROM transactions").all() as { id: string }[];
      assert.deepEqual(
        rows.map((r) => r.id),
        ["tx-existing"],
      );
    } finally {
      sqlite.close();
    }
  });

  it("returns 500 and logs sanitized error on D1 failure", async () => {
    const logLines: string[] = [];
    const errorSpy = mock.method(console, "error", (line: string) => logLines.push(line));
    const brokenDb = {
      prepare() {
        return {
          bind() {
            return {
              async run() {
                throw new Error(`D1 failed with Bearer ${token}`);
              },
            };
          },
        };
      },
    } as unknown as D1Database;

    try {
      const req = new Request("https://example.com/api/transactions/tx-1", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      const res = await handleDelete(req, brokenDb, "tx-1", token);
      assert.strictEqual(res.status, 500);
      assert.deepEqual(await res.json(), { error: "Database error during transaction deletion" });
      assert.strictEqual(logLines.length, 1);
      assert.ok(!logLines[0].includes(token));
      assert.ok(logLines[0].includes("Bearer [REDACTED]"));
    } finally {
      errorSpy.mock.restore();
    }
  });

  it("routes onRequestDelete using params.id and env bindings", async () => {
    const { db, sqlite } = createD1FromSqlite();
    try {
      seedRow(sqlite, "tx-pages", "Pages Bakery");
      const context = {
        request: new Request("https://example.com/api/transactions/tx-pages", {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
        }),
        env: { DB: db, API_BEARER_TOKEN: token },
        params: { id: "tx-pages" },
      } as unknown as Parameters<typeof onRequestDelete>[0];

      const res = await onRequestDelete(context);
      assert.strictEqual(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, id: "tx-pages" });

      const badContext = {
        request: new Request("https://example.com/api/transactions/", {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
        }),
        env: { DB: db, API_BEARER_TOKEN: token },
        params: { id: ["unexpected"] },
      } as unknown as Parameters<typeof onRequestDelete>[0];
      assert.strictEqual((await onRequestDelete(badContext)).status, 400);

      const malformedUriContext = {
        request: new Request("https://example.com/api/transactions/%E0%A4%A", {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
        }),
        env: { DB: db, API_BEARER_TOKEN: token },
        params: { id: "%E0%A4%A" },
      } as unknown as Parameters<typeof onRequestDelete>[0];
      assert.strictEqual((await onRequestDelete(malformedUriContext)).status, 400);

      const unauthMalformedContext = {
        request: new Request("https://example.com/api/transactions/%E0%A4%A", {
          method: "DELETE",
        }),
        env: { DB: db, API_BEARER_TOKEN: token },
        params: { id: "%E0%A4%A" },
      } as unknown as Parameters<typeof onRequestDelete>[0];
      assert.strictEqual((await onRequestDelete(unauthMalformedContext)).status, 401);
    } finally {
      sqlite.close();
    }
  });
});
