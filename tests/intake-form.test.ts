import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ACTIVITY_CACHE_KEY } from "../src/scripts/activity.ts";
import {
  CARDS_STORAGE_KEY,
  COLOR_SCHEME_STORAGE_KEY,
  compareAlphabetical,
  computeCardUsage,
  intakeForm as createIntakeForm,
  DEFAULT_FREQUENT_MERCHANTS,
  FX_RATES_STORAGE_KEY,
  getTodayDate,
  MERCHANTS_STORAGE_KEY,
  parseTimestamp,
  type RecentTransaction,
  sortCards,
  syncThemeColorMeta,
  THEME_STYLE_STORAGE_KEY,
  TOKEN_STORAGE_KEY,
} from "../src/scripts/intake-form.ts";
import {
  clearDeadLetterQueue,
  clearOutbox,
  clearRetryTimer,
  DLQ_FALLBACK_STORAGE_KEY,
  discardLocalQueues,
  FALLBACK_STORAGE_KEY,
  getDeadLetterQueue,
  getOutbox,
  type SyncResult,
  saveOutboxItem,
  type TransactionCurrency,
} from "../src/scripts/outbox.ts";

import { isolateBrowser, trackForm } from "./browser-fixture.ts";

isolateBrowser();

function intakeForm(): ReturnType<typeof createIntakeForm> {
  return trackForm(createIntakeForm());
}

class MockElement {
  private attrs: Map<string, string> = new Map();

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
}

class MockLocalStorage {
  private store: Map<string, string> = new Map();

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }
}

afterEach(async () => {
  clearRetryTimer();
  await clearOutbox();
});

// Tests inspecting network results must wait for the separately tracked sync task.
async function submitAndSync(form: ReturnType<typeof intakeForm>): Promise<boolean> {
  const accepted = await form.submitTransaction();
  await form.syncTask;
  return accepted;
}

function pendingQueueItem(id = "pending-1") {
  return {
    id,
    date: "2026-10-02",
    card: "Amex Gold",
    parent_bucket: "Guilt-Free",
    subcategory: "Dining",
    merchant: "Cafe",
    gross_amount: 5,
    reimbursement: 0,
    created_at: "2026-10-02T00:00:00.000Z",
  };
}

function failedQueueItem(id = "failed-1") {
  return {
    id,
    payload: pendingQueueItem(id),
    error_reason: "network",
    failed_at: "2026-10-02T00:00:00.000Z",
    retry_count: 1,
  };
}

function installPausableDatabase(pauseOnOpen: number): {
  paused: Promise<void>;
  releasePausedOpen: () => void;
  restore: () => void;
} {
  const stores = new Map<string, Map<string, { id: string }>>();
  let opens = 0;
  let releasePausedOpen = (): void => {};
  let markPaused = (): void => {};
  const paused = new Promise<void>((resolve) => {
    markPaused = resolve;
  });
  const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");

  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    writable: true,
    value: {
      open(): { result: unknown; onsuccess?: () => void } {
        opens += 1;
        const request: { result: unknown; onsuccess?: () => void } = {
          result: {
            close(): void {},
            objectStoreNames: { contains: () => true },
            transaction(names: string | string[]) {
              const selected = typeof names === "string" ? [names] : names;
              for (const name of selected) {
                if (!stores.has(name)) stores.set(name, new Map());
              }
              const tx: { oncomplete: (() => void) | null } = { oncomplete: null };
              let pending = 0;
              const finish = (): void => {
                pending -= 1;
                if (pending === 0) queueMicrotask(() => tx.oncomplete?.());
              };
              return {
                get oncomplete() {
                  return tx.oncomplete;
                },
                set oncomplete(value: (() => void) | null) {
                  tx.oncomplete = value;
                },
                onabort: null,
                onerror: null,
                error: null,
                objectStore(name: string) {
                  const store = stores.get(name);
                  if (!store) throw new Error(`Store outside transaction: ${name}`);
                  return {
                    put(item: { id: string }) {
                      pending += 1;
                      const req: { onsuccess?: () => void } = {};
                      queueMicrotask(() => {
                        store.set(item.id, item);
                        req.onsuccess?.();
                        finish();
                      });
                      return req;
                    },
                    getAll() {
                      pending += 1;
                      const req: { result: unknown[]; onsuccess?: () => void } = {
                        result: [...store.values()],
                      };
                      queueMicrotask(() => {
                        req.onsuccess?.();
                        finish();
                      });
                      return req;
                    },
                    clear() {
                      pending += 1;
                      const req: { onsuccess?: () => void } = {};
                      queueMicrotask(() => {
                        store.clear();
                        req.onsuccess?.();
                        finish();
                      });
                      return req;
                    },
                    delete(id: string) {
                      pending += 1;
                      const req: { onsuccess?: () => void } = {};
                      queueMicrotask(() => {
                        store.delete(id);
                        req.onsuccess?.();
                        finish();
                      });
                      return req;
                    },
                  };
                },
              };
            },
          },
        };
        const fire = (): void => {
          request.onsuccess?.();
        };
        if (opens === pauseOnOpen) {
          releasePausedOpen = fire;
          markPaused();
        } else {
          queueMicrotask(fire);
        }
        return request;
      },
    },
  });

  return {
    paused,
    releasePausedOpen: () => releasePausedOpen(),
    restore() {
      if (original) Object.defineProperty(globalThis, "indexedDB", original);
      else Reflect.deleteProperty(globalThis, "indexedDB");
    },
  };
}

function recentMerchant(overrides: Partial<RecentTransaction> = {}): RecentTransaction {
  return {
    id: "1",
    date: "2026-01-01",
    card: "Amex Gold",
    parent_bucket: "Guilt-Free",
    subcategory: "Coffee & Snacks",
    merchant: "Starbucks",
    gross_amount: 5,
    reimbursement: 0,
    net_spend: 5,
    created_at: "2026-01-01",
    ...overrides,
  };
}

describe("merchant defaults", () => {
  it("infers a known merchant category without overwriting manual choices", () => {
    const form = intakeForm();

    form.selectMerchant("Trader Joe's");
    assert.equal(form.parentBucket, "Fixed Costs");
    assert.equal(form.subcategory, "Groceries");

    form.selectBucket("Guilt-Free");
    form.selectSubcategory("Dining");
    form.selectCard("My Card");
    form.selectMerchant("Starbucks");

    assert.equal(form.parentBucket, "Guilt-Free");
    assert.equal(form.subcategory, "Dining");
    assert.equal(form.card, "My Card");
  });

  it("uses recent merchant history for card and uncategorized merchants", () => {
    const form = intakeForm();
    form.recentTransactions = [recentMerchant()];

    form.selectMerchant("Starbucks");

    assert.equal(form.parentBucket, "Guilt-Free");
    assert.equal(form.subcategory, "Coffee & Snacks");
    assert.equal(form.card, "Amex Gold");
  });

  it("uses the most common recent tuple for an unknown merchant", () => {
    const form = intakeForm();
    form.recentTransactions = [
      recentMerchant({ id: "2", merchant: "Local Shop", card: "Amex Gold", subcategory: "Dining" }),
      recentMerchant({ id: "1", merchant: "Local Shop", card: "Visa", subcategory: "Shopping" }),
      recentMerchant({ id: "3", merchant: "Local Shop", card: "Visa", subcategory: "Shopping" }),
    ];

    form.updateCustomMerchant(" local shop ");

    assert.equal(form.parentBucket, "Guilt-Free");
    assert.equal(form.subcategory, "Shopping");
    assert.equal(form.card, "Visa");
  });

  it("keeps an unknown merchant's current selections", () => {
    const form = intakeForm();
    form.card = "Existing card";
    form.parentBucket = "Fixed Costs";
    form.subcategory = "Groceries";

    form.selectMerchant("Unrecognized Vendor");

    assert.equal(form.parentBucket, "Fixed Costs");
    assert.equal(form.subcategory, "Groceries");
    assert.equal(form.card, "Existing card");
  });

  it("ignores an invalid historical bucket", () => {
    const form = intakeForm();
    form.recentTransactions = [
      recentMerchant({ merchant: "Local Shop", parent_bucket: "toString" }),
    ];

    form.selectMerchant("Local Shop");

    assert.equal(form.parentBucket, "Guilt-Free");
    assert.equal(form.subcategory, "Dining");
  });

  it("infers a typed canonical merchant without cached history", () => {
    const form = intakeForm();

    form.updateCustomMerchant("Starbucks");

    assert.equal(form.parentBucket, "Guilt-Free");
    assert.equal(form.subcategory, "Coffee & Snacks");
  });

  it("reapplies defaults when restoring custom merchant input", () => {
    const form = intakeForm();
    form.recentTransactions = [recentMerchant()];
    form.card = "Visa";
    form.toggleCustomMerchant();
    form.updateCustomMerchant("Starbucks");
    form.toggleCustomMerchant();

    form.toggleCustomMerchant();

    assert.equal(form.merchant, "Starbucks");
    assert.equal(form.parentBucket, "Guilt-Free");
    assert.equal(form.subcategory, "Coffee & Snacks");
    assert.equal(form.card, "Amex Gold");
  });

  it("preserves a manual category while still inferring a card", () => {
    const form = intakeForm();
    form.recentTransactions = [recentMerchant()];
    form.selectBucket("Fixed Costs");
    form.selectSubcategory("Groceries");

    form.selectMerchant("Starbucks");

    assert.equal(form.parentBucket, "Fixed Costs");
    assert.equal(form.subcategory, "Groceries");
    assert.equal(form.card, "Amex Gold");
  });

  it("restores previous selections when changing to an unknown merchant", () => {
    const form = intakeForm();
    form.card = "Existing card";
    form.recentTransactions = [recentMerchant()];

    form.selectMerchant("Starbucks");
    form.updateCustomMerchant("Unknown vendor");

    assert.equal(form.parentBucket, "Guilt-Free");
    assert.equal(form.subcategory, "Dining");
    assert.equal(form.card, "Existing card");
  });

  it("keeps credit mode on an expense category when the baseline is Income", () => {
    const form = intakeForm();
    form.parentBucket = "Income";
    form.subcategory = "Salary";

    form.selectMerchant("Starbucks");
    form.toggleNegative();
    form.selectMerchant("Unknown vendor");

    assert.equal(form.isNegative, true);
    assert.equal(form.parentBucket, "Guilt-Free");
    assert.equal(form.subcategory, "Dining");
  });

  it("recognizes typed merchant aliases", () => {
    const form = intakeForm();

    form.updateCustomMerchant("WHOLEFDS");

    assert.equal(form.parentBucket, "Fixed Costs");
    assert.equal(form.subcategory, "Groceries");
  });

  it("finds canonical merchant history for a typed alias", () => {
    const form = intakeForm();
    form.recentTransactions = [recentMerchant({ merchant: "Whole Foods Market", card: "Visa" })];

    form.updateCustomMerchant("WHOLEFDS");

    assert.equal(form.subcategory, "Groceries");
    assert.equal(form.card, "Visa");
  });

  it("recognizes canonical merchant names even when a shorter rule matches first", () => {
    const form = intakeForm();

    form.updateCustomMerchant("Amazon Marketplace");

    assert.equal(form.parentBucket, "Guilt-Free");
    assert.equal(form.subcategory, "Shopping");
  });

  it("recognizes a canonical merchant after descriptor cleanup", () => {
    const form = intakeForm();
    form.recentTransactions = [recentMerchant({ merchant: "Whole Foods Market", card: "Visa" })];

    form.updateCustomMerchant("Whole Foods Market Boston MA");

    assert.equal(form.parentBucket, "Fixed Costs");
    assert.equal(form.subcategory, "Groceries");
    assert.equal(form.card, "Visa");
  });

  it("does not apply an unrelated rule token inside a merchant name", () => {
    const form = intakeForm();
    form.allMerchants = ["Medium Rare"];

    form.updateCustomMerchant("Medium Rare");

    assert.equal(form.parentBucket, "Guilt-Free");
    assert.equal(form.subcategory, "Dining");
  });

  it("clears the merchant and inferred category after a locally accepted transaction", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("Offline");
    };
    form.recentTransactions = [recentMerchant()];
    form.selectMerchant("Starbucks");
    form.pressDigit(1);

    try {
      await submitAndSync(form);

      assert.equal(form.merchant, "");
      assert.equal(form.subcategory, "Dining");
      assert.equal(form.card, "Amex Gold");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("uses the default category when switching merchants after an inferred transaction", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("Offline");
    };
    form.card = "Visa";
    form.recentTransactions = [recentMerchant()];
    form.selectMerchant("Starbucks");
    form.pressDigit(1);

    try {
      await submitAndSync(form);
      form.selectMerchant("Unknown vendor");

      assert.equal(form.subcategory, "Dining");
      assert.equal(form.card, form.cards[0]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("infers a typed contextual merchant", () => {
    const form = intakeForm();
    form.parentBucket = "Fixed Costs";
    form.subcategory = "Groceries";

    form.updateCustomMerchant("Local Pizzeria");

    assert.equal(form.parentBucket, "Guilt-Free");
    assert.equal(form.subcategory, "Dining");
  });

  it("uses history that arrives after an uncached merchant is typed", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    const response = Promise.withResolvers<Response>();
    globalThis.fetch = () => response.promise;
    form.token = "token";

    try {
      const loading = form.loadRecentTransactions();
      form.updateCustomMerchant("Local Shop");
      response.resolve(
        Response.json({
          transactions: [
            recentMerchant({ merchant: "Local Shop", card: "Visa", subcategory: "Shopping" }),
          ],
        }),
      );
      await loading;

      assert.equal(form.subcategory, "Shopping");
      assert.equal(form.card, "Visa");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("ignores an older history response arriving after a newer response", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    const oldResponse = Promise.withResolvers<Response>();
    const newResponse = Promise.withResolvers<Response>();
    let calls = 0;
    globalThis.fetch = () => (++calls === 1 ? oldResponse.promise : newResponse.promise);
    form.token = "token";

    try {
      const oldLoading = form.loadRecentTransactions();
      const newLoading = form.loadRecentTransactions();
      form.selectMerchant("Starbucks");
      newResponse.resolve(Response.json({ transactions: [recentMerchant({ card: "Visa" })] }));
      await newLoading;
      oldResponse.resolve(Response.json({ transactions: [recentMerchant({ card: "Old card" })] }));
      await oldLoading;

      assert.equal(form.card, "Visa");
      assert.equal(form.recentTransactions[0].card, "Visa");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("restores automatic choices when matching history disappears", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ transactions: [] });
    form.token = "token";
    form.card = "Existing card";
    form.recentTransactions = [
      recentMerchant({ merchant: "Local Shop", card: "Visa", subcategory: "Shopping" }),
    ];
    form.selectMerchant("Local Shop");

    try {
      await form.loadRecentTransactions();

      assert.equal(form.subcategory, "Dining");
      assert.equal(form.card, "Existing card");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps the merchant input cleared when its list response arrives after save", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    const response = Promise.withResolvers<Response>();
    globalThis.fetch = (input) =>
      String(input).includes("/api/merchants")
        ? response.promise
        : Promise.resolve(Response.json({ ok: true }, { status: 201 }));
    form.token = "token";
    form.card = "Visa";

    try {
      const loading = form.loadFrequentMerchants();
      form.selectMerchant("Trader Joe's");
      form.pressDigit(1);
      await submitAndSync(form);
      response.resolve(Response.json({ merchants: ["Starbucks"] }));
      await loading;

      assert.equal(form.merchant, "");
      assert.deepEqual(form.frequentMerchants, ["Starbucks"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("uses history arriving after a merchant selection without overriding manual choices", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    const response = Promise.withResolvers<Response>();
    globalThis.fetch = () => response.promise;
    form.token = "token";

    try {
      const loading = form.loadRecentTransactions();
      form.selectMerchant("Starbucks");
      form.selectBucket("Fixed Costs");
      form.selectSubcategory("Groceries");
      response.resolve(Response.json({ transactions: [recentMerchant()] }));
      await loading;

      assert.equal(form.parentBucket, "Fixed Costs");
      assert.equal(form.subcategory, "Groceries");
      assert.equal(form.card, "Amex Gold");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves a manual card when history arrives later", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    const response = Promise.withResolvers<Response>();
    globalThis.fetch = () => response.promise;
    form.token = "token";

    try {
      const loading = form.loadRecentTransactions();
      form.selectMerchant("Starbucks");
      form.selectCard("Visa");
      response.resolve(Response.json({ transactions: [recentMerchant()] }));
      await loading;

      assert.equal(form.card, "Visa");
      assert.equal(form.subcategory, "Coffee & Snacks");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps a selected merchant visible when the merchant list arrives later", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    const response = Promise.withResolvers<Response>();
    globalThis.fetch = () => response.promise;
    form.token = "token";

    try {
      const loading = form.loadFrequentMerchants();
      form.selectMerchant("Trader Joe's");
      response.resolve(Response.json({ merchants: ["Starbucks"] }));
      await loading;

      assert.equal(form.merchant, "Trader Joe's");
      assert.deepEqual(form.frequentMerchants, ["Trader Joe's", "Starbucks"]);
      assert.equal(form.subcategory, "Groceries");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps one selected chip when the refreshed merchant has different casing", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    const response = Promise.withResolvers<Response>();
    globalThis.fetch = () => response.promise;
    form.token = "token";

    try {
      const loading = form.loadFrequentMerchants();
      form.selectMerchant("trader joe's");
      response.resolve(Response.json({ merchants: ["Trader Joe's", "Starbucks"] }));
      await loading;

      assert.equal(form.merchant, "trader joe's");
      assert.deepEqual(form.frequentMerchants, ["trader joe's", "Starbucks"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("allows new inference after saving a manual selection", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("Offline");
    };
    form.selectBucket("Fixed Costs");
    form.selectSubcategory("Rent");
    form.selectCard("Visa");
    form.selectMerchant("Trader Joe's");
    form.pressDigit(1);

    try {
      await submitAndSync(form);
      form.selectMerchant("Starbucks");

      assert.equal(form.parentBucket, "Guilt-Free");
      assert.equal(form.subcategory, "Coffee & Snacks");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("restores the previous selection for an unmatched merchant after a save", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("Offline");
    };
    form.selectMerchant("Trader Joe's");
    form.selectBucket("Guilt-Free");
    form.selectSubcategory("Dining");
    form.selectCard("Visa");
    form.pressDigit(1);

    try {
      await submitAndSync(form);
      form.selectMerchant("Starbucks");
      form.selectMerchant("Unknown vendor");

      assert.equal(form.parentBucket, "Guilt-Free");
      assert.equal(form.subcategory, "Dining");
      assert.equal(form.card, "Visa");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("ignores missing merchant and card values in history", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      Response.json({
        transactions: [
          { ...recentMerchant(), merchant: null },
          { ...recentMerchant({ id: "2" }), card: null },
        ],
      });
    form.token = "token";

    try {
      await form.loadRecentTransactions();
      form.card = "";
      form.selectMerchant("Starbucks");

      assert.equal(form.subcategory, "Coffee & Snacks");
      assert.equal(form.card, "");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("ignores non-string cached merchants while typing", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ merchants: [42] });
    form.token = "token";

    try {
      await form.loadFrequentMerchants();
      form.updateCustomMerchant("Unknown vendor");

      assert.equal(form.merchant, "Unknown vendor");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("getTodayDate helper", () => {
  it("returns current local calendar date in YYYY-MM-DD format", () => {
    const today = getTodayDate();
    assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
    const now = new Date();
    const expected = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0"),
    ].join("-");
    assert.strictEqual(today, expected);
  });
});

describe("intakeForm ATM Keypad & Amount Entry (Scenario 1)", () => {
  it("initializes with zero amount and $0.00 display", () => {
    const form = intakeForm();
    assert.strictEqual(form.amountCents, 0);
    assert.strictEqual(form.formattedAmount, "$0.00");
    assert.strictEqual(form.grossAmount, 0);
  });

  it("shifts typed digits into cents format (1, 2, 5, 0 -> $12.50)", () => {
    const form = intakeForm();
    form.pressDigit(1);
    assert.strictEqual(form.amountCents, 1);
    assert.strictEqual(form.formattedAmount, "$0.01");

    form.pressDigit(2);
    assert.strictEqual(form.amountCents, 12);
    assert.strictEqual(form.formattedAmount, "$0.12");

    form.pressDigit(5);
    assert.strictEqual(form.amountCents, 125);
    assert.strictEqual(form.formattedAmount, "$1.25");

    form.pressDigit(0);
    assert.strictEqual(form.amountCents, 1250);
    assert.strictEqual(form.formattedAmount, "$12.50");
    assert.strictEqual(form.grossAmount, 12.5);
  });

  it("ignores leading zeros when amount is zero", () => {
    const form = intakeForm();
    form.pressDigit(0);
    assert.strictEqual(form.amountCents, 0);
    assert.strictEqual(form.formattedAmount, "$0.00");

    form.pressDigit(0);
    assert.strictEqual(form.amountCents, 0);
    assert.strictEqual(form.formattedAmount, "$0.00");
  });

  it("caps amount at maximum ceiling to prevent numeric overflow", () => {
    const form = intakeForm();
    form.amountCents = 9999999;
    form.pressDigit(9);
    assert.strictEqual(form.amountCents, 9999999);
    assert.strictEqual(form.statusMessage, "Maximum amount reached");
    assert.strictEqual(form.isError, true);

    form.pressBackspace();
    assert.strictEqual(form.statusMessage, "");
    assert.strictEqual(form.isError, false);
    assert.strictEqual(form.amountCents, 999999);

    form.amountCents = 10000000;
    form.pressDigit(1);
    assert.strictEqual(form.amountCents, 10000000);
    assert.strictEqual(form.statusMessage, "Maximum amount reached");

    form.pressClear();
    assert.strictEqual(form.statusMessage, "");
    assert.strictEqual(form.isError, false);
    assert.strictEqual(form.amountCents, 0);
  });

  it("pops the lowest digit on backspace", () => {
    const form = intakeForm();
    form.pressDigit(4);
    form.pressDigit(5);
    form.pressDigit(0);
    assert.strictEqual(form.formattedAmount, "$4.50");

    form.pressBackspace();
    assert.strictEqual(form.amountCents, 45);
    assert.strictEqual(form.formattedAmount, "$0.45");

    form.pressBackspace();
    assert.strictEqual(form.amountCents, 4);
    assert.strictEqual(form.formattedAmount, "$0.04");

    form.pressBackspace();
    assert.strictEqual(form.amountCents, 0);
    assert.strictEqual(form.formattedAmount, "$0.00");

    form.pressBackspace();
    assert.strictEqual(form.amountCents, 0);
    assert.strictEqual(form.formattedAmount, "$0.00");
  });

  it("resets amount to zero on clear", () => {
    const form = intakeForm();
    form.pressDigit(9);
    form.pressDigit(9);
    form.pressDigit(9);
    assert.strictEqual(form.formattedAmount, "$9.99");

    form.pressClear();
    assert.strictEqual(form.amountCents, 0);
    assert.strictEqual(form.formattedAmount, "$0.00");
  });

  it("ignores keypad presses while loading is in progress", () => {
    const form = intakeForm();
    form.pressDigit(5);
    form.loading = true;

    form.pressDigit(0);
    assert.strictEqual(form.amountCents, 5);

    form.pressBackspace();
    assert.strictEqual(form.amountCents, 5);

    form.pressClear();
    assert.strictEqual(form.amountCents, 5);
  });
});

describe("intakeForm Dynamic Subcategory Switching (Scenario 2)", () => {
  it("initializes with Guilt-Free and Dining selected", () => {
    const form = intakeForm();
    assert.strictEqual(form.parentBucket, "Guilt-Free");
    assert.strictEqual(form.subcategory, "Dining");
    assert.deepStrictEqual(form.subcategories, [
      "Dining",
      "Takeout",
      "Coffee & Snacks",
      "Bars",
      "Shopping",
      "Entertainment",
    ]);
  });

  it("switches subcategories dynamically when parent bucket changes and auto-selects first subcategory", () => {
    const form = intakeForm();

    form.selectBucket("Fixed Costs");
    assert.strictEqual(form.parentBucket, "Fixed Costs");
    assert.strictEqual(form.subcategory, "Rent");
    assert.deepStrictEqual(form.subcategories, [
      "Rent",
      "Utilities",
      "Groceries",
      "Subscriptions",
      "Transit",
      "Healthcare",
      "Fitness",
    ]);

    form.selectBucket("Savings");
    assert.strictEqual(form.parentBucket, "Savings");
    assert.strictEqual(form.subcategory, "Emergency Fund");
    assert.deepStrictEqual(form.subcategories, ["Emergency Fund", "Investments", "Travel Fund"]);

    form.selectBucket("Income");
    assert.strictEqual(form.parentBucket, "Income");
    assert.strictEqual(form.subcategory, "Salary");
    assert.deepStrictEqual(form.subcategories, ["Salary", "Other"]);
  });

  it("keeps Income positive and turns off credit mode when Income is selected", () => {
    const form = intakeForm();

    form.selectBucket("Income");
    form.toggleNegative();
    assert.strictEqual(form.isNegative, false);

    form.selectBucket("Guilt-Free");
    form.toggleNegative();
    assert.strictEqual(form.isNegative, true);

    form.selectBucket("Income");
    assert.strictEqual(form.parentBucket, "Income");
    assert.strictEqual(form.isNegative, false);
  });

  it("allows selecting a specific subcategory within the active bucket", () => {
    const form = intakeForm();
    form.selectBucket("Guilt-Free");
    form.selectSubcategory("Takeout");
    assert.strictEqual(form.subcategory, "Takeout");

    form.selectSubcategory("Coffee & Snacks");
    assert.strictEqual(form.subcategory, "Coffee & Snacks");
  });
});

describe("intakeForm Card and Merchant Selection", () => {
  it("allows selecting a card from available cards and toggling custom card", () => {
    const form = intakeForm();
    form.cards = ["Amex Gold", "Chase Sapphire"];
    form.card = "Amex Gold";
    form.selectCard("Chase Sapphire");
    assert.strictEqual(form.card, "Chase Sapphire");
    assert.strictEqual(form.isCustomCard, false);

    form.toggleCustomCard();
    assert.strictEqual(form.isCustomCard, true);

    form.updateCustomCard("Apple Card");
    assert.strictEqual(form.customCardInput, "Apple Card");
    assert.strictEqual(form.card, "Apple Card");

    form.toggleCustomCard();
    assert.strictEqual(form.isCustomCard, false);
    assert.strictEqual(form.card, "Amex Gold");

    form.toggleCustomCard();
    assert.strictEqual(form.isCustomCard, true);
    assert.strictEqual(form.card, "Apple Card");
  });

  it("allows selecting a merchant directly or via suggestions", () => {
    const form = intakeForm();
    assert.strictEqual(form.merchant, "");
    form.selectMerchant("Dig");
    assert.strictEqual(form.merchant, "Dig");
    assert.strictEqual(form.isCustomMerchant, false);
  });

  it("allows updating merchant input directly", () => {
    const form = intakeForm();
    form.updateMerchant("Local Bakery");
    assert.strictEqual(form.merchant, "Local Bakery");
    assert.strictEqual(form.customMerchantInput, "Local Bakery");

    form.updateMerchant("Another Bakery");
    assert.strictEqual(form.merchant, "Another Bakery");
  });
});

describe("intakeForm Token Persistence (Scenario 3)", () => {
  let mockStorage: MockLocalStorage;

  beforeEach(() => {
    mockStorage = new MockLocalStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: mockStorage,
      writable: true,
      configurable: true,
    });
  });

  it("restores cached merchants on startup and retains each built-in merchant once", () => {
    mockStorage.setItem(MERCHANTS_STORAGE_KEY, JSON.stringify(["Local Bakery", "Trader Joe's"]));
    const form = intakeForm();
    form.init();
    assert.ok(form.allMerchants.includes("Local Bakery"));
    for (const merchant of DEFAULT_FREQUENT_MERCHANTS) {
      assert.strictEqual(form.allMerchants.filter((value) => value === merchant).length, 1);
    }
  });

  it("loads existing token on init if present in localStorage", () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "saved-token-123");
    const form = intakeForm();
    form.init();
    assert.strictEqual(form.token, "saved-token-123");
    assert.strictEqual(form.hasToken, true);
  });

  it("saves token to localStorage and updates state", async () => {
    const form = intakeForm();
    form.openSettings();
    form.settingsTokenInput = "new-bearer-token";
    await form.saveToken();

    assert.strictEqual(form.token, "new-bearer-token");
    assert.strictEqual(mockStorage.getItem(TOKEN_STORAGE_KEY), "new-bearer-token");
    assert.strictEqual(form.isSettingsOpen, false);
    assert.strictEqual(form.hasToken, true);
  });

  it("removes token from localStorage and resets merchants, transactions, and cards", async () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "existing-token");
    mockStorage.setItem(CARDS_STORAGE_KEY, JSON.stringify(["Amex Gold"]));
    const form = intakeForm();
    form.token = "existing-token";
    form.cards = ["Amex Gold"];
    form.card = "Amex Gold";
    form.isCustomCard = false;
    form.frequentMerchants = ["Custom Store"];
    form.recentTransactions = [
      {
        id: "tx-test-1",
        date: "2026-09-30",
        card: "Amex Gold",
        parent_bucket: "Guilt-Free",
        subcategory: "Dining",
        merchant: "Custom Store",
        gross_amount: 10,
        reimbursement: 0,
        net_spend: 10,
        created_at: "2026-09-30 12:00:00",
      },
    ];

    form.openSettings();
    form.settingsTokenInput = "   ";
    await form.saveToken();

    assert.strictEqual(form.token, "");
    assert.strictEqual(mockStorage.getItem(TOKEN_STORAGE_KEY), null);
    assert.strictEqual(mockStorage.getItem(CARDS_STORAGE_KEY), null);
    assert.strictEqual(form.hasToken, false);
    assert.deepStrictEqual(form.frequentMerchants, DEFAULT_FREQUENT_MERCHANTS);
    assert.deepStrictEqual(form.recentTransactions, []);
    assert.deepStrictEqual(form.cards, []);
    assert.strictEqual(form.card, "");
    assert.strictEqual(form.isCustomCard, true);
    assert.strictEqual(form.autoCustomCard, true);
  });

  it("cancels settings without saving when closeSettings is called", () => {
    const form = intakeForm();
    form.token = "initial-token";
    form.openSettings();
    form.settingsTokenInput = "changed-but-canceled";
    form.closeSettings();

    assert.strictEqual(form.isSettingsOpen, false);
    assert.strictEqual(form.token, "initial-token");
    assert.strictEqual(form.settingsTokenInput, "initial-token");
    form.openSettings();
    assert.strictEqual(form.settingsTokenInput, "initial-token");
  });

  it("handles storage exceptions gracefully when localStorage is restricted", async () => {
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem() {
          throw new Error("SecurityError: Access denied");
        },
        setItem() {
          throw new Error("QuotaExceededError");
        },
        removeItem() {
          throw new Error("SecurityError");
        },
      },
      writable: true,
      configurable: true,
    });

    const form = intakeForm();
    form.init();
    assert.strictEqual(form.token, "");

    form.openSettings();
    form.settingsTokenInput = "token-without-crash";
    await form.saveToken();
    assert.strictEqual(form.token, "token-without-crash");
    assert.strictEqual(form.isSettingsOpen, false);
  });

  it("clears account caches and in-memory lists while keeping theme and fx rates", async () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "secret-token");
    mockStorage.setItem(MERCHANTS_STORAGE_KEY, JSON.stringify(["Secret Cafe"]));
    mockStorage.setItem(CARDS_STORAGE_KEY, JSON.stringify(["Secret Card"]));
    mockStorage.setItem(ACTIVITY_CACHE_KEY, JSON.stringify({ cached: true }));
    mockStorage.setItem(THEME_STYLE_STORAGE_KEY, "flat");
    mockStorage.setItem(COLOR_SCHEME_STORAGE_KEY, "dark");
    mockStorage.setItem(FX_RATES_STORAGE_KEY, JSON.stringify({ EUR: 1.2 }));
    const form = intakeForm();
    form.token = "secret-token";
    form.cards = ["Secret Card"];
    form.allMerchants = ["Secret Cafe", "Only Here"];
    form.frequentMerchants = ["Secret Cafe"];
    form.recentTransactions = [recentMerchant({ merchant: "Secret Cafe" })];
    form.cardHistoryTransactions = [recentMerchant({ merchant: "Secret Cafe" })];
    form.recentlySyncedTransactions = [recentMerchant({ merchant: "Secret Cafe" })];
    form.openSettings();
    form.settingsTokenInput = "";

    await form.saveToken();

    assert.strictEqual(form.token, "");
    assert.strictEqual(mockStorage.getItem(TOKEN_STORAGE_KEY), null);
    assert.strictEqual(mockStorage.getItem(MERCHANTS_STORAGE_KEY), null);
    assert.strictEqual(mockStorage.getItem(CARDS_STORAGE_KEY), null);
    assert.strictEqual(mockStorage.getItem(ACTIVITY_CACHE_KEY), null);
    assert.strictEqual(mockStorage.getItem(THEME_STYLE_STORAGE_KEY), "flat");
    assert.strictEqual(mockStorage.getItem(COLOR_SCHEME_STORAGE_KEY), "dark");
    assert.strictEqual(mockStorage.getItem(FX_RATES_STORAGE_KEY), JSON.stringify({ EUR: 1.2 }));
    assert.deepStrictEqual(form.frequentMerchants, DEFAULT_FREQUENT_MERCHANTS);
    assert.deepStrictEqual(form.recentTransactions, []);
    assert.deepStrictEqual(form.cardHistoryTransactions, []);
    assert.deepStrictEqual(form.recentlySyncedTransactions, []);
    assert.deepStrictEqual(form.allMerchants, DEFAULT_FREQUENT_MERCHANTS);
    assert.deepStrictEqual(form.cards, []);
  });

  it("does not throw when localStorage is missing or throws while clearing the token", async () => {
    const form = intakeForm();
    form.token = "secret-token";
    form.cards = ["Secret Card"];
    form.allMerchants = ["Secret Cafe"];
    form.frequentMerchants = ["Secret Cafe"];
    form.recentTransactions = [recentMerchant()];
    form.openSettings();
    form.settingsTokenInput = "";
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: undefined,
    });

    await form.saveToken();
    await discardLocalQueues();

    assert.strictEqual(form.token, "");
    assert.deepStrictEqual(form.cards, []);
    assert.deepStrictEqual(form.allMerchants, DEFAULT_FREQUENT_MERCHANTS);
    assert.deepStrictEqual(form.frequentMerchants, DEFAULT_FREQUENT_MERCHANTS);
    assert.deepStrictEqual(form.recentTransactions, []);

    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem(): string | null {
          throw new Error("SecurityError: Access denied");
        },
        setItem(): void {
          throw new Error("QuotaExceededError");
        },
        removeItem(): void {
          throw new Error("SecurityError");
        },
      },
    });
    form.token = "secret-token";
    form.cards = ["Secret Card"];
    form.allMerchants = ["Secret Cafe"];
    form.openSettings();
    form.settingsTokenInput = "   ";
    await form.saveToken();
    assert.strictEqual(form.token, "");
    assert.deepStrictEqual(form.cards, []);
    assert.deepStrictEqual(form.allMerchants, DEFAULT_FREQUENT_MERCHANTS);

    const backing = new Map<string, string>([
      [FALLBACK_STORAGE_KEY, JSON.stringify([pendingQueueItem()])],
      [DLQ_FALLBACK_STORAGE_KEY, JSON.stringify([failedQueueItem()])],
    ]);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem(key: string): string | null {
          return backing.get(key) ?? null;
        },
        setItem(): void {
          throw new Error("QuotaExceededError");
        },
        removeItem(): void {
          throw new Error("SecurityError");
        },
      },
    });
    const previousConfirm = Object.getOwnPropertyDescriptor(globalThis, "confirm");
    Object.defineProperty(globalThis, "confirm", { configurable: true, value: () => true });
    try {
      form.token = "secret-token";
      form.openSettings();
      form.settingsTokenInput = "";
      await form.saveToken();
      assert.strictEqual(form.token, "");
      assert.deepStrictEqual(form.cards, []);
    } finally {
      if (previousConfirm) Object.defineProperty(globalThis, "confirm", previousConfirm);
      else Reflect.deleteProperty(globalThis, "confirm");
    }
  });

  for (const source of ["outbox", "dead-letter"] as const) {
    it(`keeps ${source} fallback rows when clearing the token is cancelled`, async () => {
      const pendingRaw = JSON.stringify([pendingQueueItem()]);
      const failedRaw = JSON.stringify([failedQueueItem()]);
      if (source === "outbox") {
        mockStorage.setItem(FALLBACK_STORAGE_KEY, pendingRaw);
      } else {
        mockStorage.setItem(DLQ_FALLBACK_STORAGE_KEY, failedRaw);
      }
      mockStorage.setItem(TOKEN_STORAGE_KEY, "secret-token");
      mockStorage.setItem(MERCHANTS_STORAGE_KEY, JSON.stringify(["Secret Cafe"]));
      mockStorage.setItem(CARDS_STORAGE_KEY, JSON.stringify(["Secret Card"]));
      mockStorage.setItem(ACTIVITY_CACHE_KEY, JSON.stringify({ cached: true }));
      const form = intakeForm();
      form.token = "secret-token";
      form.cards = ["Secret Card"];
      form.allMerchants = ["Secret Cafe"];
      form.openSettings();
      form.settingsTokenInput = "";
      let asked = false;
      const previousConfirm = Object.getOwnPropertyDescriptor(globalThis, "confirm");
      Object.defineProperty(globalThis, "confirm", {
        configurable: true,
        value: () => {
          asked = true;
          return false;
        },
      });
      try {
        await form.saveToken();
        assert.strictEqual(asked, true);
        assert.strictEqual(mockStorage.getItem(TOKEN_STORAGE_KEY), null);
        assert.strictEqual(mockStorage.getItem(MERCHANTS_STORAGE_KEY), null);
        assert.strictEqual(mockStorage.getItem(CARDS_STORAGE_KEY), null);
        assert.strictEqual(mockStorage.getItem(ACTIVITY_CACHE_KEY), null);
        assert.deepStrictEqual(form.cards, []);
        assert.deepStrictEqual(form.allMerchants, DEFAULT_FREQUENT_MERCHANTS);
        if (source === "outbox") {
          assert.strictEqual(mockStorage.getItem(FALLBACK_STORAGE_KEY), pendingRaw);
          assert.strictEqual(mockStorage.getItem(DLQ_FALLBACK_STORAGE_KEY), null);
          assert.strictEqual((await getOutbox()).length, 1);
        } else {
          assert.strictEqual(mockStorage.getItem(DLQ_FALLBACK_STORAGE_KEY), failedRaw);
          assert.strictEqual(mockStorage.getItem(FALLBACK_STORAGE_KEY), null);
          assert.strictEqual((await getDeadLetterQueue()).length, 1);
        }
      } finally {
        if (previousConfirm) Object.defineProperty(globalThis, "confirm", previousConfirm);
        else Reflect.deleteProperty(globalThis, "confirm");
      }
    });
  }

  it("discards fallback outbox and dead-letter rows when discard is confirmed", async () => {
    mockStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify([pendingQueueItem()]));
    mockStorage.setItem(DLQ_FALLBACK_STORAGE_KEY, JSON.stringify([failedQueueItem()]));
    mockStorage.setItem(TOKEN_STORAGE_KEY, "secret-token");
    mockStorage.setItem(MERCHANTS_STORAGE_KEY, JSON.stringify(["Secret Cafe"]));
    mockStorage.setItem(CARDS_STORAGE_KEY, JSON.stringify(["Secret Card"]));
    mockStorage.setItem(ACTIVITY_CACHE_KEY, JSON.stringify({ cached: true }));
    const form = intakeForm();
    form.token = "secret-token";
    form.cards = ["Secret Card"];
    form.allMerchants = ["Secret Cafe"];
    form.frequentMerchants = ["Secret Cafe"];
    form.recentTransactions = [recentMerchant()];
    form.card = "Secret Card";
    form.isCustomCard = false;
    form.outboxCount = 1;
    form.deadLetterCount = 1;
    form.syncError = "Saved transactions will retry.";
    form.queueError = "Unable to retry this transaction.";
    form.pendingTransactions = [
      {
        id: "pending-1",
        card: "Secret Card",
        date: "2026-01-02",
        created_at: "2026-01-02 00:00:00",
      },
    ];
    form.openSettings();
    form.settingsTokenInput = " ";
    const previousConfirm = Object.getOwnPropertyDescriptor(globalThis, "confirm");
    Object.defineProperty(globalThis, "confirm", { configurable: true, value: () => true });
    try {
      await form.saveToken();
      assert.strictEqual(mockStorage.getItem(TOKEN_STORAGE_KEY), null);
      assert.strictEqual(mockStorage.getItem(MERCHANTS_STORAGE_KEY), null);
      assert.strictEqual(mockStorage.getItem(CARDS_STORAGE_KEY), null);
      assert.strictEqual(mockStorage.getItem(ACTIVITY_CACHE_KEY), null);
      assert.strictEqual(mockStorage.getItem(FALLBACK_STORAGE_KEY), null);
      assert.strictEqual(mockStorage.getItem(DLQ_FALLBACK_STORAGE_KEY), null);
      assert.deepStrictEqual(await getOutbox(), []);
      assert.deepStrictEqual(await getDeadLetterQueue(), []);
      assert.deepStrictEqual(form.cards, []);
      assert.strictEqual(form.card, "");
      assert.strictEqual(form.outboxCount, 0);
      assert.strictEqual(form.deadLetterCount, 0);
      assert.strictEqual(form.syncError, "");
      assert.strictEqual(form.queueError, "");
      assert.deepStrictEqual(form.pendingTransactions, []);
      assert.deepStrictEqual(form.recentTransactions, []);
      assert.deepStrictEqual(form.frequentMerchants, DEFAULT_FREQUENT_MERCHANTS);
      assert.deepStrictEqual(form.allMerchants, DEFAULT_FREQUENT_MERCHANTS);
    } finally {
      if (previousConfirm) Object.defineProperty(globalThis, "confirm", previousConfirm);
      else Reflect.deleteProperty(globalThis, "confirm");
    }
  });

  it("keeps saved rows visible when a confirmed discard cannot open IndexedDB", async () => {
    mockStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify([pendingQueueItem()]));
    mockStorage.setItem(TOKEN_STORAGE_KEY, "secret-token");
    const form = intakeForm();
    form.token = "secret-token";
    form.outboxCount = 1;
    form.openSettings();
    form.settingsTokenInput = "";
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: {
        open: () => {
          const request: { onerror?: (ev: unknown) => void; error?: Error } = {
            error: new Error("IDB open blocked"),
          };
          setTimeout(() => request.onerror?.({}), 0);
          return request;
        },
      },
    });
    const previousConfirm = Object.getOwnPropertyDescriptor(globalThis, "confirm");
    Object.defineProperty(globalThis, "confirm", { configurable: true, value: () => true });
    try {
      await form.saveToken();
      assert.strictEqual(form.outboxCount, 1);
      assert.strictEqual(form.syncError, "Unable to discard saved transactions.");
      assert.strictEqual(mockStorage.getItem(FALLBACK_STORAGE_KEY)?.includes("pending-1"), true);
      assert.strictEqual(mockStorage.getItem(TOKEN_STORAGE_KEY), null);
    } finally {
      Object.defineProperty(globalThis, "indexedDB", {
        configurable: true,
        writable: true,
        value: undefined,
      });
      if (previousConfirm) Object.defineProperty(globalThis, "confirm", previousConfirm);
      else Reflect.deleteProperty(globalThis, "confirm");
    }
  });

  it("still removes the token when the device queue cannot be read", async () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "secret-token");
    const form = intakeForm();
    form.token = "secret-token";
    form.syncError = "Saved transactions will retry.";
    form.queueError = "Unable to retry this transaction.";
    form.openSettings();
    form.settingsTokenInput = "";
    // A single row never sorts. Two numeric timestamps make created_at.localeCompare throw.
    await saveOutboxItem({ ...pendingQueueItem("a"), created_at: 1 as unknown as string });
    await saveOutboxItem({ ...pendingQueueItem("b"), created_at: 2 as unknown as string });
    let asked = false;
    const previousConfirm = Object.getOwnPropertyDescriptor(globalThis, "confirm");
    Object.defineProperty(globalThis, "confirm", {
      configurable: true,
      value: () => {
        asked = true;
        return true;
      },
    });
    try {
      await form.saveToken();
      assert.strictEqual(asked, false);
      assert.strictEqual(form.token, "");
      assert.strictEqual(mockStorage.getItem(TOKEN_STORAGE_KEY), null);
      assert.strictEqual(form.syncError, "");
      assert.strictEqual(form.queueError, "");
    } finally {
      if (previousConfirm) Object.defineProperty(globalThis, "confirm", previousConfirm);
      else Reflect.deleteProperty(globalThis, "confirm");
      await clearOutbox();
    }
  });

  it("does not restore merchant or card caches when a submission finishes after the token is cleared", async () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "secret-token");
    mockStorage.setItem(MERCHANTS_STORAGE_KEY, JSON.stringify(["Secret Cafe"]));
    mockStorage.setItem(CARDS_STORAGE_KEY, JSON.stringify(["Secret Card"]));
    const form = intakeForm();
    form.token = "secret-token";
    form.allMerchants = ["Secret Cafe"];
    form.cards = ["Secret Card"];
    form.amountCents = 150;
    form.card = "Secret Card";
    form.merchant = "New Cafe";
    form.openSettings();
    form.settingsTokenInput = "";
    const database = installPausableDatabase(2);
    let releaseFetch = (): void => {};
    let fetchStarted = (): void => {};
    const fetchCalled = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () =>
      new Promise<Response>((resolve) => {
        fetchStarted();
        releaseFetch = () => resolve(new Response("offline", { status: 503 }));
      });
    const previousConfirm = Object.getOwnPropertyDescriptor(globalThis, "confirm");
    Object.defineProperty(globalThis, "confirm", { configurable: true, value: () => false });
    try {
      const submitting = form.submitTransaction();
      await database.paused;
      await form.saveToken();
      database.releasePausedOpen();
      assert.strictEqual(await submitting, true);
      assert.strictEqual(form.allMerchants.includes("New Cafe"), false);
      assert.deepStrictEqual(form.cards, []);
      assert.strictEqual(form.isCustomCard, true);
      assert.strictEqual(form.autoCustomCard, true);
      assert.strictEqual(form.card, "");
      assert.strictEqual(mockStorage.getItem(MERCHANTS_STORAGE_KEY), null);
      assert.strictEqual(mockStorage.getItem(CARDS_STORAGE_KEY), null);
      assert.strictEqual(mockStorage.getItem(TOKEN_STORAGE_KEY), null);
    } finally {
      await fetchCalled;
      releaseFetch();
      await form.syncTask;
      database.restore();
      globalThis.fetch = originalFetch;
      if (previousConfirm) Object.defineProperty(globalThis, "confirm", previousConfirm);
      else Reflect.deleteProperty(globalThis, "confirm");
      await clearOutbox();
    }
  });

  it("does not restore caches when a tokenless clear finishes during submission", async () => {
    const form = intakeForm();
    form.amountCents = 150;
    form.card = "Cash";
    form.merchant = "New Cafe";
    form.allMerchants = ["Cafe"];
    form.cards = [];
    form.isCustomCard = true;
    form.autoCustomCard = true;
    form.openSettings();
    form.settingsTokenInput = "";
    const database = installPausableDatabase(2);
    let releaseFetch = (): void => {};
    let fetchStarted = (): void => {};
    const fetchCalled = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () =>
      new Promise<Response>((resolve) => {
        fetchStarted();
        releaseFetch = () => resolve(new Response("offline", { status: 503 }));
      });
    const previousConfirm = Object.getOwnPropertyDescriptor(globalThis, "confirm");
    Object.defineProperty(globalThis, "confirm", { configurable: true, value: () => false });
    try {
      const submitting = form.submitTransaction();
      await database.paused;
      await form.saveToken();
      database.releasePausedOpen();
      assert.strictEqual(await submitting, true);
      assert.strictEqual(form.allMerchants.includes("New Cafe"), false);
      assert.deepStrictEqual(form.cards, []);
      assert.strictEqual(form.isCustomCard, true);
      assert.strictEqual(form.autoCustomCard, true);
      assert.strictEqual(mockStorage.getItem(MERCHANTS_STORAGE_KEY), null);
      assert.strictEqual(mockStorage.getItem(CARDS_STORAGE_KEY), null);
    } finally {
      await fetchCalled;
      releaseFetch();
      await form.syncTask;
      database.restore();
      globalThis.fetch = originalFetch;
      if (previousConfirm) Object.defineProperty(globalThis, "confirm", previousConfirm);
      else Reflect.deleteProperty(globalThis, "confirm");
      await clearOutbox();
    }
  });

  it("does not cache a submission while a purge is in progress", async () => {
    const form = intakeForm();
    form.amountCents = 150;
    form.card = "Cash";
    form.merchant = "New Cafe";
    form.allMerchants = ["Cafe"];
    const database = installPausableDatabase(2);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => Promise.resolve(new Response("offline", { status: 503 }));
    try {
      const submitting = form.submitTransaction();
      await database.paused;
      form.purgingToken = true;
      database.releasePausedOpen();
      assert.strictEqual(await submitting, true);
      assert.strictEqual(form.allMerchants.includes("New Cafe"), false);
      assert.strictEqual(mockStorage.getItem(MERCHANTS_STORAGE_KEY), null);
      assert.strictEqual(mockStorage.getItem(CARDS_STORAGE_KEY), null);
    } finally {
      form.purgingToken = false;
      await form.syncTask;
      database.restore();
      globalThis.fetch = originalFetch;
      await clearOutbox();
    }
  });

  it("does not rewrite the merchant cache when a response arrives after the token is cleared", async () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "old-token");
    mockStorage.setItem(MERCHANTS_STORAGE_KEY, JSON.stringify(["Secret Cafe"]));
    const form = intakeForm();
    form.token = "old-token";
    form.allMerchants = ["Secret Cafe"];

    const fetchResult = Promise.withResolvers<Response>();
    const body = Promise.withResolvers<{ merchants: string[] }>();
    let readBody = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => fetchResult.promise;
    try {
      const loading = form.loadFrequentMerchants();
      fetchResult.resolve({
        ok: true,
        status: 200,
        json: () => {
          readBody = true;
          return body.promise;
        },
      } as Response);
      await Promise.resolve();
      assert.strictEqual(readBody, true);

      form.openSettings();
      form.settingsTokenInput = "";
      await form.saveToken();
      assert.strictEqual(mockStorage.getItem(MERCHANTS_STORAGE_KEY), null);

      body.resolve({ merchants: ["Stale Market"] });
      await loading;

      assert.strictEqual(mockStorage.getItem(MERCHANTS_STORAGE_KEY), null);
      assert.deepStrictEqual(form.allMerchants, DEFAULT_FREQUENT_MERCHANTS);
      assert.deepStrictEqual(form.frequentMerchants, DEFAULT_FREQUENT_MERCHANTS);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not restore account data when an in-flight sync finishes after the token is cleared", async () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "secret-token");
    mockStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify([pendingQueueItem("tx-sync")]));
    const form = intakeForm();
    form.token = "secret-token";
    form.cards = [];
    form.card = "";
    const posted = Promise.withResolvers<Response>();
    let fetches = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => {
      fetches += 1;
      return posted.promise;
    };
    try {
      const syncing = form.syncPendingOutbox(true);
      form.openSettings();
      form.settingsTokenInput = "";
      const saving = form.saveToken();
      await form.syncPendingOutbox(true);
      posted.resolve(
        new Response(JSON.stringify({ ok: true, id: "tx-sync" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await syncing;
      await saving;
      assert.deepStrictEqual(form.cards, []);
      assert.strictEqual(form.card, "");
      assert.deepStrictEqual(form.recentTransactions, []);
      assert.deepStrictEqual(form.cardHistoryTransactions, []);
      assert.deepStrictEqual(form.recentlySyncedTransactions, []);
      assert.strictEqual(mockStorage.getItem(CARDS_STORAGE_KEY), null);
      assert.strictEqual(mockStorage.getItem(MERCHANTS_STORAGE_KEY), null);
      assert.strictEqual(fetches, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps a replacement token when it is saved while an earlier clear is waiting", async () => {
    const pendingRaw = JSON.stringify([pendingQueueItem("tx-sync")]);
    mockStorage.setItem(TOKEN_STORAGE_KEY, "secret-token");
    mockStorage.setItem(MERCHANTS_STORAGE_KEY, JSON.stringify(["Secret Cafe"]));
    mockStorage.setItem(FALLBACK_STORAGE_KEY, pendingRaw);
    const form = intakeForm();
    form.token = "secret-token";
    form.cards = ["Amex Gold"];
    const gate = Promise.withResolvers<SyncResult>();
    form.syncTask = gate.promise;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ merchants: [], transactions: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    const previousConfirm = Object.getOwnPropertyDescriptor(globalThis, "confirm");
    Object.defineProperty(globalThis, "confirm", { configurable: true, value: () => true });
    try {
      form.openSettings();
      form.settingsTokenInput = "";
      const clearing = form.saveToken();
      form.openSettings();
      form.settingsTokenInput = "replacement-token";
      const replacing = form.saveToken();
      assert.strictEqual(form.isSettingsOpen, false);
      assert.strictEqual(form.token, "replacement-token");
      assert.strictEqual(mockStorage.getItem(TOKEN_STORAGE_KEY), "replacement-token");
      gate.resolve({ syncedCount: 0, failedCount: 0, unauthorized: false });
      await clearing;
      await replacing;
      if (form.syncTask) {
        await form.syncTask;
      }
      assert.strictEqual(form.token, "replacement-token");
      assert.strictEqual(mockStorage.getItem(TOKEN_STORAGE_KEY), "replacement-token");
      assert.strictEqual(mockStorage.getItem(MERCHANTS_STORAGE_KEY), null);
      assert.strictEqual((await getOutbox()).length, 1);
      assert.strictEqual(form.purgingToken, false);
    } finally {
      globalThis.fetch = originalFetch;
      if (previousConfirm) Object.defineProperty(globalThis, "confirm", previousConfirm);
      else Reflect.deleteProperty(globalThis, "confirm");
    }
  });

  it("removes account caches before the purge waits for sync", async () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "secret-token");
    mockStorage.setItem(MERCHANTS_STORAGE_KEY, JSON.stringify(["Secret Cafe"]));
    mockStorage.setItem(CARDS_STORAGE_KEY, JSON.stringify(["Amex Gold"]));
    mockStorage.setItem(ACTIVITY_CACHE_KEY, JSON.stringify({ cached: true }));
    const form = intakeForm();
    form.token = "secret-token";
    form.merchant = "Secret Cafe";
    form.customMerchantInput = "Secret Cafe";
    form.merchantUserSelected = true;
    form.authenticationFailed = true;
    form.cards = ["Amex Gold"];
    const gate = Promise.withResolvers<SyncResult>();
    form.syncTask = gate.promise;
    form.openSettings();
    form.settingsTokenInput = "";
    const clearing = form.saveToken();
    assert.strictEqual(mockStorage.getItem(TOKEN_STORAGE_KEY), null);
    assert.strictEqual(mockStorage.getItem(MERCHANTS_STORAGE_KEY), null);
    assert.strictEqual(mockStorage.getItem(CARDS_STORAGE_KEY), null);
    assert.strictEqual(mockStorage.getItem(ACTIVITY_CACHE_KEY), null);
    assert.strictEqual(form.merchant, "");
    assert.strictEqual(form.customMerchantInput, "");
    assert.strictEqual(form.merchantUserSelected, false);
    assert.strictEqual(form.authenticationFailed, false);
    assert.deepStrictEqual(form.cards, []);
    gate.resolve({ syncedCount: 0, failedCount: 0, unauthorized: false });
    await clearing;
    assert.strictEqual(form.purgingToken, false);
  });

  it("still purges caches when the in-flight sync rejects", async () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "secret-token");
    mockStorage.setItem(MERCHANTS_STORAGE_KEY, JSON.stringify(["Secret Cafe"]));
    const form = intakeForm();
    form.token = "secret-token";
    const failed = Promise.reject(new Error("sync failed"));
    failed.catch(() => {});
    form.syncTask = failed;
    form.openSettings();
    form.settingsTokenInput = "";
    await form.saveToken();
    assert.strictEqual(form.token, "");
    assert.strictEqual(mockStorage.getItem(TOKEN_STORAGE_KEY), null);
    assert.strictEqual(mockStorage.getItem(MERCHANTS_STORAGE_KEY), null);
    assert.strictEqual(form.purgingToken, false);
  });

  it("does not apply a token save that a newer save already replaced", async () => {
    const form = intakeForm();
    const gate = Promise.withResolvers<SyncResult>();
    form.syncTask = gate.promise;
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (input) => {
      urls.push(String(input));
      return Promise.resolve(
        new Response(JSON.stringify({ merchants: ["New Cafe"], transactions: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    };
    try {
      form.openSettings();
      form.settingsTokenInput = "";
      const clearing = form.saveToken();
      form.openSettings();
      form.settingsTokenInput = "first-token";
      const first = form.saveToken();
      form.openSettings();
      form.settingsTokenInput = "second-token";
      const second = form.saveToken();
      gate.resolve({ syncedCount: 0, failedCount: 0, unauthorized: false });
      await clearing;
      await first;
      await second;
      if (form.syncTask) {
        await form.syncTask;
      }
      assert.strictEqual(form.token, "second-token");
      assert.strictEqual(mockStorage.getItem(TOKEN_STORAGE_KEY), "second-token");
      assert.deepStrictEqual(urls, ["/api/merchants?limit=100", "/api/transactions?limit=50"]);
      assert.deepStrictEqual(form.frequentMerchants, ["New Cafe"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("applies a later token save when the earlier save rejects", async () => {
    const form = intakeForm();
    const failed = Promise.reject(new Error("save failed"));
    failed.catch(() => {});
    form.tokenSaveTask = failed;
    form.openSettings();
    form.settingsTokenInput = "replacement-token";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ merchants: [], transactions: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    try {
      await form.saveToken();
      if (form.syncTask) {
        await form.syncTask;
      }
      assert.strictEqual(form.token, "replacement-token");
      assert.strictEqual(mockStorage.getItem(TOKEN_STORAGE_KEY), "replacement-token");
      assert.strictEqual(form.purgingToken, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not enqueue a transaction while a token purge is in progress", async () => {
    const form = intakeForm();
    form.purgingToken = true;
    form.amountCents = 1250;
    form.card = "Amex Gold";
    form.merchant = "Cafe";
    const accepted = await form.submitTransaction();
    assert.strictEqual(accepted, false);
    assert.strictEqual(form.amountCents, 1250);
    assert.deepStrictEqual(await getOutbox(), []);
  });

  describe("intakeForm Theme and Appearance Settings", () => {
    let mockRoot: MockElement;
    const originalDoc = globalThis.document;

    beforeEach(() => {
      mockStorage = new MockLocalStorage();
      mockRoot = new MockElement();
      Object.defineProperty(globalThis, "localStorage", {
        value: mockStorage,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(globalThis, "document", {
        value: { documentElement: mockRoot },
        writable: true,
        configurable: true,
      });
    });

    afterEach(() => {
      Object.defineProperty(globalThis, "document", {
        value: originalDoc,
        writable: true,
        configurable: true,
      });
    });

    it("defaults to neumorphic themeStyle and system colorScheme when storage is empty", () => {
      const form = intakeForm();
      form.init();
      assert.strictEqual(form.themeStyle, "neumorphic");
      assert.strictEqual(form.colorScheme, "system");
      assert.strictEqual(mockRoot.getAttribute("data-theme-style"), null);
      assert.strictEqual(mockRoot.getAttribute("data-theme"), null);
    });

    it("loads existing themeStyle and colorScheme from localStorage on init", () => {
      mockStorage.setItem(THEME_STYLE_STORAGE_KEY, "flat");
      mockStorage.setItem(COLOR_SCHEME_STORAGE_KEY, "dark");
      const form = intakeForm();
      form.init();
      assert.strictEqual(form.themeStyle, "flat");
      assert.strictEqual(form.colorScheme, "dark");
      assert.strictEqual(mockRoot.getAttribute("data-theme-style"), "flat");
      assert.strictEqual(mockRoot.getAttribute("data-theme"), "dark");
    });

    it("setThemeStyle toggles between flat and neumorphic, updating storage and DOM", () => {
      const form = intakeForm();
      form.setThemeStyle("flat");
      assert.strictEqual(form.themeStyle, "flat");
      assert.strictEqual(mockStorage.getItem(THEME_STYLE_STORAGE_KEY), "flat");
      assert.strictEqual(mockRoot.getAttribute("data-theme-style"), "flat");

      form.setThemeStyle("neumorphic");
      assert.strictEqual(form.themeStyle, "neumorphic");
      assert.strictEqual(mockStorage.getItem(THEME_STYLE_STORAGE_KEY), "neumorphic");
      assert.strictEqual(mockRoot.getAttribute("data-theme-style"), null);
    });

    it("setColorScheme switches between light, dark, and system, updating storage and DOM", () => {
      const form = intakeForm();
      form.setColorScheme("light");
      assert.strictEqual(form.colorScheme, "light");
      assert.strictEqual(mockStorage.getItem(COLOR_SCHEME_STORAGE_KEY), "light");
      assert.strictEqual(mockRoot.getAttribute("data-theme"), "light");

      form.setColorScheme("dark");
      assert.strictEqual(form.colorScheme, "dark");
      assert.strictEqual(mockStorage.getItem(COLOR_SCHEME_STORAGE_KEY), "dark");
      assert.strictEqual(mockRoot.getAttribute("data-theme"), "dark");

      form.setColorScheme("system");
      assert.strictEqual(form.colorScheme, "system");
      assert.strictEqual(mockStorage.getItem(COLOR_SCHEME_STORAGE_KEY), null);
      assert.strictEqual(mockRoot.getAttribute("data-theme"), null);
    });

    it("handles restricted localStorage without throwing", () => {
      Object.defineProperty(globalThis, "localStorage", {
        value: {
          getItem() {
            throw new Error("SecurityError");
          },
          setItem() {
            throw new Error("QuotaExceededError");
          },
          removeItem() {
            throw new Error("SecurityError");
          },
        },
        writable: true,
        configurable: true,
      });

      const form = intakeForm();
      form.init();
      form.setThemeStyle("flat");
      assert.strictEqual(form.themeStyle, "flat");
      form.setColorScheme("dark");
      assert.strictEqual(form.colorScheme, "dark");
    });

    describe("syncThemeColorMeta", () => {
      let mockMetaLight: MockElement;
      let mockMetaDark: MockElement;

      beforeEach(() => {
        mockMetaLight = new MockElement();
        mockMetaDark = new MockElement();
        Object.defineProperty(globalThis, "document", {
          value: {
            querySelector(selector: string) {
              if (selector.includes('media*="light"')) return mockMetaLight;
              if (selector.includes('media*="dark"')) return mockMetaDark;
              return null;
            },
          },
          writable: true,
          configurable: true,
        });
      });

      it("synchronizes flat theme colors across color schemes", () => {
        syncThemeColorMeta("flat", "light");
        assert.strictEqual(mockMetaLight.getAttribute("content"), "#f8fafc");
        assert.strictEqual(mockMetaDark.getAttribute("content"), "#f8fafc");

        syncThemeColorMeta("flat", "dark");
        assert.strictEqual(mockMetaLight.getAttribute("content"), "#0f172a");
        assert.strictEqual(mockMetaDark.getAttribute("content"), "#0f172a");

        syncThemeColorMeta("flat", "system");
        assert.strictEqual(mockMetaLight.getAttribute("content"), "#f8fafc");
        assert.strictEqual(mockMetaDark.getAttribute("content"), "#0f172a");
      });

      it("synchronizes neumorphic theme colors across color schemes", () => {
        syncThemeColorMeta("neumorphic", "light");
        assert.strictEqual(mockMetaLight.getAttribute("content"), "#e0e5ec");
        assert.strictEqual(mockMetaDark.getAttribute("content"), "#e0e5ec");

        syncThemeColorMeta("neumorphic", "dark");
        assert.strictEqual(mockMetaLight.getAttribute("content"), "#1e232a");
        assert.strictEqual(mockMetaDark.getAttribute("content"), "#1e232a");

        syncThemeColorMeta("neumorphic", "system");
        assert.strictEqual(mockMetaLight.getAttribute("content"), "#e0e5ec");
        assert.strictEqual(mockMetaDark.getAttribute("content"), "#1e232a");
      });

      it("safely handles missing document or missing querySelector without errors", () => {
        Object.defineProperty(globalThis, "document", {
          value: undefined,
          writable: true,
          configurable: true,
        });
        assert.doesNotThrow(() => syncThemeColorMeta("flat", "dark"));
      });
    });
  });

  it("includes Authorization header in outgoing requests when token is configured", async () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "auth-token-456");
    const form = intakeForm();
    form.init();

    let capturedHeaders: Record<string, string> = {};
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, options?: RequestInit) => {
      capturedHeaders = (options?.headers as Record<string, string>) || {};
      return new Response(JSON.stringify({ ok: true, id: "tx-test" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      form.pressDigit(5);
      form.pressDigit(0);
      form.pressDigit(0);
      form.card = "Amex Gold";
      form.merchant = "Trader Joe's";

      const success = await submitAndSync(form);
      assert.strictEqual(success, true);
      assert.strictEqual(capturedHeaders.Authorization, "Bearer auth-token-456");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("intakeForm Recent Transactions Feed (Scenario 4)", () => {
  let mockStorage: MockLocalStorage;

  beforeEach(() => {
    mockStorage = new MockLocalStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: mockStorage,
      writable: true,
      configurable: true,
    });
  });

  it("fetches recent transactions when token is present", async () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "valid-token");
    const form = intakeForm();
    form.init();

    const sampleTransactions = [
      {
        id: "tx-1",
        date: "2026-09-30",
        card: "Amex Gold",
        parent_bucket: "Guilt-Free",
        subcategory: "Dining",
        merchant: "George Howell",
        gross_amount: 15.0,
        reimbursement: 0.0,
        net_spend: 15.0,
        created_at: "2026-09-30 09:00:00",
      },
    ];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: unknown) => {
      assert.strictEqual(String(url), "/api/transactions?limit=50");
      return new Response(JSON.stringify({ transactions: sampleTransactions }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      await form.loadRecentTransactions();
      assert.strictEqual(form.recentTransactions.length, 1);
      assert.strictEqual(form.recentTransactions[0].merchant, "George Howell");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("dynamically extracts and deduplicates cards from recent transactions", async () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "valid-token");
    const form = intakeForm();
    form.init();

    const sampleTransactions = [
      {
        id: "tx-1",
        date: "2026-09-30",
        card: "Chase Sapphire",
        parent_bucket: "Guilt-Free",
        subcategory: "Dining",
        merchant: "George Howell",
        gross_amount: 15.0,
        reimbursement: 0.0,
        net_spend: 15.0,
        created_at: "2026-09-30 09:00:00",
      },
      {
        id: "tx-2",
        date: "2026-09-29",
        card: "Amex Gold",
        parent_bucket: "Fixed Costs",
        subcategory: "Groceries",
        merchant: "Star Market",
        gross_amount: 50.0,
        reimbursement: 0.0,
        net_spend: 50.0,
        created_at: "2026-09-29 10:00:00",
      },
      {
        id: "tx-3",
        date: "2026-09-28",
        card: "Chase Sapphire",
        parent_bucket: "Guilt-Free",
        subcategory: "Dining",
        merchant: "Dig",
        gross_amount: 20.0,
        reimbursement: 0.0,
        net_spend: 20.0,
        created_at: "2026-09-28 12:00:00",
      },
    ];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response(JSON.stringify({ transactions: sampleTransactions }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      await form.loadRecentTransactions();
      assert.deepStrictEqual(form.cards, ["Chase Sapphire", "Amex Gold"]);
      assert.strictEqual(form.card, "Chase Sapphire");
      assert.strictEqual(form.isCustomCard, false);
      assert.strictEqual(
        mockStorage.getItem(CARDS_STORAGE_KEY),
        JSON.stringify(["Chase Sapphire", "Amex Gold"]),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves active custom card mode during background refresh", async () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "valid-token");
    const form = intakeForm();
    form.token = "valid-token";
    form.cards = ["Chase Sapphire"];
    form.card = "Chase Sapphire";
    form.toggleCustomCard();
    assert.strictEqual(form.isCustomCard, true);
    assert.strictEqual(form.autoCustomCard, false);
    assert.strictEqual(form.customCardInput, "");

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response(
        JSON.stringify({
          transactions: [
            {
              id: "tx-1",
              date: "2026-09-30",
              card: "Amex Gold",
              parent_bucket: "Guilt-Free",
              subcategory: "Dining",
              merchant: "Dig",
              gross_amount: 15.0,
              reimbursement: 0.0,
              net_spend: 15.0,
              created_at: "2026-09-30 09:00:00",
            },
          ],
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }) as unknown as typeof fetch;

    try {
      await form.loadRecentTransactions();
      assert.strictEqual(form.isCustomCard, true);
      assert.deepStrictEqual(form.cards, ["Amex Gold", "Chase Sapphire"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("loads recent transactions when token configured", async () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "valid-token");
    const form = intakeForm();
    form.init();

    let fetchCalled = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response(JSON.stringify({ transactions: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      await form.loadRecentTransactions();
      assert.strictEqual(fetchCalled, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("handles remote fetch errors gracefully without clearing existing recent transactions", async () => {
    const form = intakeForm();
    form.token = "valid-token";
    form.recentTransactions = [
      {
        id: "cached-1",
        date: "2026-09-30",
        card: "Amex Gold",
        parent_bucket: "Guilt-Free",
        subcategory: "Dining",
        merchant: "George Howell",
        gross_amount: 15.0,
        reimbursement: 0.0,
        net_spend: 15.0,
        created_at: "2026-09-30 09:00:00",
      },
    ];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("Network offline");
    }) as unknown as typeof fetch;

    try {
      await form.loadRecentTransactions();
      assert.strictEqual(form.recentTransactions.length, 1);
      assert.strictEqual(form.recentTransactions[0].id, "cached-1");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("intakeForm Frequent Merchants Loading", () => {
  it("fetches frequent merchants and updates list", async () => {
    const form = intakeForm();
    form.token = "valid-token";

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: unknown) => {
      assert.strictEqual(String(url), "/api/merchants?limit=100");
      return new Response(JSON.stringify({ merchants: ["Market Basket", "Star Market"] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      await form.loadFrequentMerchants();
      assert.deepStrictEqual(form.frequentMerchants, ["Market Basket", "Star Market"]);
      assert.strictEqual(form.merchant, "");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("handles merchant fetch errors gracefully without throwing", async () => {
    const form = intakeForm();
    form.token = "valid-token";

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response("Internal Server Error", { status: 500 });
    }) as unknown as typeof fetch;

    try {
      await form.loadFrequentMerchants();
      assert.deepStrictEqual(form.frequentMerchants, DEFAULT_FREQUENT_MERCHANTS);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves currently selected merchant if present in fetched frequent merchants", async () => {
    const form = intakeForm();
    form.token = "valid-token";
    form.merchant = "Star Market";

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response(
        JSON.stringify({ merchants: ["Market Basket", "Star Market", "Trader Joe's"] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      await form.loadFrequentMerchants();
      assert.strictEqual(form.merchant, "Star Market");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("ignores in-flight merchant responses if token changed", async () => {
    const form = intakeForm();
    form.token = "initial-token";

    let resolveFetch: ((res: Response) => void) | undefined;
    const pendingPromise = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => pendingPromise) as unknown as typeof fetch;

    try {
      const loadPromise = form.loadFrequentMerchants();
      form.token = "new-token";
      if (resolveFetch) {
        resolveFetch(
          new Response(JSON.stringify({ merchants: ["Stale Merchant"] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      await loadPromise;
      assert.deepStrictEqual(form.frequentMerchants, DEFAULT_FREQUENT_MERCHANTS);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("intakeForm Primary Intake Date Handling (Scenario 5)", () => {
  it("defaults to today's local date without user interaction", async () => {
    const form = intakeForm();
    const today = getTodayDate();
    assert.strictEqual(form.date, today);
    assert.strictEqual(form.isToday, true);

    let postedPayload: Record<string, unknown> = {};
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, options?: RequestInit) => {
      postedPayload = JSON.parse(String(options?.body));
      return new Response(JSON.stringify({ ok: true, id: "tx-auto-date" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      form.pressDigit(2);
      form.pressDigit(5);
      form.pressDigit(0);
      form.card = "Chase Sapphire";
      form.merchant = "Blue Bottle";

      const success = await submitAndSync(form);
      assert.strictEqual(success, true);
      assert.strictEqual(postedPayload.date, today);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("submits CAD when selected and confirms the currency", async () => {
    const form = intakeForm();
    let postedPayload: Record<string, unknown> = {};
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, options?: RequestInit) => {
      postedPayload = JSON.parse(String(options?.body));
      return new Response(JSON.stringify({ ok: true, id: "tx-cad" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      form.amountCents = 4500;
      form.card = "Amex Gold";
      form.merchant = "IGA";
      form.setCurrency("CAD");

      assert.strictEqual(await submitAndSync(form), true);
      assert.strictEqual(postedPayload.currency, "CAD");
      assert.strictEqual(form.statusMessage, "Saved CAD $45.00 at IGA");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("intakeForm Secondary Date Selection & Reset (Scenario 6)", () => {
  it("allows setting a historical date and resets back to today upon submission", async () => {
    const form = intakeForm();
    const today = getTodayDate();
    const pastDate = "2026-09-20";

    form.setDate(pastDate);
    assert.strictEqual(form.date, pastDate);
    assert.strictEqual(form.isToday, false);
    assert.strictEqual(form.isBackfill, true);

    // Empty date input is safely ignored
    form.setDate("");
    assert.strictEqual(form.date, pastDate);

    let postedPayload: Record<string, unknown> = {};
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, options?: RequestInit) => {
      postedPayload = JSON.parse(String(options?.body));
      return new Response(JSON.stringify({ ok: true, id: "tx-backfill" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      form.pressDigit(1);
      form.pressDigit(0);
      form.pressDigit(0);
      form.card = "Amex Gold";
      form.merchant = "Trader Joe's";

      const success = await submitAndSync(form);
      assert.strictEqual(success, true);
      assert.strictEqual(postedPayload.date, pastDate);
      assert.strictEqual(form.date, today);
      assert.strictEqual(form.isToday, true);
      assert.strictEqual(form.isBackfill, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("refreshes an untouched date after local midnight on visibility and submit", async () => {
    let now = new Date(2026, 2, 1, 23, 30, 0);
    const form = intakeForm();
    form.now = () => now;
    form.resetDateToToday();
    assert.strictEqual(form.date, "2026-03-01");
    assert.strictEqual(form.dateEdited, false);

    const listeners: Record<string, () => void> = {};
    const page = {
      visibilityState: "hidden",
      documentElement: {
        setAttribute(): void {},
        removeAttribute(): void {},
      },
      addEventListener(type: string, listener: () => void): void {
        listeners[`document:${type}`] = listener;
      },
    };
    const win = {
      addEventListener(type: string, listener: () => void): void {
        listeners[`window:${type}`] = listener;
      },
    };
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      writable: true,
      value: page,
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: win,
    });
    form.init();
    assert.strictEqual(typeof listeners["document:visibilitychange"], "function");

    now = new Date(2026, 2, 2, 0, 5, 0);
    listeners["document:visibilitychange"]?.();
    assert.strictEqual(form.date, "2026-03-01");

    page.visibilityState = "visible";
    listeners["document:visibilitychange"]?.();
    assert.strictEqual(form.date, "2026-03-02");
    assert.strictEqual(form.isToday, true);

    let posted = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, options?: RequestInit) => {
      posted = JSON.parse(String(options?.body)).date as string;
      return new Response(JSON.stringify({ ok: true, id: "tx-midnight" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      now = new Date(2026, 2, 3, 0, 5, 0);
      form.amountCents = 100;
      form.card = "Cash";
      form.merchant = "Cafe";
      assert.strictEqual(await submitAndSync(form), true);
      assert.strictEqual(posted, "2026-03-03");
      assert.strictEqual(form.dateEdited, false);
      assert.strictEqual(form.date, "2026-03-03");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps a selected date across midnight, reload, and sync", async () => {
    const selected = "2026-02-28";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("Offline");
    };

    try {
      const form = intakeForm();
      form.now = () => new Date(2026, 1, 28, 23, 50, 0);
      form.resetDateToToday();
      form.setDate(getTodayDate(form.now()));
      form.now = () => new Date(2026, 2, 1, 0, 5, 0);
      form.refreshUneditedDate();
      assert.strictEqual(form.date, "2026-02-28");

      form.setDate(selected);
      form.amountCents = 250;
      form.card = "Cash";
      form.merchant = "7-Eleven";
      assert.strictEqual(await form.submitTransaction(), true);
      await form.syncTask;

      const queued = await getOutbox();
      assert.strictEqual(queued.length, 1);
      assert.strictEqual(queued[0]?.date, selected);

      let posted = "";
      globalThis.fetch = (async (_url: unknown, options?: RequestInit) => {
        posted = JSON.parse(String(options?.body)).date as string;
        return new Response(JSON.stringify({ ok: true, id: "tx-kept" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      const reloaded = intakeForm();
      reloaded.now = () => new Date(2026, 2, 1, 0, 5, 0);
      reloaded.refreshUneditedDate();
      await reloaded.syncPendingOutbox(true);
      assert.strictEqual(posted, selected);
      assert.strictEqual((await getOutbox()).length, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("intakeForm Submission Validation and Error Handling", () => {
  it("rejects submission when amount is zero", async () => {
    const form = intakeForm();
    form.amountCents = 0;
    form.card = "Amex Gold";
    form.merchant = "Trader Joe's";

    const result = await submitAndSync(form);
    assert.strictEqual(result, false);
    assert.strictEqual(form.isError, true);
    assert.strictEqual(form.statusMessage, "Please enter an amount");
  });

  it("rejects submission when card is empty or whitespace", async () => {
    const form = intakeForm();
    form.pressDigit(5);
    form.pressDigit(0);
    form.card = "   ";
    form.merchant = "Trader Joe's";

    const result = await submitAndSync(form);
    assert.strictEqual(result, false);
    assert.strictEqual(form.isError, true);
    assert.strictEqual(form.statusMessage, "Please select or enter a card");
  });

  it("rejects submission when merchant is empty or whitespace", async () => {
    const form = intakeForm();
    form.pressDigit(5);
    form.pressDigit(0);
    form.card = "Amex Gold";
    form.merchant = "   ";

    const result = await submitAndSync(form);
    assert.strictEqual(result, false);
    assert.strictEqual(form.isError, true);
    assert.strictEqual(form.statusMessage, "Please select or enter a merchant");
  });

  it("handles server-side rejection (HTTP 400)", async () => {
    const form = intakeForm();
    form.pressDigit(1);
    form.pressDigit(5);
    form.pressDigit(0);
    form.card = "Amex Gold";
    form.merchant = "Trader Joe's";

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response(JSON.stringify({ error: "Validation failed" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      const result = await submitAndSync(form);
      assert.strictEqual(result, true);
      assert.strictEqual(form.syncError, "Validation failed");
      assert.strictEqual(form.deadLetterCount, 1);
      assert.match(form.persistentSyncMessage, /failed transaction/);
      assert.strictEqual(form.statusMessage, "Saved $1.50 at Trader Joe's");
    } finally {
      globalThis.fetch = originalFetch;
      await clearDeadLetterQueue();
    }
  });

  it("handles network failure by optimistically queueing in outbox", async () => {
    const form = intakeForm();
    form.pressDigit(1);
    form.pressDigit(5);
    form.pressDigit(0);
    form.card = "Amex Gold";
    form.merchant = "Trader Joe's";

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("Failed to connect");
    }) as unknown as typeof fetch;

    try {
      const result = await submitAndSync(form);
      assert.strictEqual(result, true);
      assert.strictEqual(form.isError, false);
      assert.strictEqual(form.statusMessage, "Saved $1.50 at Trader Joe's");
      assert.strictEqual(form.amountCents, 0);
      assert.strictEqual(form.outboxCount, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves saved credit confirmation and queues for retry when backend rejects negative gross_amount due to rollback", async () => {
    const form = intakeForm();
    form.pressDigit(2);
    form.pressDigit(5);
    form.pressDigit(0);
    form.pressDigit(0);
    form.card = "Amex Gold";
    form.merchant = "Uniqlo";
    form.toggleNegative();

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response(
        JSON.stringify({ error: "Validation failed: gross_amount must be a positive number" }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        },
      );
    }) as unknown as typeof fetch;

    try {
      const result = await submitAndSync(form);
      assert.strictEqual(result, true);
      assert.strictEqual(form.isError, false);
      assert.strictEqual(form.statusMessage, "Saved credit of $25.00 at Uniqlo");
      assert.strictEqual(form.amountCents, 0);
      assert.strictEqual(form.isNegative, false);
      assert.strictEqual(form.outboxCount, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("clears custom merchant state on successful local submit", async () => {
    const form = intakeForm();
    form.pressDigit(2);
    form.pressDigit(5);
    form.pressDigit(0);
    form.card = "Amex Gold";
    form.toggleCustomMerchant();
    form.updateCustomMerchant("Neighborhood Pharmacy");

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response(JSON.stringify({ ok: true, id: "tx-custom-success" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      const success = await submitAndSync(form);
      assert.strictEqual(success, true);
      assert.strictEqual(form.isCustomMerchant, false);
      assert.strictEqual(form.customMerchantInput, "");
      assert.strictEqual(form.merchant, "");
      assert.strictEqual(form.statusMessage, "Saved $2.50 at Neighborhood Pharmacy");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("accepts consecutive entries while the first network request is pending", {
    timeout: 2000,
  }, async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    const firstResponse = Promise.withResolvers<Response>();
    const payloads: Array<Record<string, unknown>> = [];
    globalThis.fetch = async (_input, options) => {
      payloads.push(JSON.parse(String(options?.body)));
      return payloads.length === 1
        ? firstResponse.promise
        : Response.json({ ok: true }, { status: 201 });
    };
    form.token = "token";
    form.cards = ["Visa"];
    form.card = "Visa";
    form.updateMerchant("First shop");
    form.amountCents = 1250;

    try {
      assert.equal(await form.submitTransaction(), true);
      assert.equal(form.loading, false);
      assert.equal(form.isSyncing, true);
      assert.equal(form.merchant, "");
      form.pressDigit(5);
      form.updateMerchant("Second shop");
      assert.equal(form.amountCents, 5);
      assert.equal(await form.submitTransaction(), true);
      assert.equal(form.loading, false);
      assert.equal(form.outboxCount, 2);
      assert.equal(payloads.length, 1);
      form.pressDigit(9);
      form.updateMerchant("Third shop");
      firstResponse.resolve(Response.json({ ok: true }, { status: 201 }));
      await form.syncTask;
      assert.equal(payloads.length, 2);
      assert.equal(payloads[0].merchant, "First shop");
      assert.equal(payloads[1].merchant, "Second shop");
      assert.equal(payloads[1].gross_amount, 0.05);
      assert.notEqual(payloads[0].id, payloads[1].id);
      assert.equal(form.outboxCount, 0);
      assert.equal(form.isSyncing, false);
      assert.equal(form.amountCents, 9);
      assert.equal(form.merchant, "Third shop");
    } finally {
      firstResponse.resolve(Response.json({ ok: true }, { status: 201 }));
      await form.syncTask;
      globalThis.fetch = originalFetch;
    }
  });

  it("resets direct entry fields and inference while preserving saved configuration", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("Offline");
    };
    form.token = "saved-token";
    form.themeStyle = "flat";
    form.colorScheme = "dark";
    form.cards = ["Visa"];
    form.card = "Visa";
    form.setCurrency("CAD");
    form.updateMerchant("Starbucks");
    form.setDate("2026-01-01");
    form.toggleNegative();
    form.amountCents = 1234;
    form.merchantSuggestionsOpen = true;

    try {
      assert.equal(await submitAndSync(form), true);
      assert.equal(form.amountCents, 0);
      assert.equal(form.merchant, "");
      assert.equal(form.customMerchantInput, "");
      assert.equal(form.merchantSuggestionsOpen, false);
      assert.equal(form.highlightedMerchant, null);
      assert.equal(form.isNegative, false);
      assert.equal(form.date, getTodayDate());
      assert.equal(form.parentBucket, "Guilt-Free");
      assert.equal(form.subcategory, "Dining");
      assert.equal(form.card, form.cards[0]);
      assert.equal(form.categoryManuallySelected, false);
      assert.equal(form.cardManuallySelected, false);
      assert.equal(form.merchantInferenceRequested, false);
      assert.equal(form.merchantUserSelected, false);
      assert.equal(form.inferredCategoryBaseline, undefined);
      assert.equal(form.inferredCardBaseline, undefined);
      assert.equal(form.token, "saved-token");
      assert.equal(form.themeStyle, "flat");
      assert.equal(form.colorScheme, "dark");
      assert.equal(form.currency, "CAD");
      assert.ok(form.cards.includes("Visa"));
      assert.ok(form.allMerchants.includes("Starbucks"));
      assert.equal(form.outboxCount, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("reports unexpected background failures without rejecting a saved entry", async () => {
    const form = intakeForm();
    form.card = "Visa";
    form.merchant = "Local shop";
    form.amountCents = 100;
    form.syncPendingOutbox = async () => {
      throw new Error("Storage temporarily unavailable");
    };

    assert.equal(await form.submitTransaction(), true);
    await Promise.resolve();
    assert.equal(form.loading, false);
    assert.equal(form.syncError, "Storage temporarily unavailable");
    assert.equal(form.statusMessage, "Saved $1.00 at Local shop");
  });

  it("blocks submission when loading is already in progress", async () => {
    const form = intakeForm();
    form.amountCents = 1500;
    form.card = "Amex Gold";
    form.merchant = "Trader Joe's";
    form.loading = true;

    const result = await submitAndSync(form);
    assert.strictEqual(result, false);
    assert.strictEqual(form.outboxCount, 0);
  });

  it("blocks rapid concurrent submissions via synchronous loading guard", async () => {
    const form = intakeForm();
    form.amountCents = 1500;
    form.card = "Amex Gold";
    form.merchant = "Trader Joe's";

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response(JSON.stringify({ ok: true, id: "tx-rapid" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      const firstSubmit = form.submitTransaction();
      const secondSubmit = form.submitTransaction();

      const [res1, res2] = await Promise.all([firstSubmit, secondSubmit]);
      assert.strictEqual(res1, true);
      assert.strictEqual(res2, false);
      assert.strictEqual(form.loading, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("intakeForm Card Lifecycle and Storage", () => {
  let mockStorage: MockLocalStorage;

  beforeEach(() => {
    mockStorage = new MockLocalStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: mockStorage,
      writable: true,
      configurable: true,
    });
  });

  it("loads stored cards on init and sets first card as selected", () => {
    mockStorage.setItem(CARDS_STORAGE_KEY, JSON.stringify(["Apple Card", "Discover"]));
    const form = intakeForm();
    form.init();
    assert.deepStrictEqual(form.cards, ["Apple Card", "Discover"]);
    assert.strictEqual(form.card, "Apple Card");
    assert.strictEqual(form.isCustomCard, false);
  });

  it("sets isCustomCard to true on init when no cards exist", () => {
    const form = intakeForm();
    form.init();
    assert.deepStrictEqual(form.cards, []);
    assert.strictEqual(form.card, "");
    assert.strictEqual(form.isCustomCard, true);
  });

  it("ignores non-array or malformed data in localStorage cards", () => {
    mockStorage.setItem(CARDS_STORAGE_KEY, "not-json");
    const form = intakeForm();
    form.init();
    assert.deepStrictEqual(form.cards, []);
    assert.strictEqual(form.isCustomCard, true);

    mockStorage.setItem(CARDS_STORAGE_KEY, JSON.stringify([123, null]));
    const form2 = intakeForm();
    form2.init();
    assert.deepStrictEqual(form2.cards, []);
    assert.strictEqual(form2.isCustomCard, true);
  });

  it("persists custom card and prepends to cards list on successful submission", async () => {
    const form = intakeForm();
    form.init();
    assert.strictEqual(form.isCustomCard, true);

    form.pressDigit(2);
    form.pressDigit(0);
    form.pressDigit(0);
    form.updateCustomCard("Bilt Mastercard");
    form.merchant = "Trader Joe's";

    let postedPayload: Record<string, unknown> = {};
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, options?: RequestInit) => {
      postedPayload = JSON.parse(String(options?.body));
      return new Response(JSON.stringify({ ok: true, id: "tx-custom-card" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      const success = await submitAndSync(form);
      assert.strictEqual(success, true);
      assert.strictEqual(postedPayload.card, "Bilt Mastercard");
      assert.deepStrictEqual(form.cards, ["Bilt Mastercard"]);
      assert.strictEqual(form.card, "Bilt Mastercard");
      assert.strictEqual(form.isCustomCard, false);
      assert.strictEqual(form.customCardInput, "");
      assert.strictEqual(
        mockStorage.getItem(CARDS_STORAGE_KEY),
        JSON.stringify(["Bilt Mastercard"]),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not duplicate existing card in cards list when submitted as custom card", async () => {
    mockStorage.setItem(CARDS_STORAGE_KEY, JSON.stringify(["Bilt Mastercard"]));
    const form = intakeForm();
    form.init();

    form.toggleCustomCard();
    form.updateCustomCard("Bilt Mastercard");
    form.pressDigit(1);
    form.pressDigit(0);
    form.pressDigit(0);
    form.merchant = "Trader Joe's";

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response(JSON.stringify({ ok: true, id: "tx-dup-card" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      const success = await submitAndSync(form);
      assert.strictEqual(success, true);
      assert.deepStrictEqual(form.cards, ["Bilt Mastercard"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Credit Card Sorting by Frequency and Recency (Issue #164)", () => {
  let mockStorage: MockLocalStorage;

  beforeEach(() => {
    mockStorage = new MockLocalStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: mockStorage,
      writable: true,
      configurable: true,
    });
  });

  const createTx = (card: string, date: string, created_at?: string): RecentTransaction => ({
    id: `tx-${Math.random()}`,
    date,
    card,
    parent_bucket: "Fixed Costs",
    subcategory: "Transit",
    merchant: "MBTA",
    gross_amount: 2.4,
    reimbursement: 0,
    net_spend: 2.4,
    created_at: created_at ?? `${date}T00:00:00Z`,
  });

  it("sortCards sorts primarily by frequency descending", () => {
    const cards = ["Historical", "Amex Gold", "Chase", "RBC Visa"];
    const transactions = [
      createTx("Chase", "2026-11-01"),
      createTx("RBC Visa", "2026-11-01"),
      createTx("RBC Visa", "2026-11-02"),
      createTx("RBC Visa", "2026-11-03"),
      createTx("Chase", "2026-11-02"),
      createTx("Amex Gold", "2026-11-05"),
    ];
    // RBC Visa: 3, Chase: 2, Amex Gold: 1, Historical: 0
    const sorted = sortCards(cards, transactions);
    assert.deepStrictEqual(sorted, ["RBC Visa", "Chase", "Amex Gold", "Historical"]);
  });

  it("sortCards breaks frequency ties using recency (most recent first)", () => {
    const cards = ["Amex Gold", "Chase"];
    const transactions = [
      createTx("Amex Gold", "2026-11-01", "2026-11-01T10:00:00Z"),
      createTx("Chase", "2026-11-05", "2026-11-05T10:00:00Z"),
    ];
    // Both have frequency 1; Chase is newer
    const sorted = sortCards(cards, transactions);
    assert.deepStrictEqual(sorted, ["Chase", "Amex Gold"]);
  });

  it("sortCards breaks equal frequency and recency ties using stable alphabetical sort", () => {
    const cards = ["Visa Platinum", "Apple Card", "Discover"];
    const transactions = [
      createTx("Visa Platinum", "2026-11-01", "2026-11-01T10:00:00Z"),
      createTx("Apple Card", "2026-11-01", "2026-11-01T10:00:00Z"),
      createTx("Discover", "2026-11-01", "2026-11-01T10:00:00Z"),
    ];
    // All 3 have frequency 1 and exact same timestamp; alphabetical tie-breaker
    const sorted = sortCards(cards, transactions);
    assert.deepStrictEqual(sorted, ["Apple Card", "Discover", "Visa Platinum"]);
  });

  it("sortCards breaks zero-count ties using stable alphabetical sort", () => {
    const cards = ["Zenith Card", "Apex Card"];
    const sorted = sortCards(cards, []);
    assert.deepStrictEqual(sorted, ["Apex Card", "Zenith Card"]);
  });

  it("sortCards handles empty or single card input cleanly", () => {
    assert.deepStrictEqual(sortCards([], []), []);
    assert.deepStrictEqual(sortCards(["Only Card"], []), ["Only Card"]);
  });

  it("computeCardUsage aggregates frequency counts and extracts latest timestamps", () => {
    const transactions = [
      createTx("Amex Gold", "2026-11-01", "2026-11-01T10:00:00Z"),
      createTx("Amex Gold", "2026-11-05", "2026-11-05T12:00:00Z"),
      createTx("Chase", "2026-11-03", "2026-11-03T08:00:00Z"),
    ];

    const stats = computeCardUsage(transactions);
    const amex = stats.get("Amex Gold");
    const chase = stats.get("Chase");

    assert.equal(amex?.count, 2);
    assert.equal(amex?.latestTimestamp, Date.parse("2026-11-05T12:00:00Z"));
    assert.equal(chase?.count, 1);
    assert.equal(chase?.latestTimestamp, Date.parse("2026-11-03T08:00:00Z"));
  });

  it("parseTimestamp ranks transaction date before entry creation time for backdated expenses", () => {
    // Transaction on Nov 1 entered on Nov 9 afternoon
    const backdatedTs = parseTimestamp("2026-11-01", "2026-11-09 15:30:00");
    // Transaction on Nov 8 entered on Nov 8 morning
    const newerTs = parseTimestamp("2026-11-08", "2026-11-08 09:00:00");

    assert.ok(
      newerTs > backdatedTs,
      "Nov 8 purchase must rank more recent than backdated Nov 1 purchase",
    );
  });

  it("parseTimestamp normalizes timezone-naive SQLite timestamp strings to UTC and falls back to date or created_at when one is missing", () => {
    const sqliteTs = parseTimestamp("2026-11-05", "2026-11-05 12:00:00");
    const expectedUtc = Date.parse("2026-11-05T12:00:00Z");
    assert.strictEqual(sqliteTs, expectedUtc);

    // Date only (no created_at)
    assert.strictEqual(parseTimestamp("2026-11-05", undefined), Date.parse("2026-11-05T00:00:00Z"));
    // Created_at only (no date)
    assert.strictEqual(
      parseTimestamp(undefined, "2026-11-05T12:00:00Z"),
      Date.parse("2026-11-05T12:00:00Z"),
    );
  });

  it("compareAlphabetical provides deterministic tie-break for case or accent differences", () => {
    assert.ok(compareAlphabetical("Visa", "visa") !== 0);
    assert.strictEqual(compareAlphabetical("Visa", "Visa"), 0);
    const sorted = ["Visa", "visa"].sort(compareAlphabetical);
    assert.deepStrictEqual(sorted, ["visa", "Visa"]);
  });

  it("intakeForm loadRecentTransactions automatically sorts cards by frequency and recency across the 50-item history", async () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "valid-token");
    mockStorage.setItem(CARDS_STORAGE_KEY, JSON.stringify(["Historical"]));
    const form = intakeForm();
    form.init();
    assert.deepStrictEqual(form.cards, ["Historical"]);
    assert.strictEqual(form.card, "Historical");

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      const transactions = [
        createTx("Amex Gold", "2026-11-09", "2026-11-09 10:00:00"),
        createTx("Amex Gold", "2026-11-08", "2026-11-08 10:00:00"),
        ...Array.from({ length: 10 }, (_, i) =>
          createTx(
            "RBC Visa",
            `2026-10-${String(i + 1).padStart(2, "0")}`,
            `2026-10-${String(i + 1).padStart(2, "0")} 12:00:00`,
          ),
        ),
      ];
      return new Response(JSON.stringify({ transactions }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      await form.loadRecentTransactions();
      assert.deepStrictEqual(form.cards, ["RBC Visa", "Amex Gold", "Historical"]);
      assert.strictEqual(form.card, "RBC Visa");
      assert.deepStrictEqual(JSON.parse(mockStorage.getItem(CARDS_STORAGE_KEY) ?? "[]"), [
        "RBC Visa",
        "Amex Gold",
        "Historical",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("intakeForm submitTransaction immediately re-sorts cards when pending transaction changes frequency or recency", async () => {
    const form = intakeForm();
    form.cards = ["Amex Gold", "Chase"];
    form.cardHistoryTransactions = [createTx("Amex Gold", "2026-11-01", "2026-11-01 10:00:00")];
    form.selectCard("Chase");
    form.merchant = "Coffee";
    form.amountCents = 500;
    form.date = "2026-11-09";

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("Offline");
    }) as unknown as typeof fetch;

    try {
      await submitAndSync(form);
      // Both Chase and Amex Gold now have 1 transaction, but Chase is newer (2026-11-09 vs 2026-11-01)
      assert.deepStrictEqual(form.cards, ["Chase", "Amex Gold"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  it("intakeForm loadRecentTransactions preserves newly synced transactions when a concurrent older response arrives", async () => {
    const form = intakeForm();
    form.token = "valid-token";
    form.cards = ["Amex Gold", "RBC Visa"];

    const getResponse = Promise.withResolvers<Response>();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, options?: RequestInit) => {
      if (options?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, id: "synced-1" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (String(input).includes("/api/transactions")) {
        return getResponse.promise;
      }
      return new Response(JSON.stringify({ merchants: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      // 1. Start deferred GET /api/transactions?limit=50
      const loadingPromise = form.loadRecentTransactions();

      // 2. Submit and sync a transaction while the GET is still in flight
      form.selectCard("RBC Visa");
      form.merchant = "Coffee";
      form.amountCents = 450;
      form.date = "2026-11-09";
      const submitted = await submitAndSync(form);
      assert.strictEqual(submitted, true);

      // 3. Resolve the older GET response without the newly synced transaction
      getResponse.resolve(
        new Response(
          JSON.stringify({
            transactions: [createTx("Amex Gold", "2026-11-01", "2026-11-01 10:00:00")],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
      await loadingPromise;

      assert.strictEqual(form.recentTransactions.length, 2);
      // Both have 1 tx, RBC Visa is newer (Nov 9 vs Nov 1)
      assert.deepStrictEqual(form.cards, ["RBC Visa", "Amex Gold"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("sortCards breaks same-date and same-time-of-day ties using full creation timestamp", () => {
    const cards = ["Card A", "Card B"];
    const transactions = [
      // Both backdated to 2026-11-01 at 09:00:00 UTC, but Card B was created on a later day
      createTx("Card A", "2026-11-01", "2026-11-02T09:00:00Z"),
      createTx("Card B", "2026-11-01", "2026-11-05T09:00:00Z"),
    ];
    assert.deepStrictEqual(sortCards(cards, transactions), ["Card B", "Card A"]);
  });

  it("intakeForm init handles restricted localStorage getter without throwing", () => {
    Object.defineProperty(globalThis, "localStorage", {
      get() {
        throw new Error("SecurityError: Storage is disabled");
      },
      configurable: true,
    });
    const form = intakeForm();
    assert.doesNotThrow(() => form.init());
    assert.strictEqual(form.isCustomCard, true);
    assert.strictEqual(form.autoCustomCard, true);
  });
});

describe("intakeForm Credit and Reimbursement Workflows (Issue #89)", () => {
  it("initializes in standard expense mode with isNegative=false", () => {
    const form = intakeForm();
    assert.strictEqual(form.isNegative, false);
    assert.strictEqual(form.submitButtonLabel, "Save Transaction");
    assert.strictEqual(form.grossAmount, 0);
    assert.strictEqual(form.netAmountCents, 0);
  });

  it("toggles negative credit mode, updates display with negative sign, and sets negative gross amount", () => {
    const form = intakeForm();
    form.pressDigit(3);
    form.pressDigit(5);
    form.pressDigit(0);
    form.pressDigit(0);
    assert.strictEqual(form.formattedAmount, "$35.00");
    assert.strictEqual(form.grossAmount, 35.0);
    assert.strictEqual(form.netAmountCents, 3500);

    form.toggleNegative();
    assert.strictEqual(form.isNegative, true);
    assert.strictEqual(form.grossAmount, -35.0);
    assert.strictEqual(form.netAmountCents, -3500);
    assert.strictEqual(form.submitButtonLabel, "Save Credit");

    form.toggleNegative();
    assert.strictEqual(form.isNegative, false);
    assert.strictEqual(form.grossAmount, 35.0);
    assert.strictEqual(form.netAmountCents, 3500);
    assert.strictEqual(form.submitButtonLabel, "Save Transaction");

    // Guard against mode changes while form is loading
    form.loading = true;
    form.toggleNegative();
    assert.strictEqual(form.isNegative, false);
    form.loading = false;
  });

  it("scales amountFontSizeClass responsively based on rendered character length", () => {
    const form = intakeForm();

    // USD $0.00 (9 chars) -> text-3xl sm:text-4xl
    assert.strictEqual(form.amountFontSizeClass, "text-3xl sm:text-4xl");

    // USD $9.99 (9 chars) -> text-3xl sm:text-4xl
    form.amountCents = 999;
    assert.strictEqual(form.formattedAmount, "$9.99");
    assert.strictEqual(form.amountFontSizeClass, "text-3xl sm:text-4xl");

    // USD $99.99 (10 chars) -> text-2xl sm:text-3xl
    form.amountCents = 9999;
    assert.strictEqual(form.formattedAmount, "$99.99");
    assert.strictEqual(form.amountFontSizeClass, "text-2xl sm:text-3xl");

    // USD $999.99 (11 chars) -> text-2xl sm:text-3xl
    form.amountCents = 99999;
    assert.strictEqual(form.formattedAmount, "$999.99");
    assert.strictEqual(form.amountFontSizeClass, "text-2xl sm:text-3xl");

    // -USD $999.99 (12 chars) -> text-2xl sm:text-3xl
    form.isNegative = true;
    assert.strictEqual(form.amountFontSizeClass, "text-2xl sm:text-3xl");

    // $9999.99 (8 chars) -> text-3xl sm:text-4xl
    form.isNegative = false;
    form.amountCents = 999999;
    assert.strictEqual(form.formattedAmount, "$9999.99");
    assert.strictEqual(form.amountFontSizeClass, "text-2xl sm:text-3xl");

    // -USD $9999.99 (13 chars) -> text-2xl sm:text-3xl
    form.isNegative = true;
    assert.strictEqual(form.amountFontSizeClass, "text-2xl sm:text-3xl");

    // USD $10000.00 (13 chars) -> text-2xl sm:text-3xl
    form.isNegative = false;
    form.amountCents = 1000000;
    assert.strictEqual(form.formattedAmount, "$10000.00");
    assert.strictEqual(form.amountFontSizeClass, "text-2xl sm:text-3xl");

    // -USD $10000.00 (14 chars) -> text-2xl sm:text-3xl
    form.isNegative = true;
    assert.strictEqual(form.amountFontSizeClass, "text-2xl sm:text-3xl");

    // USD $100000.00 (14 chars) -> text-2xl sm:text-3xl
    form.isNegative = false;
    form.amountCents = 10000000;
    assert.strictEqual(form.formattedAmount, "$100000.00");
    assert.strictEqual(form.amountFontSizeClass, "text-2xl sm:text-3xl");

    // -USD $100000.00 (15 chars) -> text-2xl sm:text-3xl
    form.isNegative = true;
    assert.strictEqual(form.amountFontSizeClass, "text-2xl sm:text-3xl");

    // Clear restores the zero-amount tier for the retained currency.
    form.pressClear();
    form.isNegative = false;
    assert.strictEqual(form.amountFontSizeClass, "text-3xl sm:text-4xl");
  });

  it("submits credit transaction with negative gross_amount and zero reimbursement", async () => {
    const form = intakeForm();
    form.pressDigit(2);
    form.pressDigit(5);
    form.pressDigit(0);
    form.pressDigit(0);
    form.card = "Amex Gold";
    form.merchant = "Uniqlo";
    form.toggleNegative();

    const originalFetch = globalThis.fetch;
    let submittedPayload: unknown;
    globalThis.fetch = (async (_url: unknown, options: { body?: string }) => {
      if (options?.body) {
        submittedPayload = JSON.parse(options.body);
      }
      return new Response(JSON.stringify({ ok: true, id: "tx-credit-1" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      const result = await submitAndSync(form);
      assert.strictEqual(result, true);
      assert.strictEqual(form.statusMessage, "Saved credit of $25.00 at Uniqlo");
      assert.strictEqual(form.isNegative, false);
      assert.strictEqual(form.amountCents, 0);

      const payload = submittedPayload as Record<string, unknown>;
      assert.strictEqual(payload.gross_amount, -25.0);
      assert.strictEqual(payload.reimbursement, 0.0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("submits standalone non-salary inflow as positive Income -> Other", async () => {
    const form = intakeForm();
    form.selectBucket("Income");
    form.selectSubcategory("Other");
    form.pressDigit(4);
    form.pressDigit(0);
    form.pressDigit(0);
    form.toggleNegative();
    form.card = "Amex Gold";
    form.merchant = "Allowance";

    const originalFetch = globalThis.fetch;
    let submittedPayload: unknown;
    globalThis.fetch = (async (_url: unknown, options: { body?: string }) => {
      if (options?.body) {
        submittedPayload = JSON.parse(options.body);
      }
      return new Response(JSON.stringify({ ok: true, id: "tx-income-other" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      const result = await submitAndSync(form);

      assert.strictEqual(result, true);
      assert.strictEqual(form.isNegative, false);
      const payload = submittedPayload as Record<string, unknown>;
      assert.strictEqual(payload.parent_bucket, "Income");
      assert.strictEqual(payload.subcategory, "Other");
      assert.strictEqual(payload.gross_amount, 4);
      assert.strictEqual(payload.reimbursement, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("supports two-step reimbursement workflow where reimbursement offsets expense", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    const submittedPayloads: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (_url: unknown, options: { body?: string }) => {
      if (options?.body) {
        submittedPayloads.push(JSON.parse(options.body));
      }
      return new Response(JSON.stringify({ ok: true, id: `tx-${submittedPayloads.length}` }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      // Step 1: Log initial $120.00 dinner expense
      form.pressDigit(1);
      form.pressDigit(2);
      form.pressDigit(0);
      form.pressDigit(0);
      form.pressDigit(0);
      form.card = "Amex Gold";
      form.parentBucket = "Guilt-Free";
      form.subcategory = "Dining";
      form.merchant = "Osteria Posto";

      const step1Result = await submitAndSync(form);
      assert.strictEqual(step1Result, true);
      assert.strictEqual(form.isNegative, false);

      // Step 2: Friend sends $60.00 reimbursement 10 minutes later -> log -$60.00 credit to Dining
      form.pressDigit(6);
      form.pressDigit(0);
      form.pressDigit(0);
      form.pressDigit(0);
      form.toggleNegative();
      form.card = "Amex Gold";
      form.parentBucket = "Guilt-Free";
      form.subcategory = "Dining";
      form.merchant = "Venmo Reimbursement";

      const step2Result = await submitAndSync(form);
      assert.strictEqual(step2Result, true);
      assert.strictEqual(form.isNegative, false);

      assert.strictEqual(submittedPayloads.length, 2);
      assert.strictEqual(submittedPayloads[0].gross_amount, 120.0);
      assert.strictEqual(submittedPayloads[0].parent_bucket, "Guilt-Free");
      assert.strictEqual(submittedPayloads[0].subcategory, "Dining");
      assert.strictEqual(submittedPayloads[0].reimbursement, 0.0);
      assert.strictEqual(submittedPayloads[1].gross_amount, -60.0);
      assert.strictEqual(submittedPayloads[1].parent_bucket, "Guilt-Free");
      assert.strictEqual(submittedPayloads[1].subcategory, "Dining");
      assert.strictEqual(submittedPayloads[1].reimbursement, 0.0);

      // Verify net spend impact
      const netSpendTotal =
        (submittedPayloads[0].gross_amount as number) +
        (submittedPayloads[1].gross_amount as number);
      assert.strictEqual(netSpendTotal, 60.0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("intakeForm Merchant Autocomplete Dropdown (#114)", () => {
  function createFakeKeydownEvent(
    key: string,
    isComposing = false,
  ): { event: KeyboardEvent; prevented: boolean } {
    let prevented = false;
    const event = {
      key,
      isComposing,
      preventDefault: () => {
        prevented = true;
      },
    } as unknown as KeyboardEvent;
    return {
      event,
      get prevented() {
        return prevented;
      },
    };
  }

  it("returns top frequent merchants when input is empty or whitespace", () => {
    const form = intakeForm();
    form.frequentMerchants = ["Trader Joe's", "Tatte Bakery", "Whole Foods"];

    form.merchant = "";
    assert.deepStrictEqual(form.merchantSuggestions, [
      "Trader Joe's",
      "Tatte Bakery",
      "Whole Foods",
    ]);

    form.merchant = "   ";
    assert.deepStrictEqual(form.merchantSuggestions, [
      "Trader Joe's",
      "Tatte Bakery",
      "Whole Foods",
    ]);

    form.frequentMerchants = [];
    assert.deepStrictEqual(form.merchantSuggestions, []);
  });

  it("filters suggestions case-insensitively by substring and deduplicates matches", () => {
    const form = intakeForm();
    form.allMerchants = [
      "Trader Joe's",
      "trader joe's",
      "TRADER JOE'S",
      "Tatte Bakery",
      "Estate Cafe",
    ];

    form.customMerchantInput = "tat";
    assert.deepStrictEqual(form.merchantSuggestions, ["Tatte Bakery", "Estate Cafe"]);
  });

  it("ranks prefix matches ahead of substring matches", () => {
    const form = intakeForm();
    form.allMerchants = ["Estate Cafe", "Tatte Bakery"];

    form.customMerchantInput = "tat";
    assert.deepStrictEqual(form.merchantSuggestions, ["Tatte Bakery", "Estate Cafe"]);
  });

  it("ranks matches by recency when prefix match status is equal", () => {
    const form = intakeForm();
    form.allMerchants = ["Tatte Bakery", "Tate's Bake Shop", "Tate Coffee"];
    form.recentTransactions = [
      {
        id: "tx-1",
        date: "2026-10-28",
        card: "Amex Gold",
        parent_bucket: "Guilt-Free",
        subcategory: "Dining",
        merchant: "Tate's Bake Shop",
        gross_amount: 12.5,
        reimbursement: 0,
        net_spend: 12.5,
        created_at: "2026-10-28T10:00:00Z",
      },
      {
        id: "tx-2",
        date: "2026-10-27",
        card: "CSR",
        parent_bucket: "Guilt-Free",
        subcategory: "Dining",
        merchant: "Tatte Bakery",
        gross_amount: 8.0,
        reimbursement: 0,
        net_spend: 8.0,
        created_at: "2026-10-27T10:00:00Z",
      },
    ];

    form.customMerchantInput = "tat";
    // Tate's Bake Shop is more recent (tx-1, index 0) than Tatte Bakery (tx-2, index 1)
    // Tate Coffee is not in recents, so it ranks after
    assert.deepStrictEqual(form.merchantSuggestions, [
      "Tate's Bake Shop",
      "Tatte Bakery",
      "Tate Coffee",
    ]);
  });

  it("ranks matches by frequency when recency does not break ties", () => {
    const form = intakeForm();
    form.allMerchants = ["Tate's Cookies", "Tatte Bakery", "Tate Coffee"];
    form.recentTransactions = [];
    form.frequentMerchants = ["Tate Coffee", "Tatte Bakery", "Starbucks"];

    form.customMerchantInput = "tat";
    // Tate Coffee (freq index 0), Tatte Bakery (freq index 1), Tate's Cookies (not in freq)
    assert.deepStrictEqual(form.merchantSuggestions, [
      "Tate Coffee",
      "Tatte Bakery",
      "Tate's Cookies",
    ]);
  });

  it("falls back to alphabetical order and caps results at 5 items", () => {
    const form = intakeForm();
    form.allMerchants = ["Delta", "Echo", "Alpha", "Bravo", "Charlie", "Foxtrot", "Golf"];
    form.recentTransactions = [];
    form.frequentMerchants = [];

    // All contain letter 'o' (substring match)
    // Echo, Bravo, Foxtrot, Golf
    form.customMerchantInput = "o";
    const suggestions = form.merchantSuggestions;
    assert.deepStrictEqual(suggestions, ["Bravo", "Echo", "Foxtrot", "Golf"]);

    // Test cap of 5:
    form.allMerchants = ["M1", "M2", "M3", "M4", "M5", "M6", "M7"];
    form.customMerchantInput = "m";
    assert.strictEqual(form.merchantSuggestions.length, 5);
    assert.deepStrictEqual(form.merchantSuggestions, ["M1", "M2", "M3", "M4", "M5"]);
  });

  it("handles non-string or whitespace items in allMerchants safely", () => {
    const form = intakeForm();
    form.allMerchants = [
      null as unknown as string,
      undefined as unknown as string,
      "   ",
      "Tatte Bakery",
    ];

    form.customMerchantInput = "tat";
    assert.deepStrictEqual(form.merchantSuggestions, ["Tatte Bakery"]);
  });

  it("chooses a suggestion, updates input/merchant, applies defaults, and closes dropdown", () => {
    const form = intakeForm();
    form.allMerchants = ["Trader Joe's", "Tatte Bakery"];
    form.recentTransactions = [
      {
        id: "tx-tj",
        date: "2026-10-28",
        card: "Amex Gold",
        parent_bucket: "Fixed Costs",
        subcategory: "Groceries",
        merchant: "Trader Joe's",
        gross_amount: 45.0,
        reimbursement: 0,
        net_spend: 45.0,
        created_at: "2026-10-28T12:00:00Z",
      },
    ];

    form.toggleCustomMerchant();
    form.updateCustomMerchant("tra");
    assert.strictEqual(form.merchantSuggestionsOpen, true);
    assert.deepStrictEqual(form.merchantSuggestions, ["Trader Joe's"]);

    form.chooseMerchantSuggestion("Trader Joe's");
    assert.strictEqual(form.customMerchantInput, "Trader Joe's");
    assert.strictEqual(form.merchant, "Trader Joe's");
    assert.strictEqual(form.merchantSuggestionsOpen, false);
    assert.strictEqual(form.highlightedMerchantIndex, -1);
    assert.strictEqual(form.parentBucket, "Fixed Costs");
    assert.strictEqual(form.subcategory, "Groceries");
  });

  it("keeps manual category and card choices when a suggestion is picked", () => {
    const form = intakeForm();
    form.allMerchants = ["Trader Joe's"];
    form.recentTransactions = [
      {
        id: "tx-tj",
        date: "2026-10-28",
        card: "Amex Gold",
        parent_bucket: "Fixed Costs",
        subcategory: "Groceries",
        merchant: "Trader Joe's",
        currency: "USD",
        notes: null,
        created_at: "2026-10-28T12:00:00Z",
      },
    ];

    form.selectBucket("Guilt-Free");
    form.selectSubcategory("Dining");
    form.selectCard("Visa");

    form.toggleCustomMerchant();
    form.updateCustomMerchant("tra");
    form.chooseMerchantSuggestion("Trader Joe's");

    assert.strictEqual(form.parentBucket, "Guilt-Free");
    assert.strictEqual(form.subcategory, "Dining");
    assert.strictEqual(form.card, "Visa");
  });

  it("ignores empty or whitespace suggestions in chooseMerchantSuggestion", () => {
    const form = intakeForm();
    form.customMerchantInput = "Existing";
    form.merchant = "Existing";

    form.chooseMerchantSuggestion("");
    assert.strictEqual(form.customMerchantInput, "Existing");

    form.chooseMerchantSuggestion("   ");
    assert.strictEqual(form.customMerchantInput, "Existing");
  });

  it("opens suggestions on focus when text is present or frequent merchants exist", () => {
    const form = intakeForm();
    form.allMerchants = ["Tatte Bakery"];
    form.merchant = "tat";
    form.merchantSuggestionsOpen = false;

    form.onMerchantFocus();
    assert.strictEqual(form.merchantSuggestionsOpen, true);

    // Empty input with frequent merchants: opens on focus
    form.merchant = "";
    form.frequentMerchants = ["Star Market", "Trader Joe's"];
    form.merchantSuggestionsOpen = false;
    form.onMerchantFocus();
    assert.strictEqual(form.merchantSuggestionsOpen, true);

    // Empty input with no frequent merchants: does not open on focus
    form.frequentMerchants = [];
    form.merchantSuggestionsOpen = false;
    form.onMerchantFocus();
    assert.strictEqual(form.merchantSuggestionsOpen, false);

    // No matches for typed text: does not open on focus
    form.merchant = "xyz";
    form.merchantSuggestionsOpen = false;
    form.onMerchantFocus();
    assert.strictEqual(form.merchantSuggestionsOpen, false);
  });

  it("closes suggestions when custom merchant input is cleared", () => {
    const form = intakeForm();
    form.allMerchants = ["Tatte Bakery"];
    form.updateCustomMerchant("tat");
    assert.strictEqual(form.merchantSuggestionsOpen, true);

    form.updateCustomMerchant("");
    assert.strictEqual(form.merchantSuggestionsOpen, false);
    assert.strictEqual(form.highlightedMerchantIndex, -1);
  });

  it("closes suggestions when toggling custom merchant or selecting a merchant chip", () => {
    const form = intakeForm();
    form.allMerchants = ["Tatte Bakery"];
    form.isCustomMerchant = true;
    form.updateCustomMerchant("tat");
    assert.strictEqual(form.merchantSuggestionsOpen, true);

    form.toggleCustomMerchant();
    assert.strictEqual(form.merchantSuggestionsOpen, false);
    assert.strictEqual(form.highlightedMerchantIndex, -1);

    // Re-toggling into Other with saved text keeps suggestions closed until input focus
    form.toggleCustomMerchant();
    assert.strictEqual(form.isCustomMerchant, true);
    assert.strictEqual(form.merchantSuggestionsOpen, false);

    form.updateCustomMerchant("tat");
    assert.strictEqual(form.merchantSuggestionsOpen, true);

    form.selectMerchant("Whole Foods");
    assert.strictEqual(form.merchantSuggestionsOpen, false);
    assert.strictEqual(form.highlightedMerchantIndex, -1);
  });

  it("handles keyboard navigation: ArrowDown and ArrowUp when closed", () => {
    const form = intakeForm();
    form.allMerchants = ["Tatte Bakery", "Tate's", "Tate Coffee"];
    form.customMerchantInput = "tat";
    form.merchantSuggestionsOpen = false;

    // ArrowDown when closed opens suggestions and highlights index 0
    const downEvent = createFakeKeydownEvent("ArrowDown");
    form.handleCustomMerchantKeydown(downEvent.event);
    assert.strictEqual(downEvent.prevented, true);
    assert.strictEqual(form.merchantSuggestionsOpen, true);
    assert.strictEqual(form.highlightedMerchantIndex, 0);

    // Close and test ArrowUp when closed
    form.closeMerchantSuggestions();
    const upEvent = createFakeKeydownEvent("ArrowUp");
    form.handleCustomMerchantKeydown(upEvent.event);
    assert.strictEqual(upEvent.prevented, true);
    assert.strictEqual(form.merchantSuggestionsOpen, true);
    assert.strictEqual(form.highlightedMerchantIndex, 2);
  });

  it("handles keyboard navigation: cycling with ArrowDown and ArrowUp when open", () => {
    const form = intakeForm();
    form.allMerchants = ["Opt1", "Opt2", "Opt3"];
    form.customMerchantInput = "opt";
    form.merchantSuggestionsOpen = true;
    form.highlightedMerchantIndex = 0;

    // ArrowDown advances index
    const down1 = createFakeKeydownEvent("ArrowDown");
    form.handleCustomMerchantKeydown(down1.event);
    assert.strictEqual(down1.prevented, true);
    assert.strictEqual(form.highlightedMerchantIndex, 1);

    const down2 = createFakeKeydownEvent("ArrowDown");
    form.handleCustomMerchantKeydown(down2.event);
    assert.strictEqual(form.highlightedMerchantIndex, 2);

    // Wraps around to 0
    const down3 = createFakeKeydownEvent("ArrowDown");
    form.handleCustomMerchantKeydown(down3.event);
    assert.strictEqual(form.highlightedMerchantIndex, 0);

    // ArrowUp wraps around to 2
    const up1 = createFakeKeydownEvent("ArrowUp");
    form.handleCustomMerchantKeydown(up1.event);
    assert.strictEqual(up1.prevented, true);
    assert.strictEqual(form.highlightedMerchantIndex, 2);

    const up2 = createFakeKeydownEvent("ArrowUp");
    form.handleCustomMerchantKeydown(up2.event);
    assert.strictEqual(form.highlightedMerchantIndex, 1);
  });

  it("handles keyboard navigation: Enter selects highlighted item and prevents default", () => {
    const form = intakeForm();
    form.allMerchants = ["Tatte Bakery", "Whole Foods"];
    form.frequentMerchants = ["Tatte Bakery", "Whole Foods"];
    form.customMerchantInput = "t";
    form.merchantSuggestionsOpen = true;
    form.highlightedMerchantIndex = 0;

    const enterEvent = createFakeKeydownEvent("Enter");
    form.handleCustomMerchantKeydown(enterEvent.event);
    assert.strictEqual(enterEvent.prevented, true);
    assert.strictEqual(form.customMerchantInput, "Tatte Bakery");
    assert.strictEqual(form.merchantSuggestionsOpen, false);
    assert.strictEqual(form.highlightedMerchantIndex, -1);
  });

  it("handles keyboard navigation: Enter without highlight does not select or prevent default", () => {
    const form = intakeForm();
    form.allMerchants = ["Tatte Bakery"];
    form.customMerchantInput = "tat";
    form.merchantSuggestionsOpen = true;
    form.highlightedMerchantIndex = -1;

    const enterEvent = createFakeKeydownEvent("Enter");
    form.handleCustomMerchantKeydown(enterEvent.event);
    assert.strictEqual(enterEvent.prevented, false);
    assert.strictEqual(form.customMerchantInput, "tat");
    assert.strictEqual(form.merchantSuggestionsOpen, true);
  });

  it("handles keyboard navigation: Escape closes dropdown and prevents default", () => {
    const form = intakeForm();
    form.allMerchants = ["Tatte Bakery"];
    form.customMerchantInput = "tat";
    form.merchantSuggestionsOpen = true;
    form.highlightedMerchantIndex = 0;

    const escEvent = createFakeKeydownEvent("Escape");
    form.handleCustomMerchantKeydown(escEvent.event);
    assert.strictEqual(escEvent.prevented, true);
    assert.strictEqual(form.merchantSuggestionsOpen, false);
    assert.strictEqual(form.highlightedMerchantIndex, -1);
  });

  it("ignores unhandled keys and keys when no suggestions exist", () => {
    const form = intakeForm();
    form.allMerchants = [];
    form.customMerchantInput = "xyz";

    const downEvent = createFakeKeydownEvent("ArrowDown");
    form.handleCustomMerchantKeydown(downEvent.event);
    assert.strictEqual(downEvent.prevented, false);
    assert.strictEqual(form.merchantSuggestionsOpen, false);

    form.allMerchants = ["Tatte Bakery"];
    form.customMerchantInput = "tat";
    form.merchantSuggestionsOpen = true;
    const tabEvent = createFakeKeydownEvent("Tab");
    form.handleCustomMerchantKeydown(tabEvent.event);
    assert.strictEqual(tabEvent.prevented, false);
    assert.strictEqual(form.merchantSuggestionsOpen, false);
  });

  it("closes suggestions upon transaction submission", async () => {
    const form = intakeForm();
    form.amountCents = 1500;
    form.card = "Amex Gold";
    form.merchant = "Tatte Bakery";
    form.merchantSuggestionsOpen = true;
    form.highlightedMerchantIndex = 1;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response(JSON.stringify({ ok: true, id: "tx-autocomplete" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      const result = await submitAndSync(form);
      assert.strictEqual(result, true);
      assert.strictEqual(form.merchantSuggestionsOpen, false);
      assert.strictEqual(form.highlightedMerchantIndex, -1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("closes suggestions upon submission in custom merchant mode", async () => {
    const form = intakeForm();
    form.pressDigit(2);
    form.pressDigit(5);
    form.pressDigit(0);
    form.card = "Amex Gold";
    form.toggleCustomMerchant();
    form.updateCustomMerchant("Tatte Bakery");
    form.merchantSuggestionsOpen = true;
    form.highlightedMerchantIndex = 1;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response(JSON.stringify({ ok: true, id: "tx-custom-autocomplete" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      const result = await submitAndSync(form);
      assert.strictEqual(result, true);
      assert.strictEqual(form.merchantSuggestionsOpen, false);
      assert.strictEqual(form.highlightedMerchantIndex, -1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("ignores keyboard navigation during IME composition", () => {
    const form = intakeForm();
    form.allMerchants = ["Tokyo Central", "Tokyo Mart"];
    form.customMerchantInput = "tok";
    form.merchantSuggestionsOpen = true;
    form.highlightedMerchantIndex = 0;

    const downEvent = createFakeKeydownEvent("ArrowDown", true);
    form.handleCustomMerchantKeydown(downEvent.event);
    assert.strictEqual(downEvent.prevented, false);
    assert.strictEqual(form.highlightedMerchantIndex, 0);

    const enterEvent = createFakeKeydownEvent("Enter", true);
    form.handleCustomMerchantKeydown(enterEvent.event);
    assert.strictEqual(enterEvent.prevented, false);
    assert.strictEqual(form.customMerchantInput, "tok");
  });

  it("closes suggestions on Escape even when suggestions list has no current matches", () => {
    const form = intakeForm();
    form.allMerchants = [];
    form.customMerchantInput = "xyz";
    form.merchantSuggestionsOpen = true;

    const escEvent = createFakeKeydownEvent("Escape");
    form.handleCustomMerchantKeydown(escEvent.event);
    assert.strictEqual(escEvent.prevented, true);
    assert.strictEqual(form.merchantSuggestionsOpen, false);
    assert.strictEqual(form.highlightedMerchantIndex, -1);
    assert.strictEqual(form.highlightedMerchant, null);
  });

  it("includes merchants from recent transactions in suggestions even when absent from allMerchants", () => {
    const form = intakeForm();
    form.allMerchants = ["Star Market"];
    form.recentTransactions = [
      {
        id: "tx-1",
        date: "2026-10-28",
        merchant: "Roche Bros",
        card: "Amex Gold",
        amount_cents: 2500,
        parent_bucket: "Fixed Costs",
        subcategory: "Groceries",
        currency: "USD",
        notes: null,
        created_at: "2026-10-28T12:00:00Z",
      },
    ];
    form.customMerchantInput = "roc";
    assert.deepStrictEqual(form.merchantSuggestions, ["Roche Bros"]);
  });

  it("extracts distinct merchants from recent transactions into allMerchants", async () => {
    const form = intakeForm();
    form.token = "valid-token";
    form.allMerchants = ["Existing Merchant"];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response(
        JSON.stringify({
          transactions: [
            {
              id: "tx-2",
              date: "2026-10-28",
              merchant: "Brand New Merchant",
              card: "Amex Gold",
              amount_cents: 1200,
              parent_bucket: "Guilt-Free",
              subcategory: "Dining",
              currency: "USD",
              notes: null,
              created_at: "2026-10-28T14:00:00Z",
            },
          ],
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }) as unknown as typeof fetch;

    try {
      await form.loadRecentTransactions();
      assert.ok(form.allMerchants.includes("Brand New Merchant"));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves highlighted merchant by identity across suggestion reorders", () => {
    const form = intakeForm();
    form.allMerchants = ["Tate Coffee", "Tatte Bakery"];
    form.frequentMerchants = [];
    form.customMerchantInput = "tat";
    form.merchantSuggestionsOpen = true;

    // Highlight "Tate Coffee" at index 0
    form.highlightedMerchantIndex = 0;
    form.highlightedMerchant = "Tate Coffee";

    // Simulate recent transaction arriving that places "Tatte Bakery" ahead of "Tate Coffee"
    form.recentTransactions = [
      {
        id: "tx-tatte",
        date: "2026-10-28",
        merchant: "Tatte Bakery",
        card: "Amex Gold",
        amount_cents: 1500,
        parent_bucket: "Guilt-Free",
        subcategory: "Dining",
        currency: "USD",
        notes: null,
        created_at: "2026-10-28T10:00:00Z",
      },
    ];

    form.syncHighlightedMerchant();

    // "Tatte Bakery" is now index 0, "Tate Coffee" moved to index 1
    assert.deepStrictEqual(form.merchantSuggestions, ["Tatte Bakery", "Tate Coffee"]);
    assert.strictEqual(form.highlightedMerchantIndex, 1);
    assert.strictEqual(form.highlightedMerchant, "Tate Coffee");

    // Enter selects the intended "Tate Coffee"
    const enterEvent = createFakeKeydownEvent("Enter");
    form.handleCustomMerchantKeydown(enterEvent.event);
    assert.strictEqual(enterEvent.prevented, true);
    assert.strictEqual(form.customMerchantInput, "Tate Coffee");
  });

  it("resets highlighted merchant when it drops out of suggestions", () => {
    const form = intakeForm();
    form.allMerchants = ["Tate Coffee", "Tatte Bakery"];
    form.customMerchantInput = "tat";
    form.highlightedMerchantIndex = 0;
    form.highlightedMerchant = "Tate Coffee";

    // Remove "Tate Coffee" from merchants
    form.allMerchants = ["Tatte Bakery"];
    form.syncHighlightedMerchant();

    assert.strictEqual(form.highlightedMerchantIndex, -1);
    assert.strictEqual(form.highlightedMerchant, null);
  });
});

describe("Direct merchant autocomplete input (Issue #144)", () => {
  it("initializes with empty merchant input and displays top frequent merchants on focus (Scenario 1 & 2)", () => {
    const form = intakeForm();
    assert.strictEqual(form.merchant, "");
    assert.strictEqual(form.merchantSuggestionsOpen, false);

    form.frequentMerchants = ["Star Market", "Trader Joe's", "Whole Foods"];
    form.onMerchantFocus();
    assert.strictEqual(form.merchantSuggestionsOpen, true);
    assert.deepStrictEqual(form.merchantSuggestions, [
      "Star Market",
      "Trader Joe's",
      "Whole Foods",
    ]);

    // Tapping a frequent merchant populates the field and closes dropdown
    form.chooseMerchantSuggestion("Trader Joe's");
    assert.strictEqual(form.merchant, "Trader Joe's");
    assert.strictEqual(form.merchantSuggestionsOpen, false);
  });

  it("filters suggestions interactively and automatically infers category when suggestion is selected (Scenario 3)", () => {
    const form = intakeForm();
    form.allMerchants = ["Tatte Bakery", "Trader Joe's", "Star Market"];
    form.onMerchantFocus();

    form.updateMerchant("tat");
    assert.strictEqual(form.merchantSuggestionsOpen, true);
    assert.deepStrictEqual(form.merchantSuggestions, ["Tatte Bakery"]);

    // Selecting Tatte Bakery auto-infers parent bucket and subcategory
    form.chooseMerchantSuggestion("Tatte Bakery");
    assert.strictEqual(form.merchant, "Tatte Bakery");
    assert.strictEqual(form.merchantSuggestionsOpen, false);
    assert.strictEqual(form.parentBucket, "Guilt-Free");
    assert.strictEqual(form.subcategory, "Coffee & Snacks");
  });

  it("stores a novel merchant directly without requiring mode toggle or state switch (Scenario 4)", async () => {
    const form = intakeForm();
    form.init();
    form.token = "test-token";
    form.pressDigit(1);
    form.pressDigit(2);
    form.pressDigit(5);
    form.pressDigit(0); // $12.50
    form.selectCard("Visa");

    let submittedPayload: Record<string, unknown> | null = null;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") {
        submittedPayload = JSON.parse(init.body as string);
        return new Response(JSON.stringify({ ok: true, id: "tx-novel" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ merchants: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      // Type novel merchant directly
      form.updateMerchant("Corner Bodega");
      assert.strictEqual(form.merchant, "Corner Bodega");

      const success = await submitAndSync(form);
      assert.strictEqual(success, true);
      assert.ok(submittedPayload);
      assert.strictEqual(submittedPayload?.merchant, "Corner Bodega");
      assert.ok(form.allMerchants.includes("Corner Bodega"));
      assert.strictEqual(form.merchant, "");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("exposes autoInferCategory helper that updates merchant and applies defaults", () => {
    const form = intakeForm();
    form.autoInferCategory("Tatte Bakery");
    assert.strictEqual(form.merchant, "Tatte Bakery");
    assert.strictEqual(form.parentBucket, "Guilt-Free");
    assert.strictEqual(form.subcategory, "Coffee & Snacks");
  });

  it("preserves typed merchant when frequent merchants request resolves afterwards", async () => {
    const form = intakeForm();
    form.token = "test-token";

    const response = Promise.withResolvers<Response>();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => response.promise;

    try {
      const loading = form.loadFrequentMerchants();
      form.updateMerchant("Corner Bodega");
      assert.strictEqual(form.merchant, "Corner Bodega");

      response.resolve(
        new Response(JSON.stringify({ merchants: ["Star Market", "Trader Joe's"] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loading;

      assert.strictEqual(form.merchant, "Corner Bodega");
      assert.deepStrictEqual(form.frequentMerchants, ["Star Market", "Trader Joe's"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Merchant autocomplete coverage and matching gaps (Issue #162)", () => {
  it("suggests merchants with apostrophes when typed without apostrophes", () => {
    const form = intakeForm();
    form.allMerchants = ["Trader Joe's", "McDonald's", "Shaw's", "Marshall's"];

    form.updateMerchant("trader joes");
    assert.deepStrictEqual(form.merchantSuggestions, ["Trader Joe's"]);

    form.updateMerchant("mcdonalds");
    assert.deepStrictEqual(form.merchantSuggestions, ["McDonald's"]);

    form.updateMerchant("shaws");
    assert.deepStrictEqual(form.merchantSuggestions, ["Shaw's"]);

    form.updateMerchant("marshalls");
    assert.deepStrictEqual(form.merchantSuggestions, ["Marshall's"]);
  });

  it("suggests accented merchants when queried with unaccented ASCII characters", () => {
    const form = intakeForm();
    form.allMerchants = ["Supermarché PA", "Marché Trottier"];

    form.updateMerchant("supermarche");
    assert.deepStrictEqual(form.merchantSuggestions, ["Supermarché PA"]);

    form.updateMerchant("marche");
    assert.deepStrictEqual(form.merchantSuggestions, ["Marché Trottier", "Supermarché PA"]);
  });

  it("suggests canonical merchants for recognized descriptor alias tokens", () => {
    const form = intakeForm();
    form.allMerchants = ["Whole Foods Market", "Trader Joe's"];

    form.updateMerchant("WHOLEFDS");
    assert.deepStrictEqual(form.merchantSuggestions, ["Whole Foods Market"]);

    form.updateMerchant("TRDR JOE");
    assert.deepStrictEqual(form.merchantSuggestions, ["Trader Joe's"]);
  });

  it("loads and suggests historical merchants beyond the top 8 frequent merchants", async () => {
    const form = intakeForm();
    form.token = "valid-token";

    // Simulate 12 frequent merchants returned from API
    const apiMerchants = [
      "M1",
      "M2",
      "M3",
      "M4",
      "M5",
      "M6",
      "M7",
      "M8",
      "Costco Wholesale",
      "Target",
      "Walgreens",
      "Best Buy",
    ];

    const originalFetch = globalThis.fetch;
    let requestedUrl = "";
    globalThis.fetch = (async (url: unknown) => {
      requestedUrl = String(url);
      return new Response(JSON.stringify({ merchants: apiMerchants }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      await form.loadFrequentMerchants();
      assert.strictEqual(requestedUrl, "/api/merchants?limit=100");
      assert.strictEqual(form.frequentMerchants.length, 8);
      assert.ok(form.allMerchants.includes("Costco Wholesale"));

      form.updateMerchant("costco");
      assert.deepStrictEqual(form.merchantSuggestions, ["Costco Wholesale"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not inject canonical merchant from embedded token in unrelated input", () => {
    const form = intakeForm();
    form.allMerchants = ["Medium Rare Restaurant"];

    form.updateMerchant("Medium Rare");
    assert.deepStrictEqual(form.merchantSuggestions, ["Medium Rare Restaurant"]);
  });
});

describe("Native Travel Currencies & FX Rate Intake (Issue #215)", () => {
  it("enters TWD and VND as integer major units without cents shift and caps at 100,000,000", () => {
    const form = intakeForm();
    form.setCurrency("VND");
    assert.strictEqual(form.isZeroDecimal, true);
    assert.strictEqual(form.isFxCurrency, true);
    assert.strictEqual(form.maxCents, 100_000_000);
    assert.strictEqual(form.formattedAmount, "0");

    for (const d of [2, 5, 0, 0, 0, 0, 0]) {
      form.pressDigit(d);
    }
    assert.strictEqual(form.amountCents, 2_500_000);
    assert.strictEqual(form.grossAmount, 2_500_000);
    assert.strictEqual(form.formattedAmount, "2,500,000");

    form.amountCents = 100_000_000;
    form.pressDigit(1);
    assert.strictEqual(form.amountCents, 100_000_000);
    assert.strictEqual(form.statusMessage, "Maximum amount reached");
    assert.strictEqual(form.isError, true);

    form.setCurrency("TWD");
    assert.strictEqual(form.isZeroDecimal, true);
    assert.strictEqual(form.statusMessage, "");
    form.pressClear();
    form.pressDigit(3);
    form.pressDigit(5);
    form.pressDigit(0);
    assert.strictEqual(form.grossAmount, 350);
    assert.strictEqual(form.formattedAmount, "350");

    // Switching back to 2-decimal currency resets only if above 2-decimal keypad max
    form.amountCents = 50_000_000;
    form.setCurrency("HKD");
    assert.strictEqual(form.isZeroDecimal, false);
    assert.strictEqual(form.amountCents, 0);
    assert.strictEqual(form.maxCents, 10_000_000);
    form.pressDigit(8);
    form.pressDigit(8);
    form.pressDigit(5);
    form.pressDigit(0);
    assert.strictEqual(form.grossAmount, 88.5);
    assert.strictEqual(form.formattedAmount, "$88.50");
  });

  it("ignores unsupported currencies, applies fx_rate to CAD, and never applies fx_rate to USD", () => {
    const form = intakeForm();
    form.setCurrency("EUR" as TransactionCurrency);
    assert.strictEqual(form.currency, "USD");

    form.applyBackgroundFxRates({ USD: 1.25, CAD: 0.72, TWD: 0.031, HKD: -1, VND: 0 });
    assert.deepStrictEqual(form.fxRates, { CAD: 0.72, TWD: 0.031 });
    assert.strictEqual(form.isFxCurrency, false);
    assert.strictEqual(form.fxRate, null);
    assert.strictEqual(form.formattedUsdEquivalent, "");

    form.pressDigit(5);
    form.pressDigit(0);
    form.pressDigit(0);
    assert.strictEqual(form.usdEquivalent, 5);
    assert.strictEqual(form.formattedUsdEquivalent, "");

    form.setCurrency("CAD");
    assert.strictEqual(form.isFxCurrency, true);
    assert.strictEqual(form.fxRateInput, "0.72");
    assert.strictEqual(form.fxRate, 0.72);
    assert.strictEqual(form.usdEquivalent, 3.6);
    assert.strictEqual(form.formattedUsdEquivalent, "$3.60");
  });

  it("caches and protects manual CAD fx_rate edits and saves null when unrated offline", async () => {
    const mockStorage = new MockLocalStorage();
    mockStorage.setItem(FX_RATES_STORAGE_KEY, JSON.stringify({ CAD: 0.72 }));
    const originalLocalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      value: mockStorage,
      writable: true,
      configurable: true,
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("Offline");
    };

    try {
      const form = intakeForm();
      form.init();
      form.setCurrency("CAD");
      assert.strictEqual(form.isFxCurrency, true);
      assert.strictEqual(form.fxRateInput, "0.72");

      // Dirty manual edit survives background refresh while updating cache for future entries
      form.updateFxRate("0.75");
      assert.strictEqual(form.fxRateDirty, true);
      await form.refreshFxRates(async () => ({ CAD: 0.74 }));
      assert.strictEqual(form.fxRates.CAD, 0.74);
      assert.strictEqual(form.fxRateInput, "0.75");
      assert.strictEqual(form.fxRate, 0.75);

      form.card = "Visa";
      form.merchant = "Montreal Cafe";
      form.pressDigit(1);
      form.pressDigit(0);
      form.pressDigit(0);
      form.pressDigit(0);
      assert.strictEqual(await form.submitTransaction(), true);
      await form.syncTask;

      // Clearing the rate allows saving unrated CAD offline with fx_rate: null
      form.updateFxRate("");
      form.card = "Checking";
      form.merchant = "STM Metro";
      form.pressDigit(3);
      form.pressDigit(7);
      form.pressDigit(5);
      assert.strictEqual(await form.submitTransaction(), true);
      await form.syncTask;

      const items = await getOutbox();
      assert.strictEqual(items.length, 2);
      assert.strictEqual(items[0].currency, "CAD");
      assert.strictEqual(items[0].fx_rate, 0.75);
      assert.strictEqual(items[1].currency, "CAD");
      assert.strictEqual(items[1].fx_rate, null);
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        value: originalLocalStorage,
        writable: true,
        configurable: true,
      });
      globalThis.fetch = originalFetch;
    }
  });

  it("saves native cash in 0ms offline when cached fx_rate is null without fabricating USD", async () => {
    const form = intakeForm();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("Offline");
    };

    try {
      form.setCurrency("TWD");
      assert.strictEqual(form.fxRate, null);
      assert.strictEqual(form.usdEquivalent, null);
      assert.strictEqual(form.formattedUsdEquivalent, "");

      form.card = "Cash";
      form.merchant = "Night Market";
      form.pressDigit(3);
      form.pressDigit(5);
      form.pressDigit(0);

      const saved = await form.submitTransaction();
      assert.strictEqual(saved, true);
      assert.strictEqual(form.statusMessage, "Saved TWD 350 at Night Market");

      const items = await getOutbox();
      assert.strictEqual(items.length, 1);
      assert.strictEqual(items[0].currency, "TWD");
      assert.strictEqual(items[0].gross_amount, 350);
      assert.strictEqual(items[0].fx_rate, null);
    } finally {
      await form.syncTask;
      globalThis.fetch = originalFetch;
    }
  });

  it("protects a manually edited fx_rate from background refresh before submit without altering saved rows", async () => {
    const mockStorage = new MockLocalStorage();
    mockStorage.setItem(FX_RATES_STORAGE_KEY, JSON.stringify({ TWD: 0.031, VND: 0.000039 }));
    const originalLocalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      value: mockStorage,
      writable: true,
      configurable: true,
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("Offline");
    };

    try {
      const form = intakeForm();
      form.init();
      form.setCurrency("TWD");
      assert.strictEqual(form.fxRateInput, "0.031");
      assert.strictEqual(form.fxRate, 0.031);

      // User manually edits rate to realized ATM rate
      form.updateFxRate("0.0325");
      assert.strictEqual(form.fxRateDirty, true);
      assert.strictEqual(form.fxRate, 0.0325);

      // Background refresh arrives before submit
      await form.refreshFxRates(async () => ({ TWD: 0.0305, HKD: 0.128 }));
      assert.strictEqual(form.fxRates.TWD, 0.0305);
      assert.strictEqual(form.fxRates.HKD, 0.128);
      // Dirty field must NOT be overwritten
      assert.strictEqual(form.fxRateInput, "0.0325");
      assert.strictEqual(form.fxRate, 0.0325);

      form.card = "Cash";
      form.merchant = "Taipei 101 Food";
      form.pressDigit(4);
      form.pressDigit(0);
      form.pressDigit(0);
      assert.strictEqual(form.usdEquivalent, 13);
      assert.strictEqual(form.formattedUsdEquivalent, "$13.00");

      const firstSaved = await form.submitTransaction();
      assert.strictEqual(firstSaved, true);
      await form.syncTask;

      // Subsequent entry gets the background-refreshed rate from cache
      assert.strictEqual(form.fxRateDirty, false);
      assert.strictEqual(form.fxRateInput, "0.0305");

      // Second save at refreshed rate must not modify first already-saved row
      form.card = "Cash";
      form.merchant = "Tea Stand";
      form.pressDigit(1);
      form.pressDigit(0);
      form.pressDigit(0);
      await form.submitTransaction();
      await form.syncTask;

      const items = await getOutbox();
      assert.strictEqual(items.length, 2);
      assert.strictEqual(items[0].fx_rate, 0.0325);
      assert.strictEqual(items[1].fx_rate, 0.0305);
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        value: originalLocalStorage,
        writable: true,
        configurable: true,
      });
      globalThis.fetch = originalFetch;
    }
  });

  it("blocks submit on invalid non-empty fx_rate and formats outbox drawer currencies cleanly", async () => {
    const form = intakeForm();
    form.setCurrency("VND");
    form.card = "Cash";
    form.merchant = "Pho";
    form.pressDigit(5);
    form.pressDigit(0);
    form.pressDigit(0);
    form.pressDigit(0);
    form.pressDigit(0);
    form.updateFxRate("-0.5");

    const blocked = await form.submitTransaction();
    assert.strictEqual(blocked, false);
    assert.strictEqual(form.isError, true);
    assert.strictEqual(form.statusMessage, "Please enter a valid positive FX rate or leave blank");

    form.updateFxRate("1e308");
    assert.strictEqual(form.hasInvalidFxRateInput, true);
    assert.strictEqual(form.formattedUsdEquivalent, "");
    const overflowBlocked = await form.submitTransaction();
    assert.strictEqual(overflowBlocked, false);

    form.updateFxRate("");
    assert.strictEqual(form.hasInvalidFxRateInput, false);
    assert.strictEqual(form.statusMessage, "");
    assert.strictEqual(form.formatOutboxAmount(350, "TWD"), "NT$350");
    assert.strictEqual(form.formatOutboxAmount(50000, "VND"), "₫50,000");
    assert.strictEqual(form.formatOutboxAmount(88.5, "HKD"), "HK$88.50");
  });
});
