import selectTransactionsForExportQuery from "../../queries/select_transactions_for_export.sql";
import { isValidDate } from "../../src/utils/date.ts";
import { validateBearerToken } from "./auth.ts";
import { logger } from "./logger.ts";

interface Env {
  DB: D1Database;
  API_BEARER_TOKEN?: string;
}

const COLUMNS = [
  "id",
  "date",
  "card",
  "parent_bucket",
  "subcategory",
  "merchant",
  "gross_amount",
  "reimbursement",
  "net_spend",
  "currency",
  "fx_rate",
  "created_at",
] as const;

interface ExportRecord {
  id: string;
  date: string;
  card: string;
  parent_bucket: string;
  subcategory: string;
  merchant: string;
  gross_amount: number;
  reimbursement: number;
  net_spend: number;
  currency: string;
  fx_rate: number | null;
  created_at: string;
}

/** Spreadsheet apps execute cells that start with these characters. */
const FORMULA_PREFIX = /^[=+\-@\t\r]/;
/** Leading whitespace can hide = + - @. A tab or CR with nothing after it is still a prefix. */
const FORMULA_AFTER_BLANK = /^\s+[=+\-@]/;

/**
 * Accepts an inclusive YYYY-MM-DD bound. Null means the caller omitted it.
 * Undefined means the value is present and not a calendar date.
 */
function calendarBound(raw: string | null): string | null | undefined {
  if (raw === null || raw.trim() === "") {
    return null;
  }
  const trimmed = raw.trim();
  if (!isValidDate(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function csvField(value: unknown): string {
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  const text = value === null || value === undefined ? "" : String(value);
  const safe = FORMULA_PREFIX.test(text) || FORMULA_AFTER_BLANK.test(text) ? `'${text}` : text;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function toCsv(rows: readonly ExportRecord[]): string {
  const header = COLUMNS.join(",");
  const lines = rows.map((row) => COLUMNS.map((column) => csvField(row[column])).join(","));
  return `\uFEFF${[header, ...lines].join("\r\n")}\r\n`;
}

/**
 * Handles GET /api/export. Returns the D1 transaction snapshot as CSV.
 * Pending device outbox rows are not in this response.
 */
export async function handleGet(
  request: Request,
  db: D1Database,
  expectedToken?: string,
): Promise<Response> {
  const authResponse = await validateBearerToken(request, expectedToken);
  if (authResponse) {
    return authResponse;
  }

  const url = new URL(request.url);
  const from = calendarBound(url.searchParams.get("from"));
  const to = calendarBound(url.searchParams.get("to"));
  if (from === undefined || to === undefined) {
    return Response.json({ error: "Invalid date filter" }, { status: 400 });
  }
  if (from !== null && to !== null && from > to) {
    return Response.json({ error: "Invalid date filter" }, { status: 400 });
  }

  try {
    const { results } = await db
      .prepare(selectTransactionsForExportQuery)
      .bind(from, to)
      .all<ExportRecord>();
    const body = toCsv(results ?? []);
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="snaptally-transactions.csv"',
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    logger.error("Transaction export failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return Response.json({ error: "Database error during transaction export" }, { status: 500 });
  }
}

/** Cloudflare Pages Function entrypoint for GET /api/export. */
export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  return handleGet(request, env.DB, env.API_BEARER_TOKEN);
};
