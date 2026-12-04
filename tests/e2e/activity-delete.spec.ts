import { expect, test } from "@playwright/test";
import { TEST_TOKEN } from "./helpers";

test.describe("Activity Log transaction deletion", () => {
  test("confirms, cancels, and deletes a transaction against local D1 while preserving search", async ({
    page,
    request,
  }) => {
    const runId = `Case${crypto.randomUUID().replaceAll("-", "").slice(0, 8).toLowerCase()}`;
    const keepMerchant = `Keep ${runId} Bakery`;
    const deleteMerchant = `Remove ${runId} Roasters`;

    const seedRes1 = await request.post("/api/transactions", {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      data: {
        date: "2026-04-10",
        card: "Amex Gold",
        parent_bucket: "Guilt-Free",
        subcategory: "Dining",
        merchant: keepMerchant,
        gross_amount: 14.25,
        reimbursement: 0,
        currency: "USD",
      },
    });
    expect(seedRes1.status()).toBe(201);

    const seedRes2 = await request.post("/api/transactions", {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      data: {
        date: "2026-04-11",
        card: "Checking",
        parent_bucket: "Fixed Costs",
        subcategory: "Transit",
        merchant: deleteMerchant,
        gross_amount: 36.5,
        reimbursement: 0,
        currency: "CAD",
      },
    });
    expect(seedRes2.status()).toBe(201);

    await page.addInitScript((token) => {
      localStorage.setItem("snaptally_api_token", token);
    }, TEST_TOKEN);

    await page.goto("/activity");

    const searchInput = page.getByRole("textbox", { name: "Search transactions" });
    await searchInput.fill(runId);

    const deleteRow = page.locator(".neu-flat").filter({ hasText: deleteMerchant });
    const keepRow = page.locator(".neu-flat").filter({ hasText: keepMerchant });
    await expect(deleteRow).toBeVisible();
    await expect(keepRow).toBeVisible();
    await expect(page.getByText("2 transactions")).toBeVisible();

    const deleteButton = page.getByRole("button", {
      name: `Delete ${deleteMerchant} transaction`,
      exact: true,
    });
    const box = await deleteButton.boundingBox();
    expect(box).not.toBeNull();
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);

    // Open confirmation dialog and verify identifying details, then cancel
    await deleteButton.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(deleteMerchant);
    await expect(dialog).toContainText("CAD $36.50");
    await expect(dialog).toContainText("2026-04-11");
    await expect(dialog).toContainText("Transit");
    await expect(dialog).toContainText("Checking");

    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(deleteRow).toBeVisible();
    await expect(page.getByText("2 transactions")).toBeVisible();

    // Confirm deletion and verify row, empty date header removal, search retention, and persistence
    await deleteButton.click();
    await expect(dialog).toBeVisible();

    const deleteResponsePromise = page.waitForResponse(
      (res) => res.url().includes("/api/transactions/") && res.request().method() === "DELETE",
    );
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    const deleteResponse = await deleteResponsePromise;
    expect(deleteResponse.status()).toBe(200);

    await expect(dialog).toBeHidden();
    await expect(deleteRow).toBeHidden();
    await expect(page.getByText("2026-04-11", { exact: true })).toBeHidden();
    await expect(keepRow).toBeVisible();
    await expect(searchInput).toHaveValue(runId);
    await expect(page.getByText("1 transaction", { exact: true })).toBeVisible();

    // Reload and filter again to verify D1 persistence
    await page.reload();
    await page.getByRole("textbox", { name: "Search transactions" }).fill(runId);
    await expect(keepRow).toBeVisible();
    await expect(deleteRow).toBeHidden();
  });

  test.describe("error retention and offline state", () => {
    test.use({ serviceWorkers: "block" });

    test("lets the user close a confirmation while a DELETE is stalled", async ({ page }) => {
      const merchant = "Stalled Delete Cafe";
      await page.addInitScript((token) => {
        localStorage.setItem("snaptally_api_token", token);
      }, TEST_TOKEN);
      await page.route("**/api/transactions**", async (route) => {
        if (route.request().method() === "DELETE") return;
        await route.fulfill({
          json: {
            transactions: [activityDeleteFixture(merchant)],
            total_count: 1,
          },
        });
      });
      await page.goto("/activity");
      const dialog = page.getByRole("dialog");
      const deleteButton = page.getByRole("button", { name: `Delete ${merchant} transaction` });
      const dismiss = [
        () => dialog.getByRole("button", { name: "Cancel", exact: true }).click(),
        () => dialog.getByRole("button", { name: "Close delete confirmation" }).click(),
        () => page.keyboard.press("Escape"),
      ];

      for (const closeDialog of dismiss) {
        await deleteButton.click();
        await dialog.getByRole("button", { name: "Delete", exact: true }).click();
        await expect(dialog.getByRole("button", { name: "Deleting..." })).toBeDisabled();

        await closeDialog();

        await expect(dialog).toBeHidden();
        await expect(deleteButton).toBeEnabled();
        await expect(page.getByRole("alert")).toContainText("The outcome is unknown");
      }
    });

    test("retains row and summary on delete failure and disables delete when showing cached offline data", async ({
      page,
      context,
    }) => {
      const today = new Date().toISOString().slice(0, 10);
      const tx = {
        id: "e2e-err-tx",
        date: today,
        card: "Amex Gold",
        parent_bucket: "Guilt-Free",
        subcategory: "Dining",
        merchant: "Bistro Retain",
        gross_amount: 42.0,
        reimbursement: 0,
        net_spend: 42.0,
        currency: "USD",
        created_at: `${today}T12:00:00.000Z`,
      };

      await page.addInitScript((token) => {
        localStorage.setItem("snaptally_api_token", token);
      }, TEST_TOKEN);

      let failNetwork = false;
      await page.route("**/api/transactions**", async (route) => {
        if (failNetwork) {
          await route.abort("internetdisconnected");
          return;
        }
        const method = route.request().method();
        if (method === "GET") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              transactions: [tx],
              total_count: 1,
              has_more: false,
              next_offset: null,
              month_summary: {
                month: today.slice(0, 7),
                net_spend: 42.0,
                total_count: 1,
              },
            }),
          });
          return;
        }
        if (method === "DELETE") {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: "Internal Server Error" }),
          });
          return;
        }
        await route.continue();
      });

      await page.goto("/activity");

      const row = page.locator(".neu-flat").filter({ hasText: tx.merchant });
      await expect(row).toBeVisible();
      await expect(page.getByText("1 transaction", { exact: true })).toBeVisible();

      const deleteButton = page.getByRole("button", {
        name: `Delete ${tx.merchant} transaction`,
        exact: true,
      });
      await deleteButton.click();

      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Delete", exact: true }).click();

      await expect(dialog).toBeHidden();
      await expect(page.getByRole("alert")).toContainText("Failed to delete transaction (500)");
      await expect(row).toBeVisible();
      await expect(page.getByText("1 transaction", { exact: true })).toBeVisible();
      await expect(page.getByText("$42.00").first()).toBeVisible();

      // Verify offline cached view disables delete buttons
      failNetwork = true;
      await context.setOffline(true);
      await page.getByRole("button", { name: "Refresh Activity", exact: true }).click();
      await expect(page.getByRole("status")).toContainText("Offline - showing cached transactions");
      await expect(deleteButton).toBeDisabled();
    });
  });
});

function activityDeleteFixture(merchant: string) {
  const today = new Date().toISOString().slice(0, 10);
  return {
    id: "e2e-stalled-delete",
    date: today,
    card: "Amex Gold",
    parent_bucket: "Guilt-Free",
    subcategory: "Dining",
    merchant,
    gross_amount: 42,
    reimbursement: 0,
    net_spend: 42,
    currency: "USD",
    created_at: `${today}T12:00:00.000Z`,
  };
}
