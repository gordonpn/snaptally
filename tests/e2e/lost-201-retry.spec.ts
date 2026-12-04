import { expect, type Page, test } from "@playwright/test";
import { type DelayedProxy, startDelayedProxy } from "./delayed-proxy";
import { enterExpense, readOutbox, TEST_TOKEN } from "./helpers";

async function openIntakeAt(page: Page, baseUrl: string): Promise<void> {
  await page.goto(`${baseUrl}/`);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByLabel("API Bearer Token").fill(TEST_TOKEN);
  const loaded = page.waitForResponse(
    (response) =>
      response.url().includes("/api/transactions?") && response.request().method() === "GET",
  );
  await page.getByRole("button", { name: "Save Token", exact: true }).click();
  expect((await loaded).ok()).toBe(true);
  await expect(page.getByLabel("API Bearer Token")).toBeHidden();
}

function getPayloadId(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null || !("id" in payload)) {
    return undefined;
  }
  return typeof payload.id === "string" ? payload.id : undefined;
}

async function readDeadLetterQueue(page: Page): Promise<unknown[]> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("snaptally_db");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      if (!db.objectStoreNames.contains("dead_letter_queue")) {
        return [];
      }
      return await new Promise<unknown[]>((resolve, reject) => {
        const request = db
          .transaction("dead_letter_queue")
          .objectStore("dead_letter_queue")
          .getAll();
        request.onsuccess = () => resolve(Array.isArray(request.result) ? request.result : []);
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  });
}

async function fetchTransactionsById(
  page: Page,
  baseUrl: string,
  id: string,
): Promise<Array<Record<string, unknown>>> {
  const response = await page.request.get(`${baseUrl}/api/transactions?limit=100`, {
    headers: { Authorization: `Bearer ${TEST_TOKEN}` },
  });
  expect(response.ok()).toBe(true);
  const body: unknown = await response.json();
  if (
    typeof body !== "object" ||
    body === null ||
    !("transactions" in body) ||
    !Array.isArray(body.transactions)
  ) {
    throw new Error("Unexpected /api/transactions response shape");
  }
  return body.transactions.filter(
    (row): row is Record<string, unknown> =>
      typeof row === "object" && row !== null && "id" in row && row.id === id,
  );
}

test.describe("lost 201 response retry and server idempotency", () => {
  let proxy: DelayedProxy;

  test.beforeEach(async ({ baseURL }) => {
    proxy = await startDelayedProxy(baseURL ?? "http://127.0.0.1:8793");
  });

  test.afterEach(async () => {
    await proxy.close();
  });

  test("retries dropped HTTP 201 cleanly without duplicating D1 row or quarantining outbox item", async ({
    page,
  }) => {
    await openIntakeAt(page, proxy.baseUrl);

    const droppedPostPromise = proxy.armPostDropAfterSuccess();
    const merchant = `Lost 201 1-${crypto.randomUUID()}`;
    await enterExpense(page, merchant);

    await page.getByRole("button", { name: "Save Transaction", exact: true }).click();
    const droppedPost = await droppedPostPromise;
    expect(droppedPost.status).toBe(201);

    const txId = getPayloadId(droppedPost.payload);
    expect(txId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    if (!txId) {
      throw new Error("Expected UUID transaction id in POST /api/transactions payload");
    }

    await expect.poll(async () => (await readOutbox(page)).length, { timeout: 10_000 }).toBe(0);
    await expect
      .poll(
        () =>
          proxy
            .getPostRequests()
            .filter(
              (entry) =>
                entry.forwarded && entry.status === 201 && getPayloadId(entry.payload) === txId,
            ),
        { timeout: 10_000 },
      )
      .toHaveLength(2);

    const attempts = proxy
      .getPostRequests()
      .filter((entry) => entry.forwarded && getPayloadId(entry.payload) === txId);
    expect(attempts).toEqual([
      expect.objectContaining({
        url: "/api/transactions",
        forwarded: true,
        status: 201,
        responseDropped: true,
      }),
      expect.objectContaining({
        url: "/api/transactions",
        forwarded: true,
        status: 201,
      }),
    ]);
    expect(attempts[1]?.responseDropped).not.toBe(true);

    expect(await readOutbox(page)).toHaveLength(0);
    expect(await readDeadLetterQueue(page)).toHaveLength(0);
    await expect(page.getByRole("button", { name: "Pending offline transactions" })).toBeHidden();
    await expect(page.getByRole("button", { name: "Failed transactions" })).toBeHidden();

    const persisted = await fetchTransactionsById(page, proxy.baseUrl, txId);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toEqual(
      expect.objectContaining({
        id: txId,
        merchant,
        gross_amount: 4.5,
        parent_bucket: "Guilt-Free",
        subcategory: "Dining",
        currency: "USD",
        card: "E2E Card",
      }),
    );
  });
});
