import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type CommandRunner, escapeSqlLiteral, parseJsonOutput } from "./db.ts";
import type { BackfillTarget } from "./types.ts";

export const BOC_VALET_FXCADUSD_URL =
  "https://www.bankofcanada.ca/valet/observations/FXCADUSD/json";
export const CAD_FX_LOOKBACK_DAYS = 14;
export const CAD_FX_MAX_RATE = 10;
export const CAD_FX_BATCH_SIZE = 50;
export const REQUIRED_CAD_FX_MIGRATION = "0009_allow_fx_rate_on_cad.sql";

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const SAFE_RUN_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const NUMERIC_RATE_STRING_PATTERN = /^\d+(?:\.\d+)?$/;

export interface UnratedCadDateGroup {
  readonly date: string;
  readonly rowCount: number;
}

export interface FxRateObservation {
  readonly date: string;
  readonly rate: number;
}

export interface DateRateMapping {
  readonly date: string;
  readonly rateDate: string;
  readonly fxRate: number;
  readonly carriedForward: boolean;
  readonly rowCount: number;
}

export interface CadFxAuditArtifact {
  readonly runId: string;
  readonly timestamp: string;
  readonly mode: "dry-run" | "apply";
  readonly target: BackfillTarget;
  readonly source: {
    readonly provider: "bank_of_canada_valet";
    readonly series: "FXCADUSD";
    readonly url: string | null;
    readonly fetchStartDate: string | null;
    readonly fetchEndDate: string | null;
    readonly maxEligibleDate: string;
    readonly observationsLoaded: number;
  };
  readonly summary: {
    readonly distinctDates: number;
    readonly exactMatches: number;
    readonly carriedForwardDates: number;
    readonly skippedDatesCount: number;
    readonly skippedRows: number;
    readonly unratedRowsBefore: number;
    readonly unratedRowsAfter: number | null;
    readonly verificationStatus: "skipped" | "verified" | "incomplete";
    readonly rowsTargeted: number;
    readonly statementsPlanned: number;
    readonly batchesExecuted: number;
    readonly minFxRate: number | null;
    readonly maxFxRate: number | null;
  };
  readonly skippedDates: readonly UnratedCadDateGroup[];
  readonly mappings: readonly DateRateMapping[];
}

export interface CadFxDatabaseClient {
  readonly target: BackfillTarget;
  queryMigrations(): Promise<string[]>;
  queryUnratedCadDates(): Promise<UnratedCadDateGroup[]>;
  queryUnratedCadCount(): Promise<number>;
  executeBatch(statements: string[]): Promise<{ success: boolean; stdout: string }>;
}

export interface CadFxBackfillOptions {
  readonly client: CadFxDatabaseClient;
  readonly dryRun: boolean;
  readonly confirmRemote?: boolean;
  readonly artifactsDir?: string;
  readonly runId?: string;
  readonly now?: Date;
  readonly maxEligibleDate?: string;
  readonly fetchImpl?: typeof fetch;
  readonly observations?: readonly FxRateObservation[];
}

export interface CadFxBackfillResult {
  readonly artifact: CadFxAuditArtifact;
  readonly artifactPath: string;
  readonly statementsPlanned: number;
  readonly batchesExecuted: number;
}

/** Reports whether a string is a valid calendar YYYY-MM-DD date. */
export function isIsoDate(value: string): boolean {
  const match = ISO_DATE_PATTERN.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

/** Shifts a validated YYYY-MM-DD calendar date by deltaDays in UTC. */
export function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const match = ISO_DATE_PATTERN.exec(isoDate);
  if (!match || !isIsoDate(isoDate)) {
    throw new Error(`Invalid ISO calendar date: ${isoDate}`);
  }
  if (!Number.isInteger(deltaDays)) {
    throw new Error(`deltaDays must be an integer, received ${deltaDays}`);
  }
  const shifted = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays),
  );
  return shifted.toISOString().slice(0, 10);
}

/** Builds the Bank of Canada Valet API URL for inclusive start and end dates. */
export function buildBocValetUrl(startDate: string, endDate: string): string {
  if (!isIsoDate(startDate) || !isIsoDate(endDate)) {
    throw new Error(`Invalid Valet query range: ${startDate} to ${endDate}`);
  }
  if (startDate > endDate) {
    throw new Error(`Valet startDate (${startDate}) cannot follow endDate (${endDate})`);
  }
  const params = new URLSearchParams({
    start_date: startDate,
    end_date: endDate,
  });
  return `${BOC_VALET_FXCADUSD_URL}?${params.toString()}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses and validates Bank of Canada Valet FXCADUSD JSON observations in ascending date order. */
export function parseBocValetObservations(payload: unknown): FxRateObservation[] {
  if (!isPlainRecord(payload) || !Array.isArray(payload.observations)) {
    throw new Error("Malformed Bank of Canada Valet response: missing observations array");
  }

  const byDate = new Map<string, number>();
  for (const entry of payload.observations) {
    if (!isPlainRecord(entry)) {
      throw new Error("Malformed Bank of Canada Valet observation entry");
    }
    const rawDate = entry.d;
    if (typeof rawDate !== "string" || !isIsoDate(rawDate)) {
      throw new Error(`Invalid Bank of Canada observation date: ${String(rawDate)}`);
    }
    const seriesEntry = entry.FXCADUSD;
    if (!isPlainRecord(seriesEntry)) {
      throw new Error(`Missing FXCADUSD value for observation date ${rawDate}`);
    }
    const rawRate = seriesEntry.v;
    let rate: number;
    if (typeof rawRate === "number") {
      rate = rawRate;
    } else if (typeof rawRate === "string" && NUMERIC_RATE_STRING_PATTERN.test(rawRate.trim())) {
      rate = Number(rawRate.trim());
    } else {
      throw new Error(`Invalid FXCADUSD rate format for ${rawDate}: ${JSON.stringify(rawRate)}`);
    }
    if (!Number.isFinite(rate) || rate <= 0 || rate > CAD_FX_MAX_RATE) {
      throw new Error(
        `Invalid FXCADUSD rate for ${rawDate}: ${String(rawRate)} (expected positive <= ${CAD_FX_MAX_RATE})`,
      );
    }
    byDate.set(rawDate, rate);
  }

  const observations = Array.from(byDate.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, rate]) => ({ date, rate }));

  if (observations.length === 0) {
    throw new Error("Bank of Canada Valet API returned zero FXCADUSD observations");
  }
  return observations;
}

/** Fetches historical CAD->USD daily rates from Bank of Canada Valet API. */
export async function fetchBocCadUsdRates(
  startDate: string,
  endDate: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ url: string; observations: FxRateObservation[] }> {
  const url = buildBocValetUrl(startDate, endDate);
  const response = await fetchImpl(url, {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(
      `Bank of Canada Valet API request failed (${response.status} ${response.statusText}) for ${url}`,
    );
  }
  const payload: unknown = await response.json();
  return {
    url,
    observations: parseBocValetObservations(payload),
  };
}

/** Maps each distinct transaction date to its exact or nearest prior business-day rate. */
export function mapDatesToRates(
  groups: readonly UnratedCadDateGroup[],
  observations: readonly FxRateObservation[],
): DateRateMapping[] {
  if (groups.length === 0) {
    return [];
  }
  if (observations.length === 0) {
    throw new Error("Cannot map CAD dates without FX observations");
  }

  const sortedObservations = [...observations].sort((a, b) => a.date.localeCompare(b.date));
  for (const obs of sortedObservations) {
    if (
      !isIsoDate(obs.date) ||
      !Number.isFinite(obs.rate) ||
      obs.rate <= 0 ||
      obs.rate > CAD_FX_MAX_RATE
    ) {
      throw new Error(`Invalid FX observation entry: ${obs.date} -> ${obs.rate}`);
    }
  }

  const sortedGroups = [...groups].sort((a, b) => a.date.localeCompare(b.date));
  const mappings: DateRateMapping[] = [];
  let obsIndex = 0;

  for (const group of sortedGroups) {
    if (!isIsoDate(group.date)) {
      throw new Error(`Invalid transaction date in database: ${group.date}`);
    }
    if (!Number.isInteger(group.rowCount) || group.rowCount <= 0) {
      throw new Error(`Invalid row count for date ${group.date}: ${group.rowCount}`);
    }

    while (
      obsIndex + 1 < sortedObservations.length &&
      sortedObservations[obsIndex + 1].date <= group.date
    ) {
      obsIndex += 1;
    }

    const candidate = sortedObservations[obsIndex];
    if (candidate.date > group.date) {
      throw new Error(
        `No published CAD/USD rate on or before ${group.date} (earliest observation is ${candidate.date})`,
      );
    }

    mappings.push({
      date: group.date,
      rateDate: candidate.date,
      fxRate: candidate.rate,
      carriedForward: candidate.date !== group.date,
      rowCount: group.rowCount,
    });
  }

  return mappings;
}

/** Generates idempotent SQL updates targeting only unrated CAD transactions by date. */
export function buildCadFxUpdateStatements(mappings: readonly DateRateMapping[]): string[] {
  return mappings.map((mapping) => {
    if (!isIsoDate(mapping.date)) {
      throw new Error(`Refusing SQL generation for invalid date: ${mapping.date}`);
    }
    if (
      !Number.isFinite(mapping.fxRate) ||
      mapping.fxRate <= 0 ||
      mapping.fxRate > CAD_FX_MAX_RATE
    ) {
      throw new Error(
        `Refusing SQL generation for invalid fx_rate on ${mapping.date}: ${mapping.fxRate}`,
      );
    }
    return `UPDATE transactions SET fx_rate = ${mapping.fxRate} WHERE currency = 'CAD' AND fx_rate IS NULL AND date = ${escapeSqlLiteral(mapping.date)};`;
  });
}

/** Validates runId containment and writes the audit JSON artifact atomically (mode 0600). */
export function writeCadFxAuditArtifact(
  artifactsDir: string,
  artifact: CadFxAuditArtifact,
): string {
  if (
    !SAFE_RUN_ID_PATTERN.test(artifact.runId) ||
    artifact.runId === "." ||
    artifact.runId === ".." ||
    artifact.runId.includes("..")
  ) {
    throw new Error(`Invalid audit artifact runId: ${artifact.runId}`);
  }
  const resolvedDir = resolve(artifactsDir);
  const artifactPath = resolve(resolvedDir, `cad-fx-${artifact.runId}.json`);
  const dirPrefix = resolvedDir.endsWith(sep) ? resolvedDir : `${resolvedDir}${sep}`;
  if (!artifactPath.startsWith(dirPrefix)) {
    throw new Error(`Artifact path escapes directory bounds: ${artifactPath}`);
  }

  mkdirSync(resolvedDir, { recursive: true });
  const tempPath = resolve(
    resolvedDir,
    `.cad-fx-${artifact.runId}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  const payload = JSON.stringify(artifact, null, 2);

  try {
    writeFileSync(tempPath, payload, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    renameSync(tempPath, artifactPath);
  } catch (error: unknown) {
    if (existsSync(tempPath)) {
      unlinkSync(tempPath);
    }
    throw error;
  }
  return artifactPath;
}

/** Wrangler D1 client for historical CAD FX rate querying and batched updates. */
export class WranglerCadFxDatabaseClient implements CadFxDatabaseClient {
  readonly target: "local" | "remote";
  private readonly runner: CommandRunner;

  constructor(target: "local" | "remote", runner?: CommandRunner) {
    this.target = target;
    this.runner =
      runner ??
      ((cmd, args) =>
        execFileSync(cmd, args, {
          encoding: "utf-8",
          stdio: ["pipe", "pipe", "pipe"],
          maxBuffer: 50 * 1024 * 1024,
        }));
  }

  private executeCommand(sql: string): string {
    return this.runner("pnpm", [
      "wrangler",
      "d1",
      "execute",
      "budget-db",
      `--${this.target}`,
      "--json",
      "--command",
      sql,
    ]);
  }

  async queryMigrations(): Promise<string[]> {
    const stdout = this.executeCommand("SELECT name FROM d1_migrations ORDER BY name ASC;");
    const parsed = parseJsonOutput<Array<{ results: Array<{ name: string }> }>>(stdout);
    const rows = parsed[0]?.results ?? [];
    return rows.map((row) => row.name);
  }

  async queryUnratedCadDates(): Promise<UnratedCadDateGroup[]> {
    const stdout = this.executeCommand(
      "SELECT date, COUNT(*) AS row_count FROM transactions WHERE currency = 'CAD' AND fx_rate IS NULL GROUP BY date ORDER BY date ASC;",
    );
    const parsed =
      parseJsonOutput<Array<{ results: Array<{ date: string; row_count: number }> }>>(stdout);
    const rows = parsed[0]?.results ?? [];
    return rows.map((row) => ({
      date: String(row.date),
      rowCount: Number(row.row_count),
    }));
  }

  async queryUnratedCadCount(): Promise<number> {
    const stdout = this.executeCommand(
      "SELECT COUNT(*) AS count FROM transactions WHERE currency = 'CAD' AND fx_rate IS NULL;",
    );
    const parsed = parseJsonOutput<Array<{ results: Array<{ count: number }> }>>(stdout);
    return Number(parsed[0]?.results[0]?.count ?? 0);
  }

  async executeBatch(statements: string[]): Promise<{ success: boolean; stdout: string }> {
    if (statements.length === 0) {
      return { success: true, stdout: "" };
    }
    const tempFile = join(
      tmpdir(),
      `snaptally-cad-fx-${Date.now()}-${Math.random().toString(36).slice(2)}.sql`,
    );
    writeFileSync(tempFile, statements.join("\n"), {
      encoding: "utf-8",
      mode: 0o600,
      flag: "wx",
    });

    try {
      const stdout = this.runner("pnpm", [
        "wrangler",
        "d1",
        "execute",
        "budget-db",
        `--${this.target}`,
        "--file",
        tempFile,
      ]);
      return { success: true, stdout };
    } finally {
      if (existsSync(tempFile)) {
        unlinkSync(tempFile);
      }
    }
  }
}

/** In-memory SQLite client for isolated CAD FX backfill unit and integration testing. */
export class MemoryCadFxDatabaseClient implements CadFxDatabaseClient {
  readonly target: BackfillTarget = "memory";
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  async queryMigrations(): Promise<string[]> {
    try {
      const rows = this.db
        .prepare("SELECT name FROM d1_migrations ORDER BY name ASC;")
        .all() as Array<{ name: string }>;
      if (rows.length > 0) {
        return rows.map((row) => row.name);
      }
    } catch {
      // Pure SQLite test databases apply migrations directly without d1_migrations.
    }

    const trigger = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?;")
      .get("validate_fx_rate_currency_update") as { sql: string | null } | undefined;

    if (trigger?.sql && !trigger.sql.includes("'CAD'")) {
      return [REQUIRED_CAD_FX_MIGRATION];
    }
    return [];
  }

  async queryUnratedCadDates(): Promise<UnratedCadDateGroup[]> {
    const rows = this.db
      .prepare(
        "SELECT date, COUNT(*) AS row_count FROM transactions WHERE currency = 'CAD' AND fx_rate IS NULL GROUP BY date ORDER BY date ASC;",
      )
      .all() as Array<{ date: string; row_count: number }>;
    return rows.map((row) => ({
      date: String(row.date),
      rowCount: Number(row.row_count),
    }));
  }

  async queryUnratedCadCount(): Promise<number> {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM transactions WHERE currency = 'CAD' AND fx_rate IS NULL;",
      )
      .get() as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  async executeBatch(statements: string[]): Promise<{ success: boolean; stdout: string }> {
    if (statements.length === 0) {
      return { success: true, stdout: "" };
    }
    for (const sql of statements) {
      this.db.exec(sql);
    }
    return { success: true, stdout: "batch executed" };
  }
}

function defaultRunId(now: Date): string {
  return `${now.toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Runs dry-run planning or idempotent execution for historical CAD->USD fx_rate backfill. */
export async function runCadFxBackfill(
  options: CadFxBackfillOptions,
): Promise<CadFxBackfillResult> {
  if (!options.dryRun && options.client.target === "remote" && !options.confirmRemote) {
    throw new Error("Remote CAD FX backfill requires confirmRemote: true (or dryRun: true).");
  }

  const now = options.now ?? new Date();
  const maxEligibleDate =
    options.maxEligibleDate ?? shiftIsoDate(now.toISOString().slice(0, 10), -1);
  if (!isIsoDate(maxEligibleDate)) {
    throw new Error(`Invalid maxEligibleDate: ${maxEligibleDate}`);
  }

  const runId = options.runId ?? defaultRunId(now);
  const artifactsDir = options.artifactsDir ?? ".backfill-runs";
  const groups = await options.client.queryUnratedCadDates();
  const unratedRowsBefore = groups.reduce((acc, group) => acc + group.rowCount, 0);

  const eligibleGroups: UnratedCadDateGroup[] = [];
  const skippedDates: UnratedCadDateGroup[] = [];
  for (const group of groups) {
    if (!isIsoDate(group.date)) {
      throw new Error(`Invalid transaction date in database: ${group.date}`);
    }
    if (group.date <= maxEligibleDate) {
      eligibleGroups.push(group);
    } else {
      skippedDates.push(group);
    }
  }
  const skippedRows = skippedDates.reduce((acc, group) => acc + group.rowCount, 0);

  if (eligibleGroups.length === 0) {
    const artifact: CadFxAuditArtifact = {
      runId,
      timestamp: now.toISOString(),
      mode: options.dryRun ? "dry-run" : "apply",
      target: options.client.target,
      source: {
        provider: "bank_of_canada_valet",
        series: "FXCADUSD",
        url: null,
        fetchStartDate: null,
        fetchEndDate: null,
        maxEligibleDate,
        observationsLoaded: 0,
      },
      summary: {
        distinctDates: 0,
        exactMatches: 0,
        carriedForwardDates: 0,
        skippedDatesCount: skippedDates.length,
        skippedRows,
        unratedRowsBefore,
        unratedRowsAfter: unratedRowsBefore,
        verificationStatus: "skipped",
        rowsTargeted: 0,
        statementsPlanned: 0,
        batchesExecuted: 0,
        minFxRate: null,
        maxFxRate: null,
      },
      skippedDates,
      mappings: [],
    };
    const artifactPath = writeCadFxAuditArtifact(artifactsDir, artifact);
    return { artifact, artifactPath, statementsPlanned: 0, batchesExecuted: 0 };
  }

  const sortedDates = eligibleGroups.map((group) => group.date).sort((a, b) => a.localeCompare(b));
  const minDate = sortedDates[0];
  const maxDate = sortedDates[sortedDates.length - 1];
  const fetchStartDate = shiftIsoDate(minDate, -CAD_FX_LOOKBACK_DAYS);
  const fetchEndDate = maxDate;

  let sourceUrl: string | null = null;
  let observations: readonly FxRateObservation[];
  if (options.observations) {
    observations = options.observations;
  } else {
    const fetched = await fetchBocCadUsdRates(fetchStartDate, fetchEndDate, options.fetchImpl);
    sourceUrl = fetched.url;
    observations = fetched.observations;
  }

  const mappings = mapDatesToRates(eligibleGroups, observations);
  const statements = buildCadFxUpdateStatements(mappings);
  const rates = mappings.map((mapping) => mapping.fxRate);
  const carriedForwardDates = mappings.filter((mapping) => mapping.carriedForward).length;
  const rowsTargeted = eligibleGroups.reduce((acc, group) => acc + group.rowCount, 0);
  const minFxRate = Math.min(...rates);
  const maxFxRate = Math.max(...rates);

  const buildArtifact = (
    batchesExecuted: number,
    unratedRowsAfter: number | null,
    verificationStatus: "skipped" | "verified" | "incomplete",
  ): CadFxAuditArtifact => ({
    runId,
    timestamp: now.toISOString(),
    mode: options.dryRun ? "dry-run" : "apply",
    target: options.client.target,
    source: {
      provider: "bank_of_canada_valet",
      series: "FXCADUSD",
      url: sourceUrl,
      fetchStartDate,
      fetchEndDate,
      maxEligibleDate,
      observationsLoaded: observations.length,
    },
    summary: {
      distinctDates: mappings.length,
      exactMatches: mappings.length - carriedForwardDates,
      carriedForwardDates,
      skippedDatesCount: skippedDates.length,
      skippedRows,
      unratedRowsBefore,
      unratedRowsAfter,
      verificationStatus,
      rowsTargeted,
      statementsPlanned: statements.length,
      batchesExecuted,
      minFxRate,
      maxFxRate,
    },
    skippedDates,
    mappings,
  });

  let batchesExecuted = 0;
  const persistIncompleteAudit = (remaining: number | null): void => {
    try {
      writeCadFxAuditArtifact(
        artifactsDir,
        buildArtifact(batchesExecuted, remaining, "incomplete"),
      );
    } catch {
      // Keep the pre-batch artifact and surface the underlying failure.
    }
  };

  if (!options.dryRun) {
    const migrations = await options.client.queryMigrations();
    if (!migrations.includes(REQUIRED_CAD_FX_MIGRATION)) {
      throw new Error(
        `Required migration ${REQUIRED_CAD_FX_MIGRATION} is not applied on ${options.client.target} database`,
      );
    }

    // Persist planned date-to-rate mappings before executing any database writes.
    writeCadFxAuditArtifact(artifactsDir, buildArtifact(0, unratedRowsBefore, "incomplete"));

    try {
      for (let index = 0; index < statements.length; index += CAD_FX_BATCH_SIZE) {
        const chunk = statements.slice(index, index + CAD_FX_BATCH_SIZE);
        const batchResult = await options.client.executeBatch(chunk);
        if (!batchResult.success) {
          throw new Error(`CAD FX backfill batch ${batchesExecuted + 1} reported failure`);
        }
        batchesExecuted += 1;
      }
    } catch (error: unknown) {
      let remaining: number | null = null;
      try {
        remaining = await options.client.queryUnratedCadCount();
      } catch {
        remaining = null;
      }
      persistIncompleteAudit(remaining);
      throw error;
    }
  }

  let unratedRowsAfter: number;
  if (options.dryRun) {
    unratedRowsAfter = unratedRowsBefore;
  } else {
    try {
      unratedRowsAfter = await options.client.queryUnratedCadCount();
    } catch (error: unknown) {
      persistIncompleteAudit(null);
      throw error;
    }
  }

  const verificationStatus = options.dryRun ? "skipped" : "verified";
  const artifact = buildArtifact(batchesExecuted, unratedRowsAfter, verificationStatus);
  const artifactPath = writeCadFxAuditArtifact(artifactsDir, artifact);
  return {
    artifact,
    artifactPath,
    statementsPlanned: statements.length,
    batchesExecuted,
  };
}
