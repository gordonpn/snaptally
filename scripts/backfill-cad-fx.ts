import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  type CadFxDatabaseClient,
  runCadFxBackfill,
  WranglerCadFxDatabaseClient,
} from "./backfill/cad-fx.ts";

export interface CadFxCliConfig {
  readonly help: boolean;
  readonly dryRun: boolean;
  readonly target: "local" | "remote";
  readonly yes: boolean;
  readonly artifactsDir?: string;
}

export interface CadFxCliDeps {
  readonly clientFactory?: (target: "local" | "remote") => CadFxDatabaseClient;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (message: string) => void;
}

/** Returns CLI help text for historical CAD->USD fx_rate backfilling. */
export function formatCadFxHelp(): string {
  return `Usage: node scripts/backfill-cad-fx.ts [options]

Options:
  --dry-run                Plan date-to-rate mappings without writing to D1
  --local                  Target local D1 database
  --remote                 Target production Cloudflare D1 (requires --yes for writes)
  --yes, --confirm         Confirm production D1 updates when --remote is used
  --artifacts-dir <path>   Directory for audit JSON artifacts (default: .backfill-runs)
  --help                   Show this help message`;
}

/** Validates and normalizes CLI arguments for historical CAD->USD fx_rate backfill. */
export function parseCadFxCliArgs(argv: readonly string[]): CadFxCliConfig {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: {
      "dry-run": { type: "boolean" },
      local: { type: "boolean" },
      remote: { type: "boolean" },
      yes: { type: "boolean" },
      confirm: { type: "boolean" },
      "artifacts-dir": { type: "string" },
      help: { type: "boolean" },
    },
    allowPositionals: true,
    strict: true,
  });

  if (values.help) {
    return {
      help: true,
      dryRun: true,
      target: "local",
      yes: false,
      artifactsDir: values["artifacts-dir"],
    };
  }

  if (positionals.length > 0) {
    throw new Error(`Unexpected positional arguments: ${positionals.join(", ")}`);
  }

  const isLocal = Boolean(values.local);
  const isRemote = Boolean(values.remote);
  if (isLocal && isRemote) {
    throw new Error("Choose either --local or --remote, not both.");
  }

  const dryRun = Boolean(values["dry-run"]);
  if (!isLocal && !isRemote && !dryRun) {
    throw new Error("Specify --local or --remote (or use --dry-run to preview against local D1).");
  }

  const target: "local" | "remote" = isRemote ? "remote" : "local";
  const yes = Boolean(values.yes) || Boolean(values.confirm);

  if (target === "remote" && !dryRun && !yes) {
    throw new Error(
      "Remote D1 writes require --yes (or pass --dry-run to preview without writing).",
    );
  }

  return {
    help: false,
    dryRun,
    target,
    yes,
    artifactsDir: values["artifacts-dir"],
  };
}

/** Executes the CAD->USD fx_rate backfill CLI and prints an operational summary. */
export async function runCadFxCli(
  argv: readonly string[],
  deps: CadFxCliDeps = {},
): Promise<number> {
  const log = deps.log ?? console.log;
  const config = parseCadFxCliArgs(argv);

  if (config.help) {
    log(formatCadFxHelp());
    return 0;
  }

  const client = deps.clientFactory
    ? deps.clientFactory(config.target)
    : new WranglerCadFxDatabaseClient(config.target);

  const result = await runCadFxBackfill({
    client,
    dryRun: config.dryRun,
    confirmRemote: config.yes,
    artifactsDir: config.artifactsDir,
    fetchImpl: deps.fetchImpl,
  });

  const { summary } = result.artifact;
  log(
    `CAD FX backfill [${result.artifact.mode.toUpperCase()}] [Target: ${result.artifact.target}]`,
  );
  log(`Distinct dates       : ${summary.distinctDates}`);
  log(`Exact / carry-fwd    : ${summary.exactMatches} / ${summary.carriedForwardDates}`);
  if (summary.skippedRows > 0) {
    log(
      `Skipped (> cutoff)   : ${summary.skippedDatesCount} dates (${summary.skippedRows} rows; cutoff ${result.artifact.source.maxEligibleDate})`,
    );
  }
  log(`Unrated rows before  : ${summary.unratedRowsBefore}`);
  log(`Unrated rows after   : ${summary.unratedRowsAfter ?? "unknown"}`);
  log(`Statements planned   : ${result.statementsPlanned}`);
  log(`Batches executed     : ${result.batchesExecuted}`);
  if (summary.minFxRate !== null && summary.maxFxRate !== null) {
    log(`FX rate range        : ${summary.minFxRate} .. ${summary.maxFxRate}`);
  }
  log(`Audit artifact       : ${result.artifactPath}`);

  if (
    !config.dryRun &&
    (summary.unratedRowsAfter === null || summary.unratedRowsAfter > summary.skippedRows)
  ) {
    return 1;
  }

  return 0;
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  runCadFxCli(process.argv.slice(2))
    .then((exitCode) => {
      if (exitCode !== 0) {
        process.exit(exitCode);
      }
    })
    .catch((error: unknown) => {
      console.error("CAD FX backfill failed:", error);
      process.exit(1);
    });
}
