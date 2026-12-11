import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import {
  clearDeadLetterQueue,
  clearOutbox,
  clearRetryTimer,
  DLQ_FALLBACK_STORAGE_KEY,
  DLQ_STORE_NAME,
  discardLocalQueues,
  FALLBACK_STORAGE_KEY,
  getDeadLetterQueue,
  getOutbox,
  type OutboxItem,
  STORE_NAME,
  saveDeadLetterItem,
  saveOutboxItem,
  syncOutbox,
} from "../src/scripts/outbox.ts";

const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
afterEach(() => {
  if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
  else Reflect.deleteProperty(globalThis, "navigator");
});

function createPending(): OutboxItem {
  return {
    id: "stalled",
    date: "2026-10-20",
    card: "Visa",
    merchant: "Cafe",
    parent_bucket: "Guilt-Free",
    subcategory: "Dining",
    gross_amount: 12,
    reimbursement: 0,
    created_at: "2026-10-20T12:00:00Z",
  };
}

type DiscardDatabase = {
  transaction: () => {
    objectStore: (name: string) => { clear: () => Record<string, never> };
    oncomplete: (() => void) | null;
    onabort: (() => void) | null;
    onerror: (() => void) | null;
    error: Error | null;
  };
  close: () => void;
};

function installStorage(): () => void {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const items = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => {
        items.set(key, value);
      },
      removeItem: (key: string) => {
        items.delete(key);
      },
    },
  });
  return () => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  };
}

function installIndexedDb(factory: () => DiscardDatabase): () => void {
  const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const db = factory();
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    writable: true,
    value: {
      open: () => {
        const request: { result: typeof db; onsuccess?: () => void } = { result: db };
        setTimeout(() => request.onsuccess?.(), 0);
        return request;
      },
    },
  });
  return () => {
    if (original) Object.defineProperty(globalThis, "indexedDB", original);
    else Reflect.deleteProperty(globalThis, "indexedDB");
  };
}

it("commits both queue stores and then drops fallback keys", async () => {
  const cleared: string[] = [];
  const restoreStorage = installStorage();
  const restore = installIndexedDb(() => ({
    transaction: () => {
      const tx: ReturnType<DiscardDatabase["transaction"]> = {
        objectStore(name: string) {
          return {
            clear() {
              cleared.push(name);
              setTimeout(() => tx.oncomplete?.(), 0);
              return {};
            },
          };
        },
        oncomplete: null,
        onabort: null,
        onerror: null,
        error: null,
      };
      return tx;
    },
    close() {},
  }));
  localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify([createPending()]));
  try {
    await discardLocalQueues();
    assert.deepEqual(cleared, [STORE_NAME, DLQ_STORE_NAME]);
    assert.equal(localStorage.getItem(FALLBACK_STORAGE_KEY), null);
  } finally {
    restore();
    restoreStorage();
  }
});

it("leaves fallback keys when the discard transaction aborts", async () => {
  const restoreStorage = installStorage();
  const restore = installIndexedDb(() => ({
    transaction: () => {
      const tx: ReturnType<DiscardDatabase["transaction"]> = {
        objectStore() {
          return {
            clear() {
              setTimeout(() => tx.onabort?.(), 0);
              return {};
            },
          };
        },
        oncomplete: null,
        onabort: null,
        onerror: null,
        error: new Error("quota"),
      };
      return tx;
    },
    close() {},
  }));
  localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify([createPending()]));
  try {
    await assert.rejects(() => discardLocalQueues(), /quota/);
    assert.equal(localStorage.getItem(FALLBACK_STORAGE_KEY)?.includes("stalled"), true);
  } finally {
    restore();
    restoreStorage();
    await clearOutbox();
  }
});

it("keeps fallback rows when IndexedDB exists but will not open", async () => {
  const failingIndexedDB = {
    open: () => {
      const req: { onerror?: (ev: unknown) => void; error?: Error } = {
        error: new Error("IDB open blocked"),
      };
      setTimeout(() => req.onerror?.({}), 0);
      return req;
    },
  };
  const originalIDB = globalThis.indexedDB;
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    writable: true,
    value: failingIndexedDB,
  });
  try {
    const saved = await saveOutboxItem({ ...createPending(), id: "blocked-open" });
    assert.equal(saved, false);
    await assert.rejects(() => discardLocalQueues(), /IDB open blocked/);
    const remaining = await getOutbox();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]?.id, "blocked-open");
  } finally {
    await clearOutbox();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: originalIDB,
    });
  }
});

it("closes a database that opens after the request was already blocked", async () => {
  const restoreStorage = installStorage();
  const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  let closed = 0;
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    writable: true,
    value: {
      open: () => {
        const request: {
          result: { close: () => void };
          onblocked?: () => void;
          onsuccess?: () => void;
        } = {
          result: {
            close() {
              closed += 1;
            },
          },
        };
        setTimeout(() => {
          request.onblocked?.();
          request.onsuccess?.();
        }, 0);
        return request;
      },
    },
  });
  localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify([createPending()]));
  try {
    await assert.rejects(() => discardLocalQueues(), /IndexedDB open blocked/);
    assert.equal(closed, 1);
    assert.equal(localStorage.getItem(FALLBACK_STORAGE_KEY)?.includes("stalled"), true);
  } finally {
    if (original) Object.defineProperty(globalThis, "indexedDB", original);
    else Reflect.deleteProperty(globalThis, "indexedDB");
    restoreStorage();
    await clearOutbox();
  }
});

it("rejects a discard when opening IndexedDB reports no error", async () => {
  const restoreStorage = installStorage();
  const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    writable: true,
    value: {
      open: () => {
        const request: { onerror?: () => void; error?: Error } = {};
        setTimeout(() => request.onerror?.(), 0);
        return request;
      },
    },
  });
  localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify([createPending()]));
  try {
    await assert.rejects(() => discardLocalQueues(), /IndexedDB open failed/);
    assert.equal(localStorage.getItem(FALLBACK_STORAGE_KEY)?.includes("stalled"), true);
  } finally {
    if (original) Object.defineProperty(globalThis, "indexedDB", original);
    else Reflect.deleteProperty(globalThis, "indexedDB");
    restoreStorage();
    await clearOutbox();
  }
});

it("ignores an open error or block that arrives after the database opened", async () => {
  const cleared: string[] = [];
  const restoreStorage = installStorage();
  const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const db: DiscardDatabase = {
    transaction: () => {
      const tx: ReturnType<DiscardDatabase["transaction"]> = {
        objectStore(name: string) {
          return {
            clear() {
              cleared.push(name);
              setTimeout(() => tx.oncomplete?.(), 0);
              return {};
            },
          };
        },
        oncomplete: null,
        onabort: null,
        onerror: null,
        error: null,
      };
      return tx;
    },
    close() {},
  };
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    writable: true,
    value: {
      open: () => {
        const request: {
          result: DiscardDatabase;
          onsuccess?: () => void;
          onerror?: () => void;
          onblocked?: () => void;
        } = { result: db };
        setTimeout(() => {
          request.onsuccess?.();
          request.onerror?.();
          request.onblocked?.();
        }, 0);
        return request;
      },
    },
  });
  localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify([createPending()]));
  try {
    await discardLocalQueues();
    assert.deepEqual(cleared, [STORE_NAME, DLQ_STORE_NAME]);
    assert.equal(localStorage.getItem(FALLBACK_STORAGE_KEY), null);
  } finally {
    if (original) Object.defineProperty(globalThis, "indexedDB", original);
    else Reflect.deleteProperty(globalThis, "indexedDB");
    restoreStorage();
  }
});

it("leaves fallback keys when opening the discard transaction throws", async () => {
  const restoreStorage = installStorage();
  let closed = 0;
  const restore = installIndexedDb(() => ({
    transaction() {
      throw new Error("transaction failed");
    },
    close() {
      closed += 1;
    },
  }));
  localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify([createPending()]));
  try {
    await assert.rejects(() => discardLocalQueues(), /transaction failed/);
    assert.equal(closed, 1);
    assert.equal(localStorage.getItem(FALLBACK_STORAGE_KEY)?.includes("stalled"), true);
  } finally {
    restore();
    restoreStorage();
    await clearOutbox();
  }
});

it("rejects a discard when the transaction aborts without a reason", async () => {
  const restoreStorage = installStorage();
  const restore = installIndexedDb(() => ({
    transaction: () => {
      const tx: ReturnType<DiscardDatabase["transaction"]> = {
        objectStore() {
          return {
            clear() {
              setTimeout(() => tx.onabort?.(), 0);
              return {};
            },
          };
        },
        oncomplete: null,
        onabort: null,
        onerror: null,
        error: null,
      };
      return tx;
    },
    close() {},
  }));
  localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify([createPending()]));
  try {
    await assert.rejects(() => discardLocalQueues(), /Discard transaction aborted/);
    assert.equal(localStorage.getItem(FALLBACK_STORAGE_KEY)?.includes("stalled"), true);
  } finally {
    restore();
    restoreStorage();
    await clearOutbox();
  }
});

it("rejects a discard when the transaction errors without a reason", async () => {
  const restoreStorage = installStorage();
  const restore = installIndexedDb(() => ({
    transaction: () => {
      const tx: ReturnType<DiscardDatabase["transaction"]> = {
        objectStore() {
          return {
            clear() {
              setTimeout(() => tx.onerror?.(), 0);
              return {};
            },
          };
        },
        oncomplete: null,
        onabort: null,
        onerror: null,
        error: null,
      };
      return tx;
    },
    close() {},
  }));
  localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify([createPending()]));
  try {
    await assert.rejects(() => discardLocalQueues(), /Discard transaction aborted/);
    assert.equal(localStorage.getItem(FALLBACK_STORAGE_KEY)?.includes("stalled"), true);
  } finally {
    restore();
    restoreStorage();
    await clearOutbox();
  }
});

function installRemovalStorage(behavior: "retain" | "gone" | "unreadable" | "noop"): () => void {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const items = new Map<string, string>([
    [FALLBACK_STORAGE_KEY, JSON.stringify([createPending()])],
    [DLQ_FALLBACK_STORAGE_KEY, JSON.stringify([{ id: "failed" }])],
  ]);
  const removed: string[] = [];
  let readsFail = false;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem(key: string) {
        if (behavior === "unreadable" || readsFail) throw new Error("SecurityError");
        return items.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        items.set(key, value);
      },
      removeItem(key: string) {
        removed.push(key);
        if (behavior === "gone") items.delete(key);
        if (behavior === "noop") return;
        throw new Error("SecurityError");
      },
      failReads() {
        readsFail = true;
      },
      removed,
    },
  });
  return () => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  };
}

function hideIndexedDb(): () => void {
  const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Reflect.deleteProperty(globalThis, "indexedDB");
  return () => {
    if (original) Object.defineProperty(globalThis, "indexedDB", original);
    else Reflect.deleteProperty(globalThis, "indexedDB");
  };
}

it("rejects a discard when fallback rows survive a failed removal", async () => {
  const restoreStorage = installRemovalStorage("retain");
  const restoreDb = hideIndexedDb();
  try {
    await assert.rejects(() => discardLocalQueues(), /Unable to remove saved transactions/);
    const storage = localStorage as Storage & { removed: string[] };
    assert.deepEqual(storage.removed, [FALLBACK_STORAGE_KEY, DLQ_FALLBACK_STORAGE_KEY]);
    assert.equal(localStorage.getItem(FALLBACK_STORAGE_KEY)?.includes("stalled"), true);
  } finally {
    restoreDb();
    restoreStorage();
    await clearOutbox();
  }
});

it("rejects a discard when removal leaves the key in place", async () => {
  const restoreStorage = installRemovalStorage("noop");
  const restoreDb = hideIndexedDb();
  try {
    await saveOutboxItem(createPending());
    await assert.rejects(() => discardLocalQueues(), /Unable to remove saved transactions/);
    const storage = localStorage as Storage & { failReads: () => void; removed: string[] };
    assert.deepEqual(storage.removed, [FALLBACK_STORAGE_KEY, DLQ_FALLBACK_STORAGE_KEY]);
    storage.failReads();
    assert.equal((await getOutbox()).length, 1);
  } finally {
    restoreDb();
    restoreStorage();
    await clearOutbox();
  }
});

it("keeps the in-memory fallback when a failed removal still has the key", async () => {
  const restoreDb = hideIndexedDb();
  const restoreStorage = installRemovalStorage("retain");
  try {
    await saveOutboxItem(createPending());
    await assert.rejects(() => discardLocalQueues(), /Unable to remove saved transactions/);
    const storage = localStorage as Storage & { failReads: () => void };
    storage.failReads();
    const items = await getOutbox();
    assert.equal(items.length, 1);
    assert.equal(items[0]?.id, "stalled");
  } finally {
    restoreDb();
    restoreStorage();
    await clearOutbox();
  }
});

it("drops only the fallback mirror whose key is already gone", async () => {
  const restoreDb = hideIndexedDb();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const items = new Map<string, string>();
  let readsFail = false;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem(key: string) {
        if (readsFail) throw new Error("SecurityError");
        return items.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        items.set(key, value);
      },
      removeItem(key: string) {
        if (key === FALLBACK_STORAGE_KEY) items.delete(key);
        throw new Error("SecurityError");
      },
      failReads() {
        readsFail = true;
      },
    },
  });
  try {
    await saveOutboxItem(createPending());
    await saveDeadLetterItem({
      id: "failed",
      payload: createPending(),
      error_reason: "network",
      failed_at: "2026-10-20T12:00:00Z",
      retry_count: 1,
    });
    await assert.rejects(() => discardLocalQueues(), /Unable to remove saved transactions/);
    const storage = localStorage as Storage & { failReads: () => void };
    storage.failReads();
    assert.equal((await getOutbox()).length, 0);
    assert.equal((await getDeadLetterQueue()).length, 1);
  } finally {
    restoreDb();
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
    await clearOutbox();
    await clearDeadLetterQueue();
  }
});

it("drops fallback rows when removal throws after the key is already gone", async () => {
  const restoreStorage = installRemovalStorage("gone");
  const restoreDb = hideIndexedDb();
  try {
    await discardLocalQueues();
    assert.equal(localStorage.getItem(FALLBACK_STORAGE_KEY), null);
  } finally {
    restoreDb();
    restoreStorage();
    await clearOutbox();
  }
});

it("finishes a discard when fallback storage is unreadable", async () => {
  const restoreStorage = installRemovalStorage("unreadable");
  const restoreDb = hideIndexedDb();
  try {
    await discardLocalQueues();
  } finally {
    restoreDb();
    restoreStorage();
    await clearOutbox();
  }
});

it("rejects a discard when IndexedDB open is blocked", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const restoreStorage = installStorage();
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    writable: true,
    value: {
      open: () => {
        const request: { onblocked?: () => void } = {};
        setTimeout(() => request.onblocked?.(), 0);
        return request;
      },
    },
  });
  localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify([createPending()]));
  try {
    await assert.rejects(() => discardLocalQueues(), /IndexedDB open blocked/);
    assert.equal(localStorage.getItem(FALLBACK_STORAGE_KEY)?.includes("stalled"), true);
  } finally {
    if (original) Object.defineProperty(globalThis, "indexedDB", original);
    else Reflect.deleteProperty(globalThis, "indexedDB");
    restoreStorage();
    await clearOutbox();
  }
});

it("waits for the sync lock before discarding queues", async () => {
  await clearOutbox();
  await clearDeadLetterQueue();
  await saveOutboxItem(createPending());
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        async request(name: string, callback: () => Promise<void>): Promise<void> {
          assert.equal(name, "snaptally-outbox-sync");
          await held;
          await callback();
        },
      },
    },
  });
  const discarding = discardLocalQueues();
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.equal((await getOutbox()).length, 1);
  release();
  await discarding;
  assert.deepStrictEqual(await getOutbox(), []);
});

for (const status of [undefined, 201, 400]) {
  it(`releases the sync lock after a stalled ${status ?? "request"} and respects committed responses`, async (t) => {
    await clearOutbox();
    await clearDeadLetterQueue();
    const item = createPending();
    await saveOutboxItem(item);
    let held = false;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        locks: {
          async request<T>(_name: string, callback: () => Promise<T>): Promise<T> {
            held = true;
            try {
              return await callback();
            } finally {
              held = false;
            }
          },
        },
      },
    });
    t.mock.method(AbortSignal, "timeout", (milliseconds: number): AbortSignal => {
      assert.equal(milliseconds, 30000);
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Request timed out", "TimeoutError")), 5);
      return controller.signal;
    });
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: unknown, init: RequestInit): Promise<Response> => {
        const signal = init.signal;
        assert.ok(signal, "transaction fetch must carry an abort signal");
        if (status === undefined) {
          return new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller): void {
            signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
          },
        });
        return new Response(body, { status });
      },
    );

    try {
      const result = await syncOutbox({ force: true });

      assert.equal(held, false);
      if (status === 201) {
        assert.equal(result.syncedCount, 1);
        assert.equal(result.failedCount, 0);
        assert.equal(result.retryError, undefined);
        assert.deepEqual(await getOutbox(), []);
        assert.deepEqual(await getDeadLetterQueue(), []);
        return;
      }
      assert.equal(result.syncedCount, 0);
      assert.equal(result.failedCount, 1);
      assert.match(result.retryError ?? "", /timed out/);
      assert.deepEqual(await getDeadLetterQueue(), []);
      const pending = await getOutbox();
      assert.deepEqual(
        pending.map(({ next_retry_at, ...payload }) => payload),
        [{ ...item, retry_count: 1 }],
      );
      assert.ok(pending[0]?.next_retry_at && pending[0].next_retry_at > Date.now());

      t.mock.method(
        globalThis,
        "fetch",
        async (): Promise<Response> => new Response("{}", { status: 201 }),
      );
      const recovered = await syncOutbox({ force: true });

      assert.equal(recovered.syncedCount, 1);
      assert.equal(held, false);
      assert.deepEqual(await getOutbox(), []);
    } finally {
      clearRetryTimer();
      await clearOutbox();
      await clearDeadLetterQueue();
    }
  });
}

it("holds the shared browser lock around the complete outbox sync", async () => {
  const locks: string[] = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        async request<T>(name: string, callback: () => Promise<T>): Promise<T> {
          locks.push(name);
          return callback();
        },
      },
    },
  });

  const result = await syncOutbox();

  assert.deepEqual(locks, ["snaptally-outbox-sync"]);
  assert.equal(result.syncedCount, 0);
});
