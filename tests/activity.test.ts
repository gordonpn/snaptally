import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  ACTIVITY_CACHE_KEY,
  type ActivityTransaction,
  activityView,
} from "../src/scripts/activity.ts";
import { TOKEN_STORAGE_KEY } from "../src/scripts/intake-form.ts";

class MockLocalStorage {
  private store = new Map<string, string>();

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

const mockStorage = new MockLocalStorage();

Object.defineProperty(globalThis, "localStorage", {
  value: mockStorage,
  writable: true,
  configurable: true,
});

function createSampleTx(overrides: Partial<ActivityTransaction> = {}): ActivityTransaction {
  return {
    id: "tx-1",
    date: "2026-10-29",
    card: "Amex Gold",
    parent_bucket: "Guilt-Free",
    subcategory: "Dining",
    merchant: "Sweetgreen",
    gross_amount: 25.5,
    reimbursement: 0,
    net_spend: 25.5,
    currency: "USD",
    created_at: "2026-10-29T12:00:00Z",
    ...overrides,
  };
}

function deferredResponse() {
  return Promise.withResolvers<Response>();
}

describe("activityView", () => {
  beforeEach(() => {
    mockStorage.clear();
  });

  it("initializes with default state, loads stored token, and triggers loadInitial", async () => {
    mockStorage.setItem(TOKEN_STORAGE_KEY, "test-secret-token");
    let fetchedUrl = "";
    let authHeader = "";

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      fetchedUrl = String(url);
      authHeader = (init?.headers as Record<string, string>)?.Authorization ?? "";
      return new Response(
        JSON.stringify({
          transactions: [createSampleTx()],
          total_count: 1,
          has_more: false,
          next_offset: null,
          month_summary: {
            month: "2026-10",
            net_spend: 25.5,
            total_count: 1,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      const view = activityView();
      assert.strictEqual(view.token, "");
      assert.strictEqual(view.hasToken, false);

      view.init();
      // Wait for async fetchTransactions
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.strictEqual(view.token, "test-secret-token");
      assert.strictEqual(view.hasToken, true);
      assert.strictEqual(authHeader, "Bearer test-secret-token");
      assert.match(fetchedUrl, /\/api\/transactions\?limit=20&offset=0/);
      assert.match(fetchedUrl, /month=\d{4}-\d{2}/);
      assert.strictEqual(view.transactions.length, 1);
      assert.strictEqual(view.totalCount, 1);
      assert.strictEqual(view.hasMore, false);
      assert.strictEqual(view.monthSpendFormatted, "25.50");
      assert.strictEqual(view.monthCount, 1);
      assert.strictEqual(view.monthLabel, "October 2026");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("requests the local month when UTC is still the previous month", async () => {
    const originalFetch = globalThis.fetch;
    const instant = new Date("2026-02-28T17:30:00Z");
    let fetchedUrl = "";
    globalThis.fetch = (async (url: string | URL | Request) => {
      fetchedUrl = String(url);
      return Response.json({
        transactions: [],
        total_count: 0,
        has_more: false,
        next_offset: null,
        month_summary: null,
      });
    }) as typeof fetch;

    try {
      for (const zone of ["Asia/Taipei", "Asia/Hong_Kong", "Asia/Ho_Chi_Minh"]) {
        const view = activityView();
        view.token = "zone-token";
        view.calendarTimeZone = zone;
        let now = new Date("2026-02-28T15:30:00Z");
        view.now = () => now;
        fetchedUrl = "";
        await view.fetchTransactions(true);
        assert.match(fetchedUrl, /month=2026-02/);
        fetchedUrl = "";
        await view.refreshMonthOnResume();
        assert.equal(fetchedUrl, "");
        now = instant;
        await view.refreshMonthOnResume();
        assert.match(fetchedUrl, /month=2026-03/);
      }

      const utcView = activityView();
      utcView.token = "zone-token";
      utcView.calendarTimeZone = "UTC";
      utcView.now = () => instant;
      fetchedUrl = "";
      await utcView.fetchTransactions(true);
      assert.match(fetchedUrl, /month=2026-02/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps Activity visible after a failed rollover and retries on resume", async () => {
    const originalFetch = globalThis.fetch;
    const transaction = createSampleTx();
    const view = activityView();
    view.calendarTimeZone = "UTC";
    let now = new Date("2026-02-28T23:55:00Z");
    view.now = () => now;
    let calls = 0;
    const offline = new Error("Offline");
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 2) throw offline;
      return Response.json({
        transactions: [transaction],
        total_count: 2,
        has_more: true,
        next_offset: 1,
      });
    };

    try {
      await view.loadInitial();
      now = new Date("2026-03-01T00:05:00Z");
      await view.refreshMonthOnResume();
      assert.deepEqual(view.transactions, [transaction]);
      assert.equal(view.offset, 1);
      assert.equal(view.hasMore, true);
      assert.equal(view.error, offline.message);
      await view.refreshMonthOnResume();
      assert.equal(calls, 3);
      assert.equal(view.error, null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("restores the matching first page and summary after a network failure", async () => {
    const originalFetch = globalThis.fetch;
    const summary = { month: "2026-11", net_spend: 25.5, total_count: 7 };
    try {
      globalThis.fetch = async () =>
        Response.json({
          transactions: [createSampleTx()],
          total_count: 7,
          has_more: true,
          next_offset: 20,
          month_summary: summary,
        });
      const online = activityView();
      online.token = "cache-secret";
      await online.fetchTransactions(true);
      const stored = mockStorage.getItem(ACTIVITY_CACHE_KEY) ?? "";
      assert.ok(stored);
      assert.ok(!stored.includes("cache-secret"));
      globalThis.fetch = async () => {
        throw new TypeError("Offline");
      };
      const offline = activityView();
      offline.token = "cache-secret";
      await offline.fetchTransactions(true);
      assert.equal(offline.transactions[0].id, "tx-1");
      assert.deepEqual(offline.monthSummary, summary);
      assert.equal(offline.totalCount, 7);
      assert.equal(offline.hasMore, false);
      assert.equal(offline.showingCached, true);
      assert.equal(offline.error, null);
      await offline.refreshMonthOnResume();
      assert.equal(offline.showingCached, true);
      assert.equal(offline.error, null);
      globalThis.fetch = async () => Response.json({ transactions: [], total_count: 0 });
      await offline.fetchTransactions(true);
      assert.equal(offline.showingCached, false);
      assert.deepEqual(offline.transactions, []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not restore another token, filter, or month and rejects corrupt caches", async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => Response.json({ transactions: [createSampleTx()] });
      const view = activityView();
      view.token = "owner";
      await view.fetchTransactions(true);
      const saved = mockStorage.getItem(ACTIVITY_CACHE_KEY) ?? "";
      globalThis.fetch = async () => {
        throw new TypeError("Offline");
      };
      for (const mismatch of ["token", "bucket", "search", "month", "corrupt"]) {
        mockStorage.setItem(ACTIVITY_CACHE_KEY, saved);
        const offline = activityView();
        offline.token = mismatch === "token" ? "someone-else" : "owner";
        if (mismatch === "bucket") offline.selectedBucket = "Income";
        if (mismatch === "search") offline.searchQuery = "Other merchant";
        if (mismatch === "month") {
          const cache = JSON.parse(saved);
          cache.query = cache.query.replace(/month=[^&]+/, "month=2000-01");
          mockStorage.setItem(ACTIVITY_CACHE_KEY, JSON.stringify(cache));
        }
        if (mismatch === "corrupt") mockStorage.setItem(ACTIVITY_CACHE_KEY, "{");
        await offline.fetchTransactions(true);
        assert.equal(offline.transactions.length, 0, mismatch);
        assert.equal(offline.showingCached, false, mismatch);
        assert.equal(offline.error, "Offline", mismatch);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not mask HTTP errors with cached data and clears unauthorized caches", async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => Response.json({ transactions: [createSampleTx()] });
      const view = activityView();
      view.token = "owner";
      await view.fetchTransactions(true);
      const saved = mockStorage.getItem(ACTIVITY_CACHE_KEY);
      globalThis.fetch = async () => new Response("Server error", { status: 500 });
      await view.fetchTransactions(true);
      assert.equal(view.showingCached, false);
      assert.equal(view.transactions.length, 0);
      assert.equal(mockStorage.getItem(ACTIVITY_CACHE_KEY), saved);
      globalThis.fetch = async () => new Response("Unauthorized", { status: 401 });
      await view.fetchTransactions(true);
      assert.equal(mockStorage.getItem(ACTIVITY_CACHE_KEY), null);
      assert.equal(view.monthSummary, null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("groups transactions by date preserving descending order and setting dateLabel", () => {
    const view = activityView();
    view.transactions = [
      createSampleTx({ id: "tx-1", date: "2026-10-29", merchant: "Sweetgreen" }),
      createSampleTx({ id: "tx-2", date: "2026-10-29", merchant: "Blue Bottle" }),
      createSampleTx({ id: "tx-3", date: "2026-10-28", merchant: "Whole Foods" }),
      createSampleTx({ id: "tx-4", date: "2026-10-25", merchant: "Trader Joe's" }),
    ];

    const groups = view.groupedTransactions;
    assert.strictEqual(groups.length, 3);
    assert.strictEqual(groups[0].date, "2026-10-29");
    assert.strictEqual(groups[0].transactions.length, 2);
    assert.strictEqual(groups[1].date, "2026-10-28");
    assert.strictEqual(groups[1].transactions.length, 1);
    assert.strictEqual(groups[2].date, "2026-10-25");
    assert.strictEqual(groups[2].transactions.length, 1);
  });

  it("handles bucket filtering by updating selectedBucket and resetting offset", async () => {
    let capturedUrl = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      capturedUrl = String(url);
      return new Response(
        JSON.stringify({
          transactions: [createSampleTx({ parent_bucket: "Fixed Costs" })],
          total_count: 1,
          has_more: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      const view = activityView();
      view.setBucket("Fixed Costs");
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.strictEqual(view.selectedBucket, "Fixed Costs");
      assert.match(capturedUrl, /bucket=Fixed\+Costs/);

      // Calling setBucket with same bucket is a no-op
      capturedUrl = "";
      view.setBucket("Fixed Costs");
      assert.strictEqual(capturedUrl, "");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("handles search input debouncing and clearSearch", async () => {
    let capturedUrl = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      capturedUrl = String(url);
      return new Response(JSON.stringify({ transactions: [], total_count: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      const view = activityView();
      view.handleSearch("Wh");
      view.handleSearch("Whole");

      // Before debounce fires
      assert.strictEqual(view.searchQuery, "Whole");
      assert.strictEqual(capturedUrl, "");

      // Wait for debounce (250ms)
      await new Promise((resolve) => setTimeout(resolve, 270));
      assert.match(capturedUrl, /search=Whole/);

      // Clear search immediately triggers reload
      capturedUrl = "";
      view.clearSearch();
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.strictEqual(view.searchQuery, "");
      assert.doesNotMatch(capturedUrl, /search=/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("loads more paginated records when loadMore is called", async () => {
    let capturedUrl = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      capturedUrl = String(url);
      return new Response(
        JSON.stringify({
          transactions: [createSampleTx({ id: "tx-2" })],
          total_count: 5,
          has_more: true,
          next_offset: 2,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      const view = activityView();
      view.transactions = [createSampleTx({ id: "tx-1" })];
      view.offset = 1;
      view.hasMore = true;

      view.loadMore();
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.match(capturedUrl, /offset=1/);
      assert.strictEqual(view.transactions.length, 2);
      assert.strictEqual(view.transactions[0].id, "tx-1");
      assert.strictEqual(view.transactions[1].id, "tx-2");
      assert.strictEqual(view.offset, 2);
      assert.strictEqual(view.hasMore, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("guards loadMore when already loading or hasMore is false", () => {
    let fetchCalled = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response(JSON.stringify({ transactions: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const view = activityView();
      view.hasMore = false;
      view.loadMore();
      assert.strictEqual(fetchCalled, false);

      view.hasMore = true;
      view.loading = true;
      view.loadMore();
      assert.strictEqual(fetchCalled, false);

      view.loading = false;
      view.loadingMore = true;
      view.loadMore();
      assert.strictEqual(fetchCalled, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("handles 401 Unauthorized by displaying appropriate error message", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
    }) as unknown as typeof fetch;

    try {
      const view = activityView();
      await view.fetchTransactions(true);
      assert.match(view.error ?? "", /Unauthorized/);
      assert.strictEqual(view.transactions.length, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("handles network failure and server 500 error gracefully", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("Network connection dropped");
    }) as unknown as typeof fetch;

    try {
      const view = activityView();
      await view.fetchTransactions(true);
      assert.strictEqual(view.error, "Network connection dropped");
    } finally {
      globalThis.fetch = originalFetch;
    }

    globalThis.fetch = (async () => {
      return new Response("Internal Server Error", { status: 500 });
    }) as unknown as typeof fetch;

    try {
      const view = activityView();
      await view.fetchTransactions(true);
      assert.strictEqual(view.error, "Failed to load activity (500)");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("refresh triggers loadInitial", async () => {
    let capturedUrl = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      capturedUrl = String(url);
      return new Response(JSON.stringify({ transactions: [], total_count: 0 }), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const view = activityView();
      view.refresh();
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.match(capturedUrl, /limit=20&offset=0/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("handles localStorage access error gracefully", () => {
    const errorStorage = {
      getItem() {
        throw new Error("SecurityError: Access is denied");
      },
    };
    Object.defineProperty(globalThis, "localStorage", {
      value: errorStorage,
      writable: true,
      configurable: true,
    });
    try {
      const view = activityView();
      view.loadToken();
      assert.strictEqual(view.token, "");
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        value: mockStorage,
        writable: true,
        configurable: true,
      });
    }
  });

  it("falls back to transactions length when total_count or next_offset are omitted", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response(
        JSON.stringify({
          transactions: [createSampleTx()],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      const view = activityView();
      await view.fetchTransactions(true);
      assert.strictEqual(view.totalCount, 1);
      assert.strictEqual(view.offset, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("ignores responses from superseded out-of-order requests", async () => {
    let slowResolve: (res: Response) => void = () => {};
    let fastResolve: (res: Response) => void = () => {};

    const slowPromise = new Promise<Response>((resolve) => {
      slowResolve = resolve;
    });
    const fastPromise = new Promise<Response>((resolve) => {
      fastResolve = resolve;
    });

    let callCount = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      callCount++;
      if (callCount === 1) {
        return slowPromise;
      }
      return fastPromise;
    }) as unknown as typeof fetch;

    try {
      const view = activityView();

      // Trigger first request (slow)
      const req1 = view.fetchTransactions(true);

      // Trigger second request (fast)
      const req2 = view.fetchTransactions(true);

      // Resolve fast second request first
      fastResolve(
        new Response(
          JSON.stringify({
            transactions: [createSampleTx({ id: "tx-fast", merchant: "Fast Merchant" })],
            total_count: 1,
            has_more: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await req2;

      assert.strictEqual(view.transactions.length, 1);
      assert.strictEqual(view.transactions[0].id, "tx-fast");

      // Resolve slow first request later (should be ignored)
      slowResolve(
        new Response(
          JSON.stringify({
            transactions: [createSampleTx({ id: "tx-slow", merchant: "Slow Merchant" })],
            total_count: 10,
            has_more: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await req1;

      // Stale request must not overwrite state
      assert.strictEqual(view.transactions.length, 1);
      assert.strictEqual(view.transactions[0].id, "tx-fast");
      assert.strictEqual(view.totalCount, 1);
      assert.strictEqual(view.hasMore, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("deduplicates transactions when appending a page with overlapping IDs", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response(
        JSON.stringify({
          transactions: [
            createSampleTx({ id: "tx-1", merchant: "Duplicate Row" }),
            createSampleTx({ id: "tx-2", merchant: "New Row" }),
          ],
          total_count: 2,
          has_more: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      const view = activityView();
      view.transactions = [createSampleTx({ id: "tx-1", merchant: "Existing Row" })];
      view.hasMore = true;

      view.loadMore();
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.strictEqual(view.transactions.length, 2);
      assert.strictEqual(view.transactions[0].id, "tx-1");
      assert.strictEqual(view.transactions[1].id, "tx-2");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("formats transaction time using formatTime method", () => {
    const view = activityView();
    assert.match(view.formatTime("2026-10-29T14:30:00Z"), /\d{1,2}:\d{2}\s*(?:AM|PM)/i);
    assert.strictEqual(view.formatTime(undefined), "");
  });

  it("formats row and dialog amounts in the stored currency", () => {
    const view = activityView();
    assert.strictEqual(
      view.formatActivityAmount(createSampleTx({ net_spend: 12.5, currency: "USD" })),
      "$12.50",
    );
    assert.strictEqual(
      view.formatActivityAmount(createSampleTx({ net_spend: 12.5, currency: "CAD" })),
      "CAD $12.50",
    );
    assert.strictEqual(
      view.formatActivityAmount(createSampleTx({ net_spend: -12.5, currency: "CAD" })),
      "CAD -$12.50",
    );
    assert.strictEqual(
      view.formatActivityAmount(
        createSampleTx({ net_spend: 500, parent_bucket: "Income", currency: "USD" }),
      ),
      "+$500.00",
    );
    assert.strictEqual(
      view.formatActivityAmount(createSampleTx({ net_spend: 80, currency: "HKD" })),
      "HKD $80.00",
    );
    assert.strictEqual(
      view.formatActivityAmount(createSampleTx({ net_spend: 355, currency: "TWD" })),
      "TWD 355",
    );
    assert.strictEqual(
      view.formatActivityAmount(createSampleTx({ net_spend: -50000, currency: "VND" })),
      "VND -50000",
    );
    assert.strictEqual(
      view.formatActivityGross(createSampleTx({ gross_amount: 355, currency: "TWD" })),
      "TWD 355",
    );
    assert.strictEqual(view.amountColorClass(createSampleTx({ net_spend: -5 })), "text-secondary");
    assert.strictEqual(
      view.amountColorClass(createSampleTx({ net_spend: 100, parent_bucket: "Income" })),
      "text-success",
    );
    assert.strictEqual(view.amountColorClass(createSampleTx({ net_spend: 10 })), "text-neu-text");
  });

  it("opens, cancels, and guards delete confirmation state", async () => {
    const view = activityView();
    const tx = createSampleTx({ id: "tx-guard" });

    view.showingCached = true;
    view.openDeleteConfirm(tx);
    assert.strictEqual(view.pendingDeleteTx, null);

    view.showingCached = false;
    view.deleteError = "previous error";
    view.openDeleteConfirm(tx);
    assert.deepEqual(view.pendingDeleteTx, tx);
    assert.strictEqual(view.deleteError, null);

    view.cancelDelete();
    assert.strictEqual(view.pendingDeleteTx, null);

    view.deleteError = "dismiss me";
    view.dismissDeleteError();
    assert.strictEqual(view.deleteError, null);

    await view.confirmDelete();
    assert.strictEqual(view.deleting, false);
  });

  it("aborts a cancelled delete and ignores its late response during a new confirmation", async (t) => {
    const first = deferredResponse();
    const second = deferredResponse();
    const fetchMock = t.mock.method(globalThis, "fetch", () => first.promise);
    fetchMock.mock.mockImplementationOnce(() => second.promise, 1);
    const initial = createSampleTx();
    const next = createSampleTx({ id: "tx-2" });
    const view = activityView();
    view.transactions = [initial, next];
    view.totalCount = 2;
    view.openDeleteConfirm(initial);
    const cancelled = view.confirmDelete();

    view.cancelDelete();

    assert.equal(fetchMock.mock.calls[0].arguments[1]?.signal?.aborted, true);
    assert.equal(view.pendingDeleteTx, null);
    assert.equal(view.deleting, false);
    assert.match(view.deleteError ?? "", /cancel.*outcome.*refresh/i);
    assert.deepEqual(view.transactions, [initial, next]);
    assert.equal(view.totalCount, 2);

    view.openDeleteConfirm(next);
    const current = view.confirmDelete();
    first.resolve(Response.json({ ok: true, id: initial.id }));
    await cancelled;

    assert.deepEqual(view.pendingDeleteTx, next);
    assert.equal(view.deleting, true);
    assert.deepEqual(view.transactions, [initial, next]);
    second.resolve(new Response(null, { status: 404 }));
    await current;
  });

  it("unlocks Activity and aborts a stalled DELETE at the deadline", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const stalled = deferredResponse();
    const fetchMock = t.mock.method(globalThis, "fetch", () => stalled.promise);
    const tx = createSampleTx();
    const view = activityView();
    view.transactions = [tx];
    view.totalCount = 1;
    view.openDeleteConfirm(tx);
    const deleting = view.confirmDelete();

    t.mock.timers.tick(14_999);
    assert.equal(view.deleting, true);
    t.mock.timers.tick(1);

    assert.equal(fetchMock.mock.calls[0].arguments[1]?.signal?.aborted, true);
    assert.equal(view.pendingDeleteTx, null);
    assert.equal(view.deleting, false);
    assert.deepEqual(view.transactions, [tx]);
    assert.equal(view.totalCount, 1);
    assert.match(view.deleteError ?? "", /timed out.*outcome.*refresh/i);

    stalled.reject(new DOMException("Request aborted", "AbortError"));
    await deleting;
    assert.match(view.deleteError ?? "", /timed out.*outcome.*refresh/i);
    assert.equal(fetchMock.mock.callCount(), 1);
  });

  it("deletes transaction on 200, invalidates cache, and refreshes preserving active filters", async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string; auth?: string }> = [];
    const tx1 = createSampleTx({ id: "tx/special", merchant: "Blue Bottle" });
    const tx2 = createSampleTx({ id: "tx-2", merchant: "Sweetgreen" });

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      calls.push({ url: String(url), method, auth });
      if (method === "DELETE") {
        return Response.json({ ok: true, id: "tx/special" }, { status: 200 });
      }
      return Response.json({
        transactions: [tx2],
        total_count: 1,
        has_more: false,
        next_offset: null,
        month_summary: { month: "2026-10", net_spend: 25.5, total_count: 1 },
      });
    }) as unknown as typeof fetch;

    try {
      const view = activityView();
      view.token = "secret-token";
      view.searchQuery = "Bottle";
      view.selectedBucket = "Guilt-Free";
      view.transactions = [tx1, tx2];
      view.totalCount = 2;
      view.monthSummary = { month: "2026-10", net_spend: 51.0, total_count: 2 };
      mockStorage.setItem(ACTIVITY_CACHE_KEY, JSON.stringify({ stale: true }));

      view.openDeleteConfirm(tx1);
      await view.confirmDelete();

      assert.strictEqual(view.pendingDeleteTx, null);
      assert.strictEqual(view.deleting, false);
      assert.strictEqual(view.deleteError, null);
      assert.strictEqual(view.error, null);
      assert.strictEqual(calls.length, 2);
      assert.strictEqual(calls[0].method, "DELETE");
      assert.strictEqual(calls[0].url, "/api/transactions/tx%2Fspecial");
      assert.strictEqual(calls[0].auth, "Bearer secret-token");
      assert.strictEqual(calls[1].method, "GET");
      assert.match(calls[1].url, /search=Bottle/);
      assert.match(calls[1].url, /bucket=Guilt-Free/);
      assert.deepEqual(
        view.transactions.map((t) => t.id),
        ["tx-2"],
      );
      assert.strictEqual(view.totalCount, 1);
      assert.strictEqual(view.monthSummary?.net_spend, 25.5);
      const cached = JSON.parse(mockStorage.getItem(ACTIVITY_CACHE_KEY) ?? "null") as {
        transactions: ActivityTransaction[];
      };
      assert.deepEqual(
        cached.transactions.map((t) => t.id),
        ["tx-2"],
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps deleted transaction removed and surfaces refresh error if post-delete refresh fails", async () => {
    const originalFetch = globalThis.fetch;
    const tx1 = createSampleTx({ id: "tx-1", merchant: "First" });
    const tx2 = createSampleTx({ id: "tx-2", merchant: "Second" });

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        return Response.json({ ok: true, id: "tx-1" }, { status: 200 });
      }
      return new Response("Refresh failed", { status: 500 });
    }) as unknown as typeof fetch;

    try {
      const view = activityView();
      view.token = "secret-token";
      view.transactions = [tx1, tx2];
      view.totalCount = 2;
      mockStorage.setItem(ACTIVITY_CACHE_KEY, JSON.stringify({ stale: true }));

      view.openDeleteConfirm(tx1);
      await view.confirmDelete();

      assert.strictEqual(view.pendingDeleteTx, null);
      assert.deepEqual(
        view.transactions.map((t) => t.id),
        ["tx-2"],
      );
      assert.strictEqual(view.totalCount, 1);
      assert.strictEqual(view.error, "Failed to load activity (500)");
      assert.strictEqual(view.deleteError, null);
      assert.strictEqual(mockStorage.getItem(ACTIVITY_CACHE_KEY), null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("retains row and summary on delete errors and clears cache on 401/403", async () => {
    const originalFetch = globalThis.fetch;
    const tx = createSampleTx({ id: "tx-retain", merchant: "Retain Cafe" });
    const summary = { month: "2026-10", net_spend: 25.5, total_count: 1 };

    try {
      for (const status of [401, 403, 404, 429, 500]) {
        mockStorage.setItem(ACTIVITY_CACHE_KEY, JSON.stringify({ cached: true }));
        globalThis.fetch = (async () =>
          new Response(JSON.stringify({ error: "Error" }), { status })) as unknown as typeof fetch;

        const view = activityView();
        view.token = "secret-token";
        view.transactions = [tx];
        view.totalCount = 1;
        view.monthSummary = summary;

        view.openDeleteConfirm(tx);
        await view.confirmDelete();

        assert.strictEqual(view.pendingDeleteTx, null);
        assert.strictEqual(view.transactions.length, 1);
        assert.strictEqual(view.totalCount, 1);
        assert.deepEqual(view.monthSummary, summary);
        assert.strictEqual(view.error, null);
        assert.ok(view.deleteError);
        if (status === 401 || status === 403) {
          assert.match(view.deleteError ?? "", /Unauthorized/);
          assert.strictEqual(mockStorage.getItem(ACTIVITY_CACHE_KEY), null);
        } else {
          assert.ok(mockStorage.getItem(ACTIVITY_CACHE_KEY) !== null);
        }
      }

      globalThis.fetch = (async () => {
        throw new Error("Connection reset");
      }) as unknown as typeof fetch;

      const netView = activityView();
      netView.transactions = [tx];
      netView.totalCount = 1;
      netView.monthSummary = summary;
      netView.openDeleteConfirm(tx);
      await netView.confirmDelete();

      assert.strictEqual(netView.deleteError, "Connection reset");
      assert.strictEqual(netView.transactions.length, 1);
      assert.strictEqual(netView.totalCount, 1);
      assert.deepEqual(netView.monthSummary, summary);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("unlocks the download control when the CSV body stalls after headers", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const hung = Promise.withResolvers<Blob>();
    t.mock.method(globalThis, "fetch", (_url: unknown, init?: RequestInit) => {
      const response = new Response("id\r\n", { status: 200 });
      response.blob = () => hung.promise;
      init?.signal?.addEventListener("abort", () => {
        hung.reject(new DOMException("Request aborted", "AbortError"));
      });
      return Promise.resolve(response);
    });
    const view = activityView();
    view.token = "export-token";
    const downloading = view.downloadCsv();
    await Promise.resolve();
    await Promise.resolve();

    t.mock.timers.tick(15_000);
    assert.equal(view.downloading, true);
    t.mock.timers.tick(60_000);
    await downloading;
    assert.equal(view.downloading, false);
    assert.equal(view.downloadError, "CSV download timed out.");
  });

  it("unlocks the download control when the export request stalls", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const stalled = Promise.withResolvers<Response>();
    const fetchMock = t.mock.method(globalThis, "fetch", () => stalled.promise);
    const view = activityView();
    view.token = "export-token";
    view.error = "feed error";
    const downloading = view.downloadCsv();
    await Promise.resolve();

    t.mock.timers.tick(14_999);
    assert.equal(view.downloading, true);
    t.mock.timers.tick(1);

    assert.equal(fetchMock.mock.calls[0]?.arguments[1]?.signal?.aborted, true);
    stalled.reject(new DOMException("Request aborted", "AbortError"));
    await downloading;
    assert.equal(view.downloading, false);
    assert.equal(view.error, "feed error");
    assert.equal(view.downloadError, "CSV download timed out.");
    assert.equal(fetchMock.mock.callCount(), 1);
  });

  it("downloads the CSV snapshot and reports a missing token or a failed response", async () => {
    const originalFetch = globalThis.fetch;
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    const originalDocument = globalThis.document;
    const clicks: string[] = [];
    let fetched = 0;
    try {
      URL.createObjectURL = () => "blob:csv";
      URL.revokeObjectURL = () => undefined;
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: {
          createElement() {
            return {
              href: "",
              download: "",
              click() {
                clicks.push(this.download);
              },
              remove() {
                return undefined;
              },
            };
          },
          body: { appendChild() {} },
        },
      });

      const missing = activityView();
      missing.error = "feed error";
      await missing.downloadCsv();
      assert.equal(missing.downloadError, "Add an API token in Settings before downloading.");
      assert.equal(missing.error, "feed error");
      assert.equal(fetched, 0);

      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        fetched += 1;
        const header = (init?.headers as { Authorization?: string } | undefined)?.Authorization;
        assert.equal(header, "Bearer export-token");
        return new Response("id\r\n", { status: 200, headers: { "Content-Type": "text/csv" } });
      }) as typeof fetch;
      const saved = activityView();
      saved.token = "export-token";
      saved.error = "old error";
      saved.downloadError = "old download error";
      await saved.downloadCsv();
      assert.equal(saved.error, "old error");
      assert.equal(saved.downloadError, null);
      assert.equal(saved.downloading, false);
      assert.deepEqual(clicks, ["snaptally-transactions.csv"]);

      let failedCalls = 0;
      globalThis.fetch = (async () => {
        failedCalls += 1;
        return new Response("no", { status: 500 });
      }) as typeof fetch;
      const failed = activityView();
      failed.token = "export-token";
      failed.error = "old error";
      await failed.downloadCsv();
      assert.equal(failed.error, "old error");
      assert.equal(failed.downloadError, "CSV download failed (500).");
      assert.equal(failed.downloading, false);
      await failed.downloadCsv();
      assert.equal(failedCalls, 2);

      globalThis.fetch = (async () => {
        throw new Error("offline");
      }) as typeof fetch;
      const offline = activityView();
      offline.token = "export-token";
      offline.error = "feed error";
      await offline.downloadCsv();
      assert.equal(offline.error, "feed error");
      assert.equal(offline.downloadError, "CSV download failed.");

      globalThis.fetch = (async () => new Response("no", { status: 401 })) as typeof fetch;
      const unauthorized = activityView();
      unauthorized.token = "export-token";
      unauthorized.error = "feed error";
      await unauthorized.downloadCsv();
      assert.equal(unauthorized.error, "feed error");
      assert.match(unauthorized.downloadError ?? "", /Unauthorized/);

      const pending = Promise.withResolvers<Response>();
      let calls = 0;
      globalThis.fetch = (() => {
        calls += 1;
        return pending.promise;
      }) as typeof fetch;
      const busy = activityView();
      busy.token = "export-token";
      const first = busy.downloadCsv();
      await Promise.resolve();
      await busy.downloadCsv();
      assert.equal(calls, 1);
      pending.resolve(new Response("id\r\n", { status: 200 }));
      await first;
      assert.equal(busy.downloading, false);
    } finally {
      globalThis.fetch = originalFetch;
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: originalDocument,
      });
    }
  });
});
