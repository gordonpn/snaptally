import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";
import {
  BOC_VALET_FXCADUSD_URL,
  buildBocValetUrl,
  buildCadFxUpdateStatements,
  type CadFxDatabaseClient,
  fetchBocCadUsdRates,
  isIsoDate,
  MemoryCadFxDatabaseClient,
  mapDatesToRates,
  parseBocValetObservations,
  REQUIRED_CAD_FX_MIGRATION,
  runCadFxBackfill,
  shiftIsoDate,
  WranglerCadFxDatabaseClient,
  writeCadFxAuditArtifact,
} from "../scripts/backfill/cad-fx.ts";
import { formatCadFxHelp, parseCadFxCliArgs, runCadFxCli } from "../scripts/backfill-cad-fx.ts";
import { createTestDatabase } from "./helpers/db.ts";

const SELECT_MONTH_SUMMARY_SQL = readFileSync(
  resolve(import.meta.dirname, "../queries/select_month_summary.sql"),
  "utf-8",
);

function createTempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "snaptally-cad-fx-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("CAD FX backfill pure helpers", () => {
  it("validates ISO calendar dates and rejects invalid calendar dates", () => {
    assert.equal(isIsoDate("2024-02-29"), true);
    assert.equal(isIsoDate("2023-02-29"), false);
    assert.equal(isIsoDate("2026-04-31"), false);
    assert.equal(isIsoDate("2026-12-03"), true);
    assert.equal(isIsoDate("2026/12/03"), false);
  });

  it("shifts UTC calendar dates accurately across month boundaries", () => {
    assert.equal(shiftIsoDate("2023-06-16", -14), "2023-06-02");
    assert.equal(shiftIsoDate("2024-03-01", -1), "2024-02-29");
    assert.throws(() => shiftIsoDate("2023-02-29", -1), /Invalid ISO calendar date/);
    assert.throws(() => shiftIsoDate("2023-06-16", 1.5), /must be an integer/);
  });

  it("builds and validates Bank of Canada Valet API URLs", () => {
    assert.equal(
      buildBocValetUrl("2023-06-02", "2026-12-03"),
      `${BOC_VALET_FXCADUSD_URL}?start_date=2023-06-02&end_date=2026-12-03`,
    );
    assert.throws(() => buildBocValetUrl("2023-02-29", "2023-06-02"), /Invalid Valet/);
    assert.throws(() => buildBocValetUrl("2023-06-05", "2023-06-01"), /cannot follow endDate/);
  });

  it("parses valid Valet observations sorted by date and rejects invalid payloads", () => {
    const parsed = parseBocValetObservations({
      observations: [
        { d: "2023-06-16", FXCADUSD: { v: "0.7573" } },
        { d: "2023-06-15", FXCADUSD: { v: 0.7524 } },
      ],
    });
    assert.deepEqual(parsed, [
      { date: "2023-06-15", rate: 0.7524 },
      { date: "2023-06-16", rate: 0.7573 },
    ]);

    assert.throws(() => parseBocValetObservations(null), /missing observations/);
    assert.throws(
      () => parseBocValetObservations({ observations: [] }),
      /zero FXCADUSD observations/,
    );
    assert.throws(
      () => parseBocValetObservations({ observations: ["bad"] }),
      /Malformed Bank of Canada/,
    );
    assert.throws(
      () =>
        parseBocValetObservations({ observations: [{ d: "2023-02-30", FXCADUSD: { v: "0.75" } }] }),
      /Invalid Bank of Canada observation date/,
    );
    assert.throws(
      () => parseBocValetObservations({ observations: [{ d: "2023-06-16" }] }),
      /Missing FXCADUSD value/,
    );
    assert.throws(
      () =>
        parseBocValetObservations({
          observations: [{ d: "2023-06-16", FXCADUSD: { v: "0" } }],
        }),
      /Invalid FXCADUSD rate/,
    );
    assert.throws(
      () =>
        parseBocValetObservations({
          observations: [{ d: "2023-06-16", FXCADUSD: { v: "11" } }],
        }),
      /Invalid FXCADUSD rate/,
    );
    for (const invalidFormat of [true, [0.75], null, "", "   ", "1e-1", "-0.75"]) {
      assert.throws(
        () =>
          parseBocValetObservations({
            observations: [{ d: "2023-06-16", FXCADUSD: { v: invalidFormat } }],
          }),
        /Invalid FXCADUSD rate format/,
      );
    }
  });

  it("fetches Valet observations and surfaces HTTP failures", async () => {
    const okFetch: typeof fetch = async (input) => {
      assert.equal(
        String(input),
        `${BOC_VALET_FXCADUSD_URL}?start_date=2023-06-02&end_date=2023-06-16`,
      );
      return new Response(
        JSON.stringify({
          observations: [{ d: "2023-06-16", FXCADUSD: { v: "0.7573" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const result = await fetchBocCadUsdRates("2023-06-02", "2023-06-16", okFetch);
    assert.deepEqual(result.observations, [{ date: "2023-06-16", rate: 0.7573 }]);

    const errorFetch: typeof fetch = async () =>
      new Response("upstream error", { status: 503, statusText: "Service Unavailable" });
    await assert.rejects(
      fetchBocCadUsdRates("2023-06-02", "2023-06-16", errorFetch),
      /503 Service Unavailable/,
    );
  });

  it("maps exact business days and carries forward prior rates across weekends and holidays", () => {
    const mappings = mapDatesToRates(
      [
        { date: "2025-12-24", rowCount: 1 },
        { date: "2025-12-25", rowCount: 2 },
        { date: "2025-12-27", rowCount: 1 },
        { date: "2025-12-28", rowCount: 3 },
        { date: "2025-12-29", rowCount: 1 },
      ],
      [
        { date: "2025-12-24", rate: 0.7285 },
        { date: "2025-12-29", rate: 0.7299 },
      ],
    );

    assert.deepEqual(mappings, [
      {
        date: "2025-12-24",
        rateDate: "2025-12-24",
        fxRate: 0.7285,
        carriedForward: false,
        rowCount: 1,
      },
      {
        date: "2025-12-25",
        rateDate: "2025-12-24",
        fxRate: 0.7285,
        carriedForward: true,
        rowCount: 2,
      },
      {
        date: "2025-12-27",
        rateDate: "2025-12-24",
        fxRate: 0.7285,
        carriedForward: true,
        rowCount: 1,
      },
      {
        date: "2025-12-28",
        rateDate: "2025-12-24",
        fxRate: 0.7285,
        carriedForward: true,
        rowCount: 3,
      },
      {
        date: "2025-12-29",
        rateDate: "2025-12-29",
        fxRate: 0.7299,
        carriedForward: false,
        rowCount: 1,
      },
    ]);

    assert.deepEqual(mapDatesToRates([], [{ date: "2025-12-24", rate: 0.7285 }]), []);
    assert.throws(() => mapDatesToRates([{ date: "2025-12-24", rowCount: 1 }], []), /without FX/);
    assert.throws(
      () =>
        mapDatesToRates(
          [{ date: "2023-05-31", rowCount: 1 }],
          [{ date: "2023-06-01", rate: 0.7417 }],
        ),
      /No published CAD\/USD rate on or before 2023-05-31/,
    );
    assert.throws(
      () =>
        mapDatesToRates(
          [{ date: "2023-02-29", rowCount: 1 }],
          [{ date: "2023-02-28", rate: 0.74 }],
        ),
      /Invalid transaction date/,
    );
    assert.throws(
      () =>
        mapDatesToRates(
          [{ date: "2023-06-16", rowCount: 0 }],
          [{ date: "2023-06-16", rate: 0.75 }],
        ),
      /Invalid row count/,
    );
    assert.throws(
      () =>
        mapDatesToRates([{ date: "2023-06-16", rowCount: 1 }], [{ date: "2023-06-16", rate: 15 }]),
      /Invalid FX observation entry/,
    );
  });

  it("builds idempotent WHERE currency = 'CAD' AND fx_rate IS NULL SQL statements", () => {
    const sqls = buildCadFxUpdateStatements([
      {
        date: "2023-06-16",
        rateDate: "2023-06-16",
        fxRate: 0.7573,
        carriedForward: false,
        rowCount: 2,
      },
    ]);
    assert.deepEqual(sqls, [
      "UPDATE transactions SET fx_rate = 0.7573 WHERE currency = 'CAD' AND fx_rate IS NULL AND date = '2023-06-16';",
    ]);

    assert.throws(
      () =>
        buildCadFxUpdateStatements([
          {
            date: "2023-02-29",
            rateDate: "2023-02-28",
            fxRate: 0.75,
            carriedForward: true,
            rowCount: 1,
          },
        ]),
      /invalid date/,
    );
    assert.throws(
      () =>
        buildCadFxUpdateStatements([
          {
            date: "2023-06-16",
            rateDate: "2023-06-16",
            fxRate: -0.5,
            carriedForward: false,
            rowCount: 1,
          },
        ]),
      /invalid fx_rate/,
    );
  });
});

describe("CAD FX backfill integration with SQLite schema 0009", () => {
  it("previews with --dry-run, writes 0600 audit artifact, applies idempotently, and feeds USD totals", async (t) => {
    const db = createTestDatabase();
    t.after(() => db.close());

    const artifactsDir = createTempDir(t);
    const insertTx = db.prepare(`
      INSERT INTO transactions (
        id, user_id, date, card, parent_bucket, subcategory, merchant, gross_amount, reimbursement, currency, fx_rate
      ) VALUES (?, 'usr_default', ?, 'RBC', ?, ?, ?, ?, 0, ?, ?);
    `);

    // Unrated CAD rows across business day, Saturday, and holiday
    insertTx.run(
      "cad_unrated_1",
      "2023-06-16",
      "Guilt-Free",
      "Dining",
      "Bistro",
      100.0,
      "CAD",
      null,
    );
    insertTx.run(
      "cad_unrated_2",
      "2023-06-17",
      "Fixed Costs",
      "Groceries",
      "Metro",
      50.0,
      "CAD",
      null,
    );
    insertTx.run(
      "cad_unrated_3",
      "2023-06-19",
      "Guilt-Free",
      "Coffee & Snacks",
      "Cafe",
      10.0,
      "CAD",
      null,
    );
    // Pre-rated CAD row that must remain untouched
    insertTx.run(
      "cad_rated_existing",
      "2023-06-16",
      "Savings",
      "Travel Fund",
      "Rail",
      200.0,
      "CAD",
      0.72,
    );
    // USD row whose fx_rate must stay NULL
    insertTx.run("usd_row", "2023-06-16", "Guilt-Free", "Dining", "Diner", 40.0, "USD", null);
    // Rated TWD row that must remain untouched
    insertTx.run(
      "twd_row",
      "2023-06-16",
      "Guilt-Free",
      "Dining",
      "Night Market",
      300,
      "TWD",
      0.032,
    );

    const client = new MemoryCadFxDatabaseClient(db);
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      fetchCalls += 1;
      assert.ok(String(input).includes("start_date=2023-06-02"));
      assert.ok(String(input).includes("end_date=2023-06-19"));
      return new Response(
        JSON.stringify({
          observations: [
            { d: "2023-06-15", FXCADUSD: { v: "0.7524" } },
            { d: "2023-06-16", FXCADUSD: { v: "0.7573" } },
            { d: "2023-06-19", FXCADUSD: { v: "0.7568" } },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const dryRunResult = await runCadFxBackfill({
      client,
      dryRun: true,
      artifactsDir,
      runId: "test-dry-run",
      now: new Date("2026-12-06T12:00:00Z"),
      fetchImpl: mockFetch,
    });

    assert.equal(fetchCalls, 1);
    assert.equal(dryRunResult.artifact.mode, "dry-run");
    assert.equal(dryRunResult.artifact.summary.distinctDates, 3);
    assert.equal(dryRunResult.artifact.summary.exactMatches, 2);
    assert.equal(dryRunResult.artifact.summary.carriedForwardDates, 1);
    assert.equal(dryRunResult.artifact.summary.unratedRowsBefore, 3);
    assert.equal(dryRunResult.artifact.summary.unratedRowsAfter, 3);
    assert.equal(dryRunResult.batchesExecuted, 0);

    // Confirm file permissions and absence of sensitive fields
    const mode = statSync(dryRunResult.artifactPath).mode & 0o777;
    assert.equal(mode, 0o600);
    const artifactRaw = readFileSync(dryRunResult.artifactPath, "utf-8");
    assert.equal(artifactRaw.includes("Bistro"), false);
    assert.equal(artifactRaw.includes("usr_default"), false);

    // Wait-state check: DB still has 3 unrated rows after dry run
    assert.equal(await client.queryUnratedCadCount(), 3);

    // Apply run (using pre-existing unrated dates: 2023-06-16 (Fri), 2023-06-17 (Sat), 2023-06-19 (Mon))
    // Insert a holiday row 2023-06-18 (Sun) so we test multiple carry-forwards
    insertTx.run(
      "cad_unrated_4",
      "2023-06-18",
      "Guilt-Free",
      "Shopping",
      "Shop",
      20.0,
      "CAD",
      null,
    );
    const applyResult = await runCadFxBackfill({
      client,
      dryRun: false,
      artifactsDir,
      runId: "test-apply",
      now: new Date("2026-12-06T12:05:00Z"),
      fetchImpl: mockFetch,
    });

    assert.equal(fetchCalls, 2);
    assert.equal(applyResult.artifact.mode, "apply");
    assert.equal(applyResult.artifact.summary.distinctDates, 4);
    assert.equal(applyResult.artifact.summary.exactMatches, 2);
    assert.equal(applyResult.artifact.summary.carriedForwardDates, 2);
    assert.equal(applyResult.artifact.summary.unratedRowsBefore, 4);
    assert.equal(applyResult.artifact.summary.unratedRowsAfter, 0);
    assert.equal(applyResult.batchesExecuted, 1);

    const rows = (
      db.prepare("SELECT id, currency, fx_rate FROM transactions ORDER BY id ASC;").all() as Array<{
        id: string;
        currency: string;
        fx_rate: number | null;
      }>
    ).map((row) => ({ ...row }));
    assert.deepEqual(rows, [
      { id: "cad_rated_existing", currency: "CAD", fx_rate: 0.72 },
      { id: "cad_unrated_1", currency: "CAD", fx_rate: 0.7573 },
      { id: "cad_unrated_2", currency: "CAD", fx_rate: 0.7573 },
      { id: "cad_unrated_3", currency: "CAD", fx_rate: 0.7568 },
      { id: "cad_unrated_4", currency: "CAD", fx_rate: 0.7573 },
      { id: "twd_row", currency: "TWD", fx_rate: 0.032 },
      { id: "usd_row", currency: "USD", fx_rate: null },
    ]);

    // Check select_month_summary includes backfilled CAD USD values
    const summaryRows = db.prepare(SELECT_MONTH_SUMMARY_SQL).all("2023-06") as Array<{
      month_net_spend: number;
      month_count: number;
    }>;
    // USD 40 + TWD 300*0.032 (9.60) + CAD 100*0.7573 (75.73) + 50*0.7573 (37.87) + 10*0.7568 (7.57) + 20*0.7573 (15.15) + 200*0.72 (144.00) = 329.92
    assert.equal(summaryRows[0]?.month_net_spend, 329.92);
    assert.equal(summaryRows[0]?.month_count, 7);

    // Repeat run is a strict idempotent no-op without calling fetch
    const repeatResult = await runCadFxBackfill({
      client,
      dryRun: false,
      artifactsDir,
      runId: "test-repeat",
      fetchImpl: mockFetch,
    });
    assert.equal(fetchCalls, 2);
    assert.equal(repeatResult.artifact.summary.unratedRowsBefore, 0);
    assert.equal(repeatResult.artifact.summary.unratedRowsAfter, 0);
    assert.equal(repeatResult.batchesExecuted, 0);
  });

  it("refuses apply when migration 0009 is not applied", async (t) => {
    const db = createTestDatabase();
    t.after(() => db.close());

    // Downgrade trigger back to 0008 behavior in memory
    db.exec(`
      DROP TRIGGER validate_fx_rate_currency_update;
      CREATE TRIGGER validate_fx_rate_currency_update
      BEFORE UPDATE OF currency, fx_rate ON transactions
      WHEN NEW.currency IN ('USD', 'CAD') AND NEW.fx_rate IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'USD and CAD transactions cannot have an fx_rate');
      END;
    `);
    db.prepare(`
      INSERT INTO transactions (
        id, user_id, date, card, parent_bucket, subcategory, merchant, gross_amount, reimbursement, currency, fx_rate
      ) VALUES ('cad_blocked', 'usr_default', '2023-06-16', 'RBC', 'Guilt-Free', 'Dining', 'Bistro', 10.0, 0, 'CAD', NULL);
    `).run();

    const artifactsDir = createTempDir(t);
    const client = new MemoryCadFxDatabaseClient(db);
    await assert.rejects(
      runCadFxBackfill({
        client,
        dryRun: false,
        artifactsDir,
        observations: [{ date: "2023-06-16", rate: 0.7573 }],
      }),
      new RegExp(REQUIRED_CAD_FX_MIGRATION),
    );
  });

  it("reads d1_migrations table when present and chunks large batch executions", async (t) => {
    const db = createTestDatabase();
    t.after(() => db.close());
    db.exec(
      `CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
       INSERT INTO d1_migrations (name) VALUES ('0009_allow_fx_rate_on_cad.sql');`,
    );

    const client = new MemoryCadFxDatabaseClient(db);
    assert.deepEqual(await client.queryMigrations(), ["0009_allow_fx_rate_on_cad.sql"]);
    assert.deepEqual(await client.executeBatch([]), { success: true, stdout: "" });

    const insert = db.prepare(`
      INSERT INTO transactions (
        id, user_id, date, card, parent_bucket, subcategory, merchant, gross_amount, reimbursement, currency, fx_rate
      ) VALUES (?, 'usr_default', ?, 'RBC', 'Guilt-Free', 'Dining', 'Cafe', 5.0, 0, 'CAD', NULL);
    `);
    const observations = [];
    for (let index = 0; index < 55; index += 1) {
      const day = shiftIsoDate("2024-01-01", index);
      insert.run(`cad_${index}`, day);
      observations.push({ date: day, rate: 0.74 });
    }

    const artifactsDir = createTempDir(t);
    const result = await runCadFxBackfill({
      client,
      dryRun: false,
      artifactsDir,
      observations,
    });
    assert.equal(result.statementsPlanned, 55);
    assert.equal(result.batchesExecuted, 2);
    assert.equal(result.artifact.summary.unratedRowsAfter, 0);
  });

  it("writes audit artifacts atomically with 0600 permissions and validates runId containment", (t) => {
    const dir = createTempDir(t);
    const makeArtifact = (runId: string, rowsTargeted: number) => ({
      runId,
      timestamp: "2026-12-06T00:00:00.000Z",
      mode: "dry-run" as const,
      target: "memory" as const,
      source: {
        provider: "bank_of_canada_valet" as const,
        series: "FXCADUSD" as const,
        url: null,
        fetchStartDate: null,
        fetchEndDate: null,
        maxEligibleDate: "2026-12-05",
        observationsLoaded: 0,
      },
      summary: {
        distinctDates: 0,
        exactMatches: 0,
        carriedForwardDates: 0,
        skippedDatesCount: 0,
        skippedRows: 0,
        unratedRowsBefore: rowsTargeted,
        unratedRowsAfter: rowsTargeted,
        verificationStatus: "skipped" as const,
        rowsTargeted,
        statementsPlanned: 0,
        batchesExecuted: 0,
        minFxRate: null,
        maxFxRate: null,
      },
      skippedDates: [],
      mappings: [],
    });

    const firstPath = writeCadFxAuditArtifact(dir, makeArtifact("manual-check", 1));
    assert.equal(firstPath, join(dir, "cad-fx-manual-check.json"));
    assert.equal(statSync(firstPath).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(firstPath, "utf-8")).summary.rowsTargeted, 1);

    // Repeat write atomically replaces target file without leaving temporary files behind.
    writeCadFxAuditArtifact(dir, makeArtifact("manual-check", 2));
    assert.equal(JSON.parse(readFileSync(firstPath, "utf-8")).summary.rowsTargeted, 2);
    assert.deepEqual(readdirSync(dir), ["cad-fx-manual-check.json"]);

    for (const badRunId of ["../escape", "nested/id", "..", ".", "bad id"]) {
      assert.throws(
        () => writeCadFxAuditArtifact(dir, makeArtifact(badRunId, 0)),
        /Invalid audit artifact runId/,
      );
    }

    // Rename failure removes temporary file and preserves failure.
    mkdirSync(join(dir, "cad-fx-rename-fail.json"));
    assert.throws(() => writeCadFxAuditArtifact(dir, makeArtifact("rename-fail", 1)));
    assert.deepEqual(
      readdirSync(dir).filter((entry) => entry.endsWith(".tmp")),
      [],
    );
  });

  it("rejects invalid maxEligibleDate and invalid database dates", async (t) => {
    const artifactsDir = createTempDir(t);
    const badDateClient: CadFxDatabaseClient = {
      target: "memory",
      queryMigrations: async () => [REQUIRED_CAD_FX_MIGRATION],
      queryUnratedCadDates: async () => [{ date: "not-a-date", rowCount: 1 }],
      queryUnratedCadCount: async () => 1,
      executeBatch: async () => ({ success: true, stdout: "ok" }),
    };

    await assert.rejects(
      runCadFxBackfill({
        client: badDateClient,
        dryRun: true,
        artifactsDir,
        maxEligibleDate: "2023-02-29",
      }),
      /Invalid maxEligibleDate/,
    );
    await assert.rejects(
      runCadFxBackfill({
        client: badDateClient,
        dryRun: true,
        artifactsDir,
        maxEligibleDate: "2026-12-05",
      }),
      /Invalid transaction date/,
    );
  });

  it("skips today and future dates while allowing completed weekend carry-forward", async (t) => {
    const db = createTestDatabase();
    t.after(() => db.close());

    const insert = db.prepare(`
      INSERT INTO transactions (
        id, user_id, date, card, parent_bucket, subcategory, merchant, gross_amount, reimbursement, currency, fx_rate
      ) VALUES (?, 'usr_default', ?, 'RBC', 'Guilt-Free', 'Dining', 'Cafe', 25.0, 0, 'CAD', NULL);
    `);
    insert.run("cad_saturday", "2026-12-05");
    insert.run("cad_today", "2026-12-06");
    insert.run("cad_future", "2026-12-08");

    const artifactsDir = createTempDir(t);
    const client = new MemoryCadFxDatabaseClient(db);
    let fetchCalls = 0;
    const result = await runCadFxBackfill({
      client,
      dryRun: false,
      artifactsDir,
      runId: "cutoff-mixed",
      now: new Date("2026-12-06T12:00:00Z"),
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({ observations: [{ d: "2026-12-04", FXCADUSD: { v: "0.7036" } }] }),
          { status: 200 },
        );
      },
    });

    assert.equal(fetchCalls, 1);
    assert.equal(result.artifact.source.maxEligibleDate, "2026-12-05");
    assert.equal(result.artifact.summary.distinctDates, 1);
    assert.equal(result.artifact.summary.carriedForwardDates, 1);
    assert.equal(result.artifact.summary.skippedDatesCount, 2);
    assert.equal(result.artifact.summary.skippedRows, 2);
    assert.equal(result.artifact.summary.unratedRowsBefore, 3);
    assert.equal(result.artifact.summary.unratedRowsAfter, 2);
    assert.equal(result.artifact.summary.verificationStatus, "verified");

    // When all remaining dates exceed cutoff, skip fetch and SQL writes cleanly.
    const repeat = await runCadFxBackfill({
      client,
      dryRun: false,
      artifactsDir,
      runId: "cutoff-only-future",
      now: new Date("2026-12-06T12:00:00Z"),
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("Should not fetch when no eligible dates remain");
      },
    });
    assert.equal(fetchCalls, 1);
    assert.equal(repeat.statementsPlanned, 0);
    assert.equal(repeat.artifact.summary.skippedRows, 2);
    assert.equal(repeat.artifact.summary.unratedRowsAfter, 2);
    assert.equal(repeat.artifact.summary.verificationStatus, "skipped");
  });

  it("enforces confirmRemote programmatically and preserves audit mappings when a mid-run batch fails", async (t) => {
    const artifactsDir = createTempDir(t);
    const remoteClient: CadFxDatabaseClient = {
      target: "remote",
      queryMigrations: async () => [REQUIRED_CAD_FX_MIGRATION],
      queryUnratedCadDates: async () => [
        { date: "2024-01-01", rowCount: 1 },
        ...Array.from({ length: 50 }, (_, index) => ({
          date: shiftIsoDate("2024-01-02", index),
          rowCount: 1,
        })),
      ],
      queryUnratedCadCount: async () => 51,
      executeBatch: async () => ({ success: true, stdout: "ok" }),
    };

    await assert.rejects(
      runCadFxBackfill({
        client: remoteClient,
        dryRun: false,
        artifactsDir,
        runId: "remote-unconfirmed",
      }),
      /confirmRemote: true/,
    );

    let batchAttempts = 0;
    const partialFailClient: CadFxDatabaseClient = {
      target: "remote",
      queryMigrations: async () => [REQUIRED_CAD_FX_MIGRATION],
      queryUnratedCadDates: remoteClient.queryUnratedCadDates,
      queryUnratedCadCount: async () => 1,
      executeBatch: async () => {
        batchAttempts += 1;
        if (batchAttempts === 2) {
          throw new Error("simulated batch 2 failure");
        }
        return { success: true, stdout: "ok" };
      },
    };
    const observations = Array.from({ length: 51 }, (_, index) => ({
      date: shiftIsoDate("2024-01-01", index),
      rate: 0.74,
    }));

    await assert.rejects(
      runCadFxBackfill({
        client: partialFailClient,
        dryRun: false,
        confirmRemote: true,
        artifactsDir,
        runId: "partial-fail",
        observations,
      }),
      /simulated batch 2 failure/,
    );

    const saved = JSON.parse(readFileSync(join(artifactsDir, "cad-fx-partial-fail.json"), "utf-8"));
    assert.equal(saved.mappings.length, 51);
    assert.equal(saved.summary.batchesExecuted, 1);
    assert.equal(saved.summary.unratedRowsAfter, 1);
    assert.equal(saved.summary.verificationStatus, "incomplete");

    // Batch returning { success: false } also fails closed and queries remaining count.
    const falseResultClient: CadFxDatabaseClient = {
      target: "local",
      queryMigrations: async () => [REQUIRED_CAD_FX_MIGRATION],
      queryUnratedCadDates: async () => [{ date: "2024-01-01", rowCount: 1 }],
      queryUnratedCadCount: async () => {
        throw new Error("count unavailable");
      },
      executeBatch: async () => ({ success: false, stdout: "batch rejected" }),
    };
    await assert.rejects(
      runCadFxBackfill({
        client: falseResultClient,
        dryRun: false,
        artifactsDir,
        runId: "false-result-fail",
        observations: [{ date: "2024-01-01", rate: 0.74 }],
      }),
      /batch 1 reported failure/,
    );
    const falseSaved = JSON.parse(
      readFileSync(join(artifactsDir, "cad-fx-false-result-fail.json"), "utf-8"),
    );
    assert.equal(falseSaved.summary.batchesExecuted, 0);
    assert.equal(falseSaved.summary.unratedRowsAfter, null);
    assert.equal(falseSaved.summary.verificationStatus, "incomplete");

    // Post-batch verification failure preserves committed batch count and marks verification incomplete.
    const verifyFailClient: CadFxDatabaseClient = {
      target: "local",
      queryMigrations: async () => [REQUIRED_CAD_FX_MIGRATION],
      queryUnratedCadDates: async () => [{ date: "2024-01-01", rowCount: 2 }],
      queryUnratedCadCount: async () => {
        throw new Error("verification timeout");
      },
      executeBatch: async () => ({ success: true, stdout: "ok" }),
    };
    await assert.rejects(
      runCadFxBackfill({
        client: verifyFailClient,
        dryRun: false,
        artifactsDir,
        runId: "verify-fail",
        observations: [{ date: "2024-01-01", rate: 0.74 }],
      }),
      /verification timeout/,
    );
    const verifyFailSaved = JSON.parse(
      readFileSync(join(artifactsDir, "cad-fx-verify-fail.json"), "utf-8"),
    );
    assert.equal(verifyFailSaved.summary.batchesExecuted, 1);
    assert.equal(verifyFailSaved.summary.unratedRowsAfter, null);
    assert.equal(verifyFailSaved.summary.verificationStatus, "incomplete");
  });
});

describe("WranglerCadFxDatabaseClient and CLI parsing", () => {
  it("targets --remote and --local flags explicitly, cleans temp files, and rethrows batch failures", async () => {
    const commands: string[][] = [];
    let observedTempFilePath = "";
    const client = new WranglerCadFxDatabaseClient("remote", (cmd, args) => {
      assert.equal(cmd, "pnpm");
      assert.ok(args.includes("--remote"));
      assert.equal(args.includes("--local"), false);
      commands.push([...args]);
      if (args.includes("--file")) {
        observedTempFilePath = args[args.indexOf("--file") + 1] ?? "";
        assert.match(
          readFileSync(observedTempFilePath, "utf-8"),
          /UPDATE transactions SET fx_rate/,
        );
        return "ok";
      }
      const sql = args[args.length - 1] ?? "";
      if (sql.includes("FROM d1_migrations")) {
        return JSON.stringify([{ results: [{ name: REQUIRED_CAD_FX_MIGRATION }] }]);
      }
      if (sql.includes("GROUP BY date")) {
        return JSON.stringify([{ results: [{ date: "2023-06-16", row_count: 2 }] }]);
      }
      return JSON.stringify([{ results: [{ count: 2 }] }]);
    });

    assert.deepEqual(await client.queryMigrations(), [REQUIRED_CAD_FX_MIGRATION]);
    assert.deepEqual(await client.queryUnratedCadDates(), [{ date: "2023-06-16", rowCount: 2 }]);
    assert.equal(await client.queryUnratedCadCount(), 2);
    assert.deepEqual(await client.executeBatch([]), { success: true, stdout: "" });

    const batchRes = await client.executeBatch([
      "UPDATE transactions SET fx_rate = 0.7573 WHERE currency = 'CAD' AND fx_rate IS NULL AND date = '2023-06-16';",
    ]);
    assert.equal(batchRes.success, true);
    assert.ok(observedTempFilePath.length > 0);
    assert.throws(() => statSync(observedTempFilePath));
    assert.equal(commands.length, 4);

    let failedTempFile = "";
    const failingLocalClient = new WranglerCadFxDatabaseClient("local", (cmd, args) => {
      assert.equal(cmd, "pnpm");
      assert.ok(args.includes("--local"));
      assert.equal(args.includes("--remote"), false);
      failedTempFile = args[args.indexOf("--file") + 1] ?? "";
      throw new Error("wrangler execute failed");
    });

    await assert.rejects(
      failingLocalClient.executeBatch([
        "UPDATE transactions SET fx_rate = 0.7573 WHERE currency = 'CAD' AND fx_rate IS NULL AND date = '2023-06-16';",
      ]),
      /wrangler execute failed/,
    );
    assert.ok(failedTempFile.length > 0);
    assert.throws(() => statSync(failedTempFile));
  });

  it("validates CLI argument combinations safely", () => {
    assert.equal(parseCadFxCliArgs(["--help"]).help, true);
    assert.match(formatCadFxHelp(), /--dry-run/);

    assert.deepEqual(parseCadFxCliArgs(["--dry-run"]), {
      help: false,
      dryRun: true,
      target: "local",
      yes: false,
      artifactsDir: undefined,
    });
    assert.deepEqual(parseCadFxCliArgs(["--local", "--artifacts-dir", "/tmp/out"]), {
      help: false,
      dryRun: false,
      target: "local",
      yes: false,
      artifactsDir: "/tmp/out",
    });
    assert.deepEqual(parseCadFxCliArgs(["--remote", "--dry-run"]), {
      help: false,
      dryRun: true,
      target: "remote",
      yes: false,
      artifactsDir: undefined,
    });
    assert.deepEqual(parseCadFxCliArgs(["--remote", "--yes"]), {
      help: false,
      dryRun: false,
      target: "remote",
      yes: true,
      artifactsDir: undefined,
    });

    assert.throws(() => parseCadFxCliArgs([]), /Specify --local or --remote/);
    assert.throws(() => parseCadFxCliArgs(["--local", "--remote"]), /not both/);
    assert.throws(() => parseCadFxCliArgs(["--remote"]), /require --yes/);
    assert.throws(() => parseCadFxCliArgs(["extra"]), /Unexpected positional/);
  });

  it("runs CLI entrypoint for --help and injected client execution", async (t) => {
    const db = createTestDatabase();
    t.after(() => db.close());
    db.prepare(`
      INSERT INTO transactions (
        id, user_id, date, card, parent_bucket, subcategory, merchant, gross_amount, reimbursement, currency, fx_rate
      ) VALUES ('cli_cad', 'usr_default', '2023-06-16', 'RBC', 'Guilt-Free', 'Dining', 'Bistro', 20, 0, 'CAD', NULL);
    `).run();

    const artifactsDir = createTempDir(t);
    const logs: string[] = [];
    const clientFactory = (target: "local" | "remote"): CadFxDatabaseClient => {
      assert.equal(target, "local");
      return new MemoryCadFxDatabaseClient(db);
    };

    const helpExit = await runCadFxCli(["--help"], { log: (m) => logs.push(m) });
    assert.equal(helpExit, 0);
    assert.match(logs[0] ?? "", /Usage: node scripts\/backfill-cad-fx\.ts/);

    logs.length = 0;
    const applyExit = await runCadFxCli(["--local", "--artifacts-dir", artifactsDir], {
      clientFactory,
      log: (m) => logs.push(m),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ observations: [{ d: "2023-06-16", FXCADUSD: { v: "0.7573" } }] }),
          { status: 200 },
        ),
    });
    assert.equal(applyExit, 0);
    assert.ok(logs.some((line) => line.includes("Unrated rows after   : 0")));
    assert.ok(logs.some((line) => line.includes("FX rate range        : 0.7573 .. 0.7573")));

    const incompleteClient: CadFxDatabaseClient = {
      target: "local",
      queryMigrations: async () => [REQUIRED_CAD_FX_MIGRATION],
      queryUnratedCadDates: async () => [{ date: "2023-06-16", rowCount: 1 }],
      queryUnratedCadCount: async () => 1,
      executeBatch: async () => ({ success: true, stdout: "ok" }),
    };
    const incompleteExit = await runCadFxCli(["--local", "--artifacts-dir", artifactsDir], {
      clientFactory: () => incompleteClient,
      log: (m) => logs.push(m),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ observations: [{ d: "2023-06-16", FXCADUSD: { v: "0.7573" } }] }),
          { status: 200 },
        ),
    });
    assert.equal(incompleteExit, 1);

    logs.length = 0;
    const futureOnlyClient: CadFxDatabaseClient = {
      target: "local",
      queryMigrations: async () => [REQUIRED_CAD_FX_MIGRATION],
      queryUnratedCadDates: async () => [{ date: "2099-01-01", rowCount: 2 }],
      queryUnratedCadCount: async () => 2,
      executeBatch: async () => ({ success: true, stdout: "ok" }),
    };
    const skippedExit = await runCadFxCli(
      ["--dry-run", "--local", "--artifacts-dir", artifactsDir],
      {
        clientFactory: () => futureOnlyClient,
        log: (m) => logs.push(m),
      },
    );
    assert.equal(skippedExit, 0);
    assert.ok(logs.some((line) => line.includes("Skipped (> cutoff)")));
  });
});
