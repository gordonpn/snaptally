import deleteTransactionQuery from "../../../queries/delete_transaction.sql";
import { validateBearerToken } from "../auth.ts";
import { logger } from "../logger.ts";

interface Env {
  DB: D1Database;
  API_BEARER_TOKEN?: string;
}

const MAX_ID_LENGTH = 128;

/** Requires a non-empty trimmed string while bounding untrimmed input length. */
function boundedText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && value.trim().length > 0;
}

/**
 * Handles DELETE requests to remove a single transaction by ID from D1.
 */
export async function handleDelete(
  request: Request,
  db: D1Database,
  id: unknown,
  expectedToken?: string,
  deleteQuery: string = deleteTransactionQuery,
): Promise<Response> {
  const authResponse = await validateBearerToken(request, expectedToken);
  if (authResponse) {
    return authResponse;
  }

  if (!boundedText(id, MAX_ID_LENGTH)) {
    return Response.json(
      { error: "Invalid transaction id. Must be a non-empty string up to 128 characters." },
      { status: 400 },
    );
  }

  const transactionId = id.trim();

  try {
    const result = await db.prepare(deleteQuery).bind(transactionId).run();
    const changes = Number(result.meta?.changes ?? 0);
    if (changes === 0) {
      return Response.json({ error: "Transaction not found" }, { status: 404 });
    }
    return Response.json({ ok: true, id: transactionId }, { status: 200 });
  } catch (error) {
    logger.error("Transaction deletion failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return Response.json({ error: "Database error during transaction deletion" }, { status: 500 });
  }
}

/**
 * Cloudflare Pages Function entrypoint for DELETE /api/transactions/:id.
 */
export const onRequestDelete: PagesFunction<Env> = async ({ request, env, params }) => {
  let rawId = typeof params.id === "string" ? params.id : undefined;
  if (rawId !== undefined) {
    try {
      rawId = decodeURIComponent(rawId);
    } catch {
      const authResponse = await validateBearerToken(request, env.API_BEARER_TOKEN);
      if (authResponse) {
        return authResponse;
      }
      return Response.json(
        { error: "Invalid transaction id. Must be a non-empty string up to 128 characters." },
        { status: 400 },
      );
    }
  }
  return handleDelete(request, env.DB, rawId, env.API_BEARER_TOKEN);
};
