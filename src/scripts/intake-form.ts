import {
  BUCKET_SUBCATEGORIES,
  convertToUsd,
  DEFAULT_FREQUENT_MERCHANTS,
  FX_CONVERTED_CURRENCIES,
  type FxCurrency,
  fxProductIsFinite,
  getCurrencyKeypadMaxUnits,
  isFxConvertedCurrency,
  isSupportedCurrency,
  isZeroDecimalCurrency,
  SUPPORTED_CURRENCIES,
} from "../config/intake.ts";
import { getTodayDate } from "../utils/date.ts";
import {
  DEFAULT_CANONICAL_RULES,
  type NormalizedTransaction,
  normalizeMerchant,
} from "../utils/merchant-normalizer.ts";
import {
  clearRetryTimer,
  type DeadLetterItem,
  DLQ_FALLBACK_STORAGE_KEY,
  deleteDeadLetterItem,
  discardLocalQueues,
  FALLBACK_STORAGE_KEY,
  getDeadLetterQueue,
  getOutbox,
  getOutboxCount,
  getRetryCount,
  type OutboxItem,
  requeueDeadLetterItem,
  type SyncResult,
  saveOutboxItem,
  setupSyncListeners,
  syncOutbox,
  type TransactionCurrency,
} from "./outbox.ts";
import { isPreviewMockEnabled, PREVIEW_DEMO_TOKEN, resetPreviewData } from "./preview-mock.ts";

export interface RecentTransaction {
  id: string;
  date: string;
  card: string;
  parent_bucket: string;
  subcategory: string;
  merchant: string;
  gross_amount: number;
  reimbursement: number;
  net_spend: number;
  currency?: string;
  fx_rate?: number | null;
  created_at: string;
}

export { BUCKET_SUBCATEGORIES, DEFAULT_FREQUENT_MERCHANTS, SUPPORTED_CURRENCIES };
export const CATEGORIES_BY_BUCKET = BUCKET_SUBCATEGORIES;
export const TOKEN_STORAGE_KEY = "snaptally_api_token";
export const CARDS_STORAGE_KEY = "snaptally_cards";
export const MERCHANTS_STORAGE_KEY = "snaptally_merchants";
// Same string as activity.ts. Kept here so intake does not import the Activity module.
const ACTIVITY_CACHE_KEY = "snaptally_activity_cache";
export const FX_RATES_STORAGE_KEY = "snaptally_fx_rates";
export const THEME_STYLE_STORAGE_KEY = "snaptally_theme_style";
export const COLOR_SCHEME_STORAGE_KEY = "snaptally_color_scheme";

export type ThemeStyle = "neumorphic" | "flat";
export type ColorScheme = "system" | "light" | "dark";

export function syncThemeColorMeta(themeStyle?: ThemeStyle, colorScheme?: ColorScheme): void {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return;
  const lightColor = themeStyle === "flat" ? "#f8fafc" : "#e0e5ec";
  const darkColor = themeStyle === "flat" ? "#0f172a" : "#1e232a";
  const metaLight = document.querySelector('meta[name="theme-color"][media*="light"]');
  const metaDark = document.querySelector('meta[name="theme-color"][media*="dark"]');
  if (colorScheme === "light") {
    metaLight?.setAttribute("content", lightColor);
    metaDark?.setAttribute("content", lightColor);
  } else if (colorScheme === "dark") {
    metaLight?.setAttribute("content", darkColor);
    metaDark?.setAttribute("content", darkColor);
  } else {
    metaLight?.setAttribute("content", lightColor);
    metaDark?.setAttribute("content", darkColor);
  }
}

const CANONICAL_MERCHANT_RULES = new Map(
  Object.values(DEFAULT_CANONICAL_RULES).map((rule) => [rule.canonicalName.toLowerCase(), rule]),
);

function normalizeIntakeMerchant(value: string): NormalizedTransaction {
  const normalized = normalizeMerchant(value);
  const rule = CANONICAL_MERCHANT_RULES.get(normalized.cleanedDescription.toLowerCase());
  if (!rule) return normalized;
  return {
    ...normalized,
    canonicalMerchant: rule.canonicalName,
    parentBucket: rule.parentBucket,
    subcategory: rule.subcategory,
    rewardCategory: rule.rewardMultiplierCategory ?? null,
    confidence: 0.98,
    matchStrategy: "exact_rule",
    requiresLLM: false,
  };
}

function isExactIntakeRule(normalized: NormalizedTransaction): boolean {
  // Avoid applying a rule token embedded in an unrelated merchant name.
  return (
    normalized.matchStrategy === "exact_rule" &&
    (normalized.canonicalMerchant.toLowerCase() === normalized.cleanedDescription.toLowerCase() ||
      Object.hasOwn(DEFAULT_CANONICAL_RULES, normalized.cleanedDescription))
  );
}

/**
 * Normalizes text for tolerant substring and prefix matching:
 * lowercases, decomposes diacritics/accents, and removes punctuation (apostrophes, periods, backticks).
 */
export function normalizeSearchText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’`.]/g, "")
    .trim();
}

export { getTodayDate };

/** Usage frequency and latest activity timestamps for a credit card. */
export interface CardUsageStats {
  count: number;
  latestTimestamp: number;
  latestCreatedTimestamp?: number;
}

function parseCreatedTimestamp(createdAtStr?: string): number {
  if (!createdAtStr || typeof createdAtStr !== "string") return 0;
  let normalized = createdAtStr.trim();
  if (normalized.includes(" ") && !normalized.includes("T")) {
    normalized = normalized.replace(" ", "T");
  }
  if (!normalized.endsWith("Z") && !/[+-]\d{2}(:?\d{2})?$/.test(normalized)) {
    normalized += "Z";
  }
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Parses transaction date and creation timestamp into a UTC millisecond value, ranking transaction date first. */
export function parseTimestamp(dateStr?: string, createdAtStr?: string): number {
  let baseDateMs = 0;
  if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr.trim())) {
    baseDateMs = Date.parse(`${dateStr.trim()}T00:00:00Z`);
  }

  const createdMs = parseCreatedTimestamp(createdAtStr);

  if (baseDateMs > 0 && createdMs > 0) {
    const createdDate = new Date(createdMs);
    const timeOfDayMs =
      (createdDate.getUTCHours() * 3600 +
        createdDate.getUTCMinutes() * 60 +
        createdDate.getUTCSeconds()) *
        1000 +
      createdDate.getUTCMilliseconds();
    return baseDateMs + timeOfDayMs;
  }

  if (baseDateMs > 0) {
    return baseDateMs;
  }

  return createdMs;
}

/** Compares two strings alphabetically using case-insensitive base comparison with a deterministic fallback. */
export function compareAlphabetical(a: string, b: string): number {
  const baseDiff = a.localeCompare(b, undefined, { sensitivity: "base" });
  if (baseDiff !== 0) {
    return baseDiff;
  }
  return a.localeCompare(b);
}

/** Aggregates per-card usage counts and latest transaction timestamps. */
export function computeCardUsage(
  transactions: Array<{ card?: string; date?: string; created_at?: string }>,
): Map<string, CardUsageStats> {
  const stats = new Map<string, CardUsageStats>();

  for (const tx of transactions) {
    if (!tx || typeof tx.card !== "string") continue;
    const cardName = tx.card.trim();
    if (!cardName) continue;

    const timestamp = parseTimestamp(tx.date, tx.created_at);
    const createdTimestamp = parseCreatedTimestamp(tx.created_at);

    const current = stats.get(cardName) ?? {
      count: 0,
      latestTimestamp: 0,
      latestCreatedTimestamp: 0,
    };
    const isNewerTimestamp = timestamp > current.latestTimestamp;
    const isSameTimestamp = timestamp === current.latestTimestamp;
    stats.set(cardName, {
      count: current.count + 1,
      latestTimestamp: Math.max(current.latestTimestamp, timestamp),
      latestCreatedTimestamp: isNewerTimestamp
        ? createdTimestamp
        : isSameTimestamp
          ? Math.max(current.latestCreatedTimestamp ?? 0, createdTimestamp)
          : (current.latestCreatedTimestamp ?? 0),
    });
  }

  return stats;
}

/** Sorts card names by usage frequency descending, then latest timestamp descending, then alphabetically. */
export function sortCards(
  cards: string[],
  transactions: Array<{ card?: string; date?: string; created_at?: string }>,
): string[] {
  if (cards.length <= 1) {
    return [...cards];
  }

  const usage = computeCardUsage(transactions);

  return [...cards].sort((a, b) => {
    const aStats = usage.get(a.trim()) ?? {
      count: 0,
      latestTimestamp: 0,
      latestCreatedTimestamp: 0,
    };
    const bStats = usage.get(b.trim()) ?? {
      count: 0,
      latestTimestamp: 0,
      latestCreatedTimestamp: 0,
    };

    if (bStats.count !== aStats.count) {
      return bStats.count - aStats.count;
    }
    if (bStats.latestTimestamp !== aStats.latestTimestamp) {
      return bStats.latestTimestamp - aStats.latestTimestamp;
    }
    const aCreated = aStats.latestCreatedTimestamp ?? 0;
    const bCreated = bStats.latestCreatedTimestamp ?? 0;
    if (bCreated !== aCreated) {
      return bCreated - aCreated;
    }
    return compareAlphabetical(a, b);
  });
}

/** Deduplicates pending, recent, and historical transactions by ID for card usage calculation. */
function getUsageTransactions(
  pending: Array<{ id: string; card: string; date: string; created_at: string }>,
  recent: RecentTransaction[],
  history: RecentTransaction[],
): Array<{ id: string; card: string; date: string; created_at: string }> {
  const map = new Map<string, { id: string; card: string; date: string; created_at: string }>();
  for (const tx of history) {
    if (tx?.id) map.set(tx.id, tx);
  }
  for (const tx of recent) {
    if (tx?.id) map.set(tx.id, tx);
  }
  for (const tx of pending) {
    if (tx?.id) map.set(tx.id, tx);
  }
  return Array.from(map.values());
}

function fallbackQueueHasItems(key: string): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    const raw = localStorage.getItem(key);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.length > 0;
  } catch {
    return false;
  }
}

/** True when IndexedDB or its localStorage fallback still holds a device queue row. */
async function deviceHasUnsyncedTransactions(): Promise<boolean> {
  const [pending, failed] = await Promise.all([getOutbox(), getDeadLetterQueue()]);
  const fallbackPending = fallbackQueueHasItems(FALLBACK_STORAGE_KEY);
  const fallbackFailed = fallbackQueueHasItems(DLQ_FALLBACK_STORAGE_KEY);
  return pending.length > 0 || failed.length > 0 || fallbackPending || fallbackFailed;
}

/** Creates state and actions for local transaction entry and queue recovery. */
export function intakeForm() {
  return {
    // Keypad and amount state
    amountCents: 0,
    currency: "USD" as TransactionCurrency,
    currencies: [...SUPPORTED_CURRENCIES] as TransactionCurrency[],
    fxCurrencies: [...FX_CONVERTED_CURRENCIES] as FxCurrency[],
    fxRates: {} as Partial<Record<FxCurrency, number>>,
    fxRateInput: "",
    fxRateDirty: false,
    fxCacheRefreshedWhileDirty: false,
    fxRefreshSequence: 0,

    // Credit / Reimbursement sign state
    isNegative: false,

    // Card selection (dynamically populated from recent transactions with Other... fallback)
    cards: [] as string[],
    card: "",
    pendingTransactions: [] as Array<{
      id: string;
      card: string;
      date: string;
      created_at: string;
    }>,
    recentlySyncedTransactions: [] as RecentTransaction[],
    cardHistoryTransactions: [] as RecentTransaction[],
    isCustomCard: false,
    customCardInput: "",
    autoCustomCard: false,

    // Bucket and subcategory selection
    buckets: Object.keys(BUCKET_SUBCATEGORIES),
    parentBucket: "Guilt-Free",
    subcategory: BUCKET_SUBCATEGORIES["Guilt-Free"][0],
    categoryManuallySelected: false,
    cardManuallySelected: false,
    merchantInferenceRequested: false,
    merchantUserSelected: false,
    recentRequestSequence: 0,
    inferredCategoryBaseline: undefined as { bucket: string; subcategory: string } | undefined,
    inferredCardBaseline: undefined as { card: string; custom: boolean; auto: boolean } | undefined,

    // Merchant selection and autocomplete cache
    frequentMerchants: [...DEFAULT_FREQUENT_MERCHANTS],
    allMerchants: [...DEFAULT_FREQUENT_MERCHANTS],
    merchant: "",
    isCustomMerchant: false,
    customMerchantInput: "",
    merchantSuggestionsOpen: false,
    highlightedMerchantIndex: -1,
    highlightedMerchant: null as string | null,

    // Date state. An unedited date tracks local today; a selected date stays put.
    date: getTodayDate(),
    dateEdited: false,

    // Token and settings state
    token: "",
    isSettingsOpen: false,
    settingsTokenInput: "",
    isPreviewMock: isPreviewMockEnabled(),
    demoResetMessage: "",
    themeStyle: "neumorphic" as ThemeStyle,
    colorScheme: "system" as ColorScheme,

    // Recent transactions
    recentTransactions: [] as RecentTransaction[],

    // Outbox & background sync state
    outboxCount: 0,
    isSyncing: false,
    isOutboxOpen: false,
    activeOutboxTab: "pending" as "pending" | "failed",
    outboxItems: [] as OutboxItem[],
    deadLetterItems: [] as DeadLetterItem[],
    deadLetterCount: 0,
    isQueueActionPending: false,
    authenticationFailed: false,
    syncError: "",
    queueError: "",
    syncTask: undefined as Promise<SyncResult> | undefined,
    tokenSaveTask: undefined as Promise<void> | undefined,
    purgingToken: false,
    // Bumped on every account-cache clear, including a clear that saves no new token.
    purgeGeneration: 0,
    retryCount: getRetryCount,

    // Form status
    loading: false,
    statusMessage: "",
    isError: false,

    // Getters
    get maxCents(): number {
      return getCurrencyKeypadMaxUnits(this.currency);
    },

    get isFxCurrency(): boolean {
      return isFxConvertedCurrency(this.currency);
    },

    get isZeroDecimal(): boolean {
      return isZeroDecimalCurrency(this.currency);
    },

    get fxRate(): number | null {
      if (!isFxConvertedCurrency(this.currency)) {
        return null;
      }
      const trimmed = this.fxRateInput.trim();
      if (!trimmed) {
        return null;
      }
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    },

    get hasInvalidFxRateInput(): boolean {
      if (!isFxConvertedCurrency(this.currency)) {
        return false;
      }
      const trimmed = this.fxRateInput.trim();
      if (!trimmed) {
        return false;
      }
      const parsed = Number(trimmed);
      return (
        !Number.isFinite(parsed) || parsed <= 0 || !fxProductIsFinite(this.grossAmount, parsed)
      );
    },

    get formattedAmount(): string {
      if (isZeroDecimalCurrency(this.currency)) {
        return this.amountCents.toLocaleString("en-US");
      }
      return `$${(this.amountCents / 100).toFixed(2)}`;
    },

    get persistentSyncMessage(): string {
      if (this.authenticationFailed) {
        return "Authentication failed. Check your API Bearer Token in Settings.";
      }
      if (this.deadLetterCount > 0) {
        return `${this.deadLetterCount} failed transaction${this.deadLetterCount === 1 ? " needs" : "s need"} attention in Sync Status.`;
      }
      return "";
    },

    get grossAmount(): number {
      const gross = isZeroDecimalCurrency(this.currency)
        ? this.amountCents
        : this.amountCents / 100;
      return this.isNegative ? -gross : gross;
    },

    get usdEquivalent(): number | null {
      if (this.hasInvalidFxRateInput) {
        return null;
      }
      return convertToUsd(this.grossAmount, this.currency, this.fxRate);
    },

    get formattedUsdEquivalent(): string {
      const converted = this.usdEquivalent;
      if (converted === null || this.currency === "USD") {
        return "";
      }
      const absFormatted = Math.abs(converted).toFixed(2);
      return converted < 0 ? `-$${absFormatted}` : `$${absFormatted}`;
    },

    get netAmountCents(): number {
      return this.isNegative ? -this.amountCents : this.amountCents;
    },

    get amountFontSizeClass(): string {
      const displayLength =
        (this.isNegative ? 1 : 0) + this.currency.length + 1 + this.formattedAmount.length;
      if (displayLength >= 10) {
        return "text-2xl sm:text-3xl";
      }
      if (displayLength >= 8) {
        return "text-3xl sm:text-4xl";
      }
      return "text-4xl sm:text-5xl";
    },

    get submitButtonLabel(): string {
      if (this.parentBucket === "Income") {
        return "Save Income";
      }
      if (this.isNegative) {
        return "Save Credit";
      }
      return "Save Transaction";
    },

    setCurrency(currency: TransactionCurrency): void {
      if (!isSupportedCurrency(currency)) {
        return;
      }
      this.currency = currency;
      if (this.amountCents > this.maxCents) {
        this.amountCents = 0;
      }
      if (this.statusMessage === "Maximum amount reached") {
        this.statusMessage = "";
        this.isError = false;
      }
      this.fxRateDirty = false;
      this.fxCacheRefreshedWhileDirty = false;
      this.syncFxRateInputFromCache();
    },

    syncFxRateInputFromCache(): void {
      if (!isFxConvertedCurrency(this.currency)) {
        this.fxRateInput = "";
        return;
      }
      const cached = this.fxRates[this.currency];
      this.fxRateInput =
        typeof cached === "number" && Number.isFinite(cached) && cached > 0 ? String(cached) : "";
    },

    updateFxRate(value: string): void {
      this.fxRateDirty = true;
      this.fxRateInput = value;
      if (
        this.statusMessage === "Please enter a valid positive FX rate or leave blank" &&
        !this.hasInvalidFxRateInput
      ) {
        this.statusMessage = "";
        this.isError = false;
      }
    },

    persistFxRates(): void {
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(FX_RATES_STORAGE_KEY, JSON.stringify(this.fxRates));
        }
      } catch {
        // Storage restricted or unavailable
      }
    },

    applyBackgroundFxRates(rates: Partial<Record<string, unknown>>): void {
      const updates: Partial<Record<FxCurrency, number>> = {};
      for (const [code, value] of Object.entries(rates)) {
        const upper = code.trim().toUpperCase();
        if (
          isSupportedCurrency(upper) &&
          isFxConvertedCurrency(upper) &&
          typeof value === "number" &&
          Number.isFinite(value) &&
          value > 0
        ) {
          updates[upper] = value;
        }
      }
      if (Object.keys(updates).length === 0) {
        return;
      }
      this.fxRates = { ...this.fxRates, ...updates };
      this.persistFxRates();
      if (isFxConvertedCurrency(this.currency) && Object.hasOwn(updates, this.currency)) {
        if (this.fxRateDirty) {
          this.fxCacheRefreshedWhileDirty = true;
        } else {
          this.fxRateInput = String(updates[this.currency]);
        }
      }
    },

    async refreshFxRates(
      fetcher?: () => Promise<Partial<Record<string, unknown>> | null | undefined>,
    ): Promise<void> {
      if (!fetcher) {
        return;
      }
      const requestSequence = ++this.fxRefreshSequence;
      try {
        const rates = await fetcher();
        if (requestSequence !== this.fxRefreshSequence) {
          return;
        }
        if (rates && typeof rates === "object" && !Array.isArray(rates)) {
          this.applyBackgroundFxRates(rates);
        }
      } catch {
        // Silently preserve existing cached FX rates on network or parse failure
      }
    },

    formatOutboxAmount(amount: number, currency?: string): string {
      const upper = typeof currency === "string" ? currency.trim().toUpperCase() : "USD";
      const resolved: TransactionCurrency = isSupportedCurrency(upper) ? upper : "USD";
      const decimals = isZeroDecimalCurrency(resolved) ? 0 : 2;
      return amount.toLocaleString("en-US", {
        style: "currency",
        currency: resolved,
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      });
    },

    get subcategories(): string[] {
      return CATEGORIES_BY_BUCKET[this.parentBucket] ?? [];
    },

    get merchantSuggestions(): string[] {
      const rawInput = this.merchant.trim() || this.customMerchantInput.trim();
      const query = rawInput.toLowerCase();
      if (!query) {
        const seen = new Set<string>();
        const list: string[] = [];
        for (const m of this.frequentMerchants) {
          if (typeof m !== "string") continue;
          const trimmed = m.trim();
          if (!trimmed) continue;
          const lower = trimmed.toLowerCase();
          if (!seen.has(lower)) {
            seen.add(lower);
            list.push(trimmed);
          }
          if (list.length >= 5) break;
        }
        return list;
      }

      const normQuery = normalizeSearchText(query);
      const normalizedQuery = normalizeIntakeMerchant(rawInput);
      const exactCanonical =
        isExactIntakeRule(normalizedQuery) && normalizedQuery.canonicalMerchant
          ? normalizedQuery.canonicalMerchant
          : null;
      const exactCanonicalNorm = exactCanonical ? normalizeSearchText(exactCanonical) : null;

      const seen = new Set<string>();
      const distinct: string[] = [];

      const candidatePool: string[] = [...this.allMerchants];
      for (const tx of this.recentTransactions) {
        if (tx && typeof tx.merchant === "string") {
          const tm = tx.merchant.trim();
          if (
            tm &&
            !candidatePool.some(
              (c) => typeof c === "string" && c.trim().toLowerCase() === tm.toLowerCase(),
            )
          ) {
            candidatePool.push(tm);
          }
        }
      }
      if (
        exactCanonical &&
        !candidatePool.some(
          (c) => typeof c === "string" && c.trim().toLowerCase() === exactCanonical.toLowerCase(),
        )
      ) {
        candidatePool.push(exactCanonical);
      }

      for (const m of candidatePool) {
        if (typeof m !== "string") continue;
        const trimmed = m.trim();
        if (!trimmed) continue;
        const lower = trimmed.toLowerCase();
        const normCandidate = normalizeSearchText(trimmed);
        const matchesQuery =
          lower.includes(query) ||
          (normQuery.length > 0 && normCandidate.includes(normQuery)) ||
          (exactCanonicalNorm !== null && normCandidate === exactCanonicalNorm);

        if (!seen.has(lower) && matchesQuery) {
          seen.add(lower);
          distinct.push(trimmed);
        }
      }

      distinct.sort((a, b) => {
        const aNorm = normalizeSearchText(a);
        const bNorm = normalizeSearchText(b);
        const aPrefix = normQuery.length > 0 && aNorm.startsWith(normQuery);
        const bPrefix = normQuery.length > 0 && bNorm.startsWith(normQuery);
        if (aPrefix !== bPrefix) {
          return aPrefix ? -1 : 1;
        }

        const aLower = a.toLowerCase();
        const bLower = b.toLowerCase();
        const aRecentIdx = this.recentTransactions.findIndex(
          (tx) =>
            tx && typeof tx.merchant === "string" && tx.merchant.trim().toLowerCase() === aLower,
        );
        const bRecentIdx = this.recentTransactions.findIndex(
          (tx) =>
            tx && typeof tx.merchant === "string" && tx.merchant.trim().toLowerCase() === bLower,
        );
        if (aRecentIdx !== -1 && bRecentIdx !== -1 && aRecentIdx !== bRecentIdx) {
          return aRecentIdx - bRecentIdx;
        }
        if (aRecentIdx !== -1 && bRecentIdx === -1) {
          return -1;
        }
        if (aRecentIdx === -1 && bRecentIdx !== -1) {
          return 1;
        }

        const aFreqIdx = this.frequentMerchants.findIndex(
          (m) => typeof m === "string" && m.trim().toLowerCase() === aLower,
        );
        const bFreqIdx = this.frequentMerchants.findIndex(
          (m) => typeof m === "string" && m.trim().toLowerCase() === bLower,
        );
        if (aFreqIdx !== -1 && bFreqIdx !== -1 && aFreqIdx !== bFreqIdx) {
          return aFreqIdx - bFreqIdx;
        }
        if (aFreqIdx !== -1 && bFreqIdx === -1) {
          return -1;
        }
        if (aFreqIdx === -1 && bFreqIdx !== -1) {
          return 1;
        }

        return a.localeCompare(b);
      });

      return distinct.slice(0, 5);
    },

    get hasToken(): boolean {
      return Boolean(this.token && this.token.trim().length > 0);
    },

    get isToday(): boolean {
      return this.date === getTodayDate(this.now());
    },

    get isBackfill(): boolean {
      return this.date !== getTodayDate(this.now());
    },

    // Keypad actions
    pressDigit(digit: number): void {
      if (this.loading) {
        return;
      }
      if (this.amountCents === 0 && digit === 0) {
        return;
      }
      const nextAmount = this.amountCents * 10 + digit;
      if (nextAmount > this.maxCents) {
        this.statusMessage = "Maximum amount reached";
        this.isError = true;
        return;
      }
      this.amountCents = nextAmount;
    },

    pressBackspace(): void {
      if (this.loading) {
        return;
      }
      if (this.statusMessage === "Maximum amount reached") {
        this.statusMessage = "";
        this.isError = false;
      }
      this.amountCents = Math.floor(this.amountCents / 10);
    },

    pressClear(): void {
      if (this.loading) {
        return;
      }
      if (this.statusMessage === "Maximum amount reached") {
        this.statusMessage = "";
        this.isError = false;
      }
      this.amountCents = 0;
    },

    toggleNegative(): void {
      if (this.loading || this.parentBucket === "Income") {
        return;
      }
      this.isNegative = !this.isNegative;
    },

    // Selectors
    selectCard(card: string): void {
      this.cardManuallySelected = true;
      this.inferredCardBaseline = undefined;
      this.card = card;
      this.isCustomCard = false;
      this.autoCustomCard = false;
    },

    toggleCustomCard(): void {
      this.cardManuallySelected = true;
      this.inferredCardBaseline = undefined;
      this.isCustomCard = !this.isCustomCard;
      this.autoCustomCard = false;
      if (this.isCustomCard) {
        if (this.customCardInput.trim().length > 0) {
          this.card = this.customCardInput.trim();
        }
      } else {
        this.card = this.cards[0] || "";
      }
    },

    updateCustomCard(value: string): void {
      this.cardManuallySelected = true;
      this.inferredCardBaseline = undefined;
      this.customCardInput = value;
      this.card = value;
    },

    persistCards(): void {
      try {
        if (typeof localStorage !== "undefined" && this.cards.length > 0) {
          localStorage.setItem(CARDS_STORAGE_KEY, JSON.stringify(this.cards));
        }
      } catch {
        // Storage restricted or unavailable
      }
    },

    selectBucket(bucket: string): void {
      this.categoryManuallySelected = true;
      this.inferredCategoryBaseline = undefined;
      this.parentBucket = bucket;
      if (bucket === "Income") {
        this.isNegative = false;
      }
      const subcategories = BUCKET_SUBCATEGORIES[bucket];
      if (subcategories && subcategories.length > 0) {
        this.subcategory = subcategories[0];
      }
    },

    selectSubcategory(sub: string): void {
      this.categoryManuallySelected = true;
      this.inferredCategoryBaseline = undefined;
      this.subcategory = sub;
    },

    selectMerchant(merchant: string): void {
      this.closeMerchantSuggestions();
      this.clearInferredDefaults();
      this.merchantInferenceRequested = true;
      this.merchantUserSelected = true;
      this.merchant = merchant;
      this.customMerchantInput = merchant;
      this.isCustomMerchant = false;
      this.applyMerchantDefaults();
    },

    clearInferredDefaults(): void {
      if (this.inferredCategoryBaseline) {
        if (this.isNegative && this.inferredCategoryBaseline.bucket === "Income") {
          this.parentBucket = "Guilt-Free";
          this.subcategory = BUCKET_SUBCATEGORIES["Guilt-Free"][0];
        } else {
          this.parentBucket = this.inferredCategoryBaseline.bucket;
          this.subcategory = this.inferredCategoryBaseline.subcategory;
        }
        this.inferredCategoryBaseline = undefined;
      }
      if (this.inferredCardBaseline) {
        this.card = this.inferredCardBaseline.card;
        this.isCustomCard = this.inferredCardBaseline.custom;
        this.autoCustomCard = this.inferredCardBaseline.auto;
        this.inferredCardBaseline = undefined;
      }
    },

    applyMerchantDefaults(result?: NormalizedTransaction): void {
      const merchant = this.merchant.trim();
      if (!merchant) return;
      const normalized = result ?? normalizeIntakeMerchant(merchant);
      const exactMatch = isExactIntakeRule(normalized);
      const canonical = exactMatch ? normalized.canonicalMerchant.toLowerCase() : "";
      const matches = this.recentTransactions.filter(
        (tx) =>
          tx &&
          typeof tx.merchant === "string" &&
          (tx.merchant.trim().toLowerCase() === merchant.toLowerCase() ||
            (canonical !== "" && tx.merchant.trim().toLowerCase() === canonical)),
      );
      const counts = new Map<string, { tx: RecentTransaction; count: number }>();
      for (const tx of matches) {
        const key = JSON.stringify([tx.parent_bucket, tx.subcategory, tx.card]);
        const existing = counts.get(key);
        counts.set(key, { tx, count: (existing?.count ?? 0) + 1 });
      }
      const history = [...counts.values()].sort((a, b) => b.count - a.count)[0]?.tx;
      const useRule = normalized.matchStrategy !== "exact_rule" || exactMatch;
      const bucket = (useRule ? normalized.parentBucket : null) ?? history?.parent_bucket;
      const subcategory = (useRule ? normalized.subcategory : null) ?? history?.subcategory;
      if (
        !this.categoryManuallySelected &&
        bucket &&
        subcategory &&
        !(this.isNegative && bucket === "Income")
      ) {
        const options = Object.hasOwn(CATEGORIES_BY_BUCKET, bucket)
          ? CATEGORIES_BY_BUCKET[bucket]
          : undefined;
        if (options?.includes(subcategory)) {
          this.inferredCategoryBaseline ??= {
            bucket: this.parentBucket,
            subcategory: this.subcategory,
          };
          this.parentBucket = bucket;
          this.subcategory = subcategory;
        }
      }
      const historyCard = typeof history?.card === "string" ? history.card.trim() : "";
      if (!this.cardManuallySelected && historyCard) {
        this.inferredCardBaseline ??= {
          card: this.card,
          custom: this.isCustomCard,
          auto: this.autoCustomCard,
        };
        this.card = historyCard;
        if (!this.cards.includes(this.card)) this.cards = [...this.cards, this.card];
        this.isCustomCard = false;
        this.autoCustomCard = false;
      }
    },

    toggleCustomMerchant(): void {
      this.closeMerchantSuggestions();
      this.clearInferredDefaults();
      this.merchantInferenceRequested = false;
      this.merchantUserSelected = false;
      this.isCustomMerchant = !this.isCustomMerchant;
      if (this.isCustomMerchant) {
        const customMerchant = this.customMerchantInput.trim();
        if (customMerchant) this.updateCustomMerchant(customMerchant);
        this.closeMerchantSuggestions();
      } else {
        this.merchant = this.frequentMerchants[0] || "";
        this.merchantInferenceRequested = true;
        this.merchantUserSelected = true;
        this.applyMerchantDefaults();
      }
    },

    updateMerchant(value: string): void {
      this.clearInferredDefaults();
      this.merchantInferenceRequested = false;
      this.merchantUserSelected = false;
      this.merchant = value;
      this.customMerchantInput = value;
      this.highlightedMerchantIndex = -1;
      this.highlightedMerchant = null;
      const name = value.trim().toLowerCase();
      if (!name) {
        this.closeMerchantSuggestions();
        return;
      }
      this.merchantSuggestionsOpen = this.merchantSuggestions.length > 0;
      this.merchantInferenceRequested = true;
      const normalized = normalizeIntakeMerchant(value);
      if (
        isExactIntakeRule(normalized) ||
        normalized.matchStrategy === "regex_heuristic" ||
        normalized.matchStrategy === "aggregator_heuristic" ||
        this.allMerchants.some(
          (merchant) => typeof merchant === "string" && merchant.trim().toLowerCase() === name,
        ) ||
        this.recentTransactions.some(
          (tx) =>
            tx && typeof tx.merchant === "string" && tx.merchant.trim().toLowerCase() === name,
        )
      ) {
        this.applyMerchantDefaults(normalized);
      }
    },

    updateCustomMerchant(value: string): void {
      this.updateMerchant(value);
    },

    chooseMerchantSuggestion(suggestion: string): void {
      const trimmed = suggestion.trim();
      if (!trimmed) {
        return;
      }
      this.clearInferredDefaults();
      this.merchant = trimmed;
      this.customMerchantInput = trimmed;
      this.merchantUserSelected = true;
      this.merchantInferenceRequested = true;
      this.closeMerchantSuggestions();
      const normalized = normalizeIntakeMerchant(trimmed);
      this.applyMerchantDefaults(normalized);
    },

    onMerchantFocus(): void {
      if (this.merchantSuggestions.length > 0) {
        this.merchantSuggestionsOpen = true;
      }
    },

    onCustomMerchantFocus(): void {
      this.onMerchantFocus();
    },

    closeMerchantSuggestions(): void {
      this.merchantSuggestionsOpen = false;
      this.highlightedMerchantIndex = -1;
      this.highlightedMerchant = null;
    },

    syncHighlightedMerchant(): void {
      if (!this.highlightedMerchant) {
        return;
      }
      const suggestions = this.merchantSuggestions;
      const index = suggestions.indexOf(this.highlightedMerchant);
      if (index !== -1) {
        this.highlightedMerchantIndex = index;
      } else {
        this.highlightedMerchantIndex = -1;
        this.highlightedMerchant = null;
      }
    },

    handleMerchantKeydown(event: KeyboardEvent): void {
      if (event.isComposing) {
        return;
      }

      if (event.key === "Escape") {
        if (this.merchantSuggestionsOpen) {
          event.preventDefault();
        }
        this.closeMerchantSuggestions();
        return;
      }

      if (event.key === "Tab") {
        this.closeMerchantSuggestions();
        return;
      }

      const suggestions = this.merchantSuggestions;
      if (!this.merchantSuggestionsOpen || suggestions.length === 0) {
        if (event.key === "ArrowDown" && suggestions.length > 0) {
          this.merchantSuggestionsOpen = true;
          this.highlightedMerchantIndex = 0;
          this.highlightedMerchant = suggestions[0] ?? null;
          event.preventDefault();
        } else if (event.key === "ArrowUp" && suggestions.length > 0) {
          this.merchantSuggestionsOpen = true;
          this.highlightedMerchantIndex = suggestions.length - 1;
          this.highlightedMerchant = suggestions[suggestions.length - 1] ?? null;
          event.preventDefault();
        }
        return;
      }

      if (event.key === "ArrowDown") {
        event.preventDefault();
        const nextIndex = (this.highlightedMerchantIndex + 1) % suggestions.length;
        this.highlightedMerchantIndex = nextIndex;
        this.highlightedMerchant = suggestions[nextIndex] ?? null;
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        const nextIndex =
          this.highlightedMerchantIndex <= 0
            ? suggestions.length - 1
            : this.highlightedMerchantIndex - 1;
        this.highlightedMerchantIndex = nextIndex;
        this.highlightedMerchant = suggestions[nextIndex] ?? null;
      } else if (event.key === "Enter") {
        if (this.highlightedMerchant && suggestions.includes(this.highlightedMerchant)) {
          event.preventDefault();
          this.chooseMerchantSuggestion(this.highlightedMerchant);
        } else if (
          this.highlightedMerchantIndex >= 0 &&
          this.highlightedMerchantIndex < suggestions.length
        ) {
          event.preventDefault();
          this.chooseMerchantSuggestion(suggestions[this.highlightedMerchantIndex]);
        }
      }
    },

    handleCustomMerchantKeydown(event: KeyboardEvent): void {
      this.handleMerchantKeydown(event);
    },

    autoInferCategory(merchant?: string): void {
      if (typeof merchant === "string") {
        this.merchant = merchant;
      }
      this.applyMerchantDefaults();
    },

    persistMerchants(): void {
      try {
        if (typeof localStorage !== "undefined" && this.allMerchants.length > 0) {
          localStorage.setItem(MERCHANTS_STORAGE_KEY, JSON.stringify(this.allMerchants));
        }
      } catch {
        // Storage restricted or unavailable
      }
    },

    // Date actions
    now(): Date {
      return new Date();
    },

    setDate(newDate: string): void {
      if (!newDate) {
        return;
      }
      this.date = newDate;
      this.dateEdited = true;
    },

    resetDateToToday(): void {
      this.dateEdited = false;
      this.date = getTodayDate(this.now());
    },

    refreshUneditedDate(): void {
      if (this.dateEdited) {
        return;
      }
      this.date = getTodayDate(this.now());
    },

    // Settings actions
    setThemeStyle(style: ThemeStyle): void {
      this.themeStyle = style;
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(THEME_STYLE_STORAGE_KEY, style);
        }
      } catch {
        // Storage restricted or unavailable
      }
      if (typeof document !== "undefined") {
        if (style === "flat") {
          document.documentElement.setAttribute("data-theme-style", "flat");
        } else {
          document.documentElement.removeAttribute("data-theme-style");
        }
      }
      syncThemeColorMeta(style, this.colorScheme);
    },

    setColorScheme(scheme: ColorScheme): void {
      this.colorScheme = scheme;
      try {
        if (typeof localStorage !== "undefined") {
          if (scheme === "system") {
            localStorage.removeItem(COLOR_SCHEME_STORAGE_KEY);
          } else {
            localStorage.setItem(COLOR_SCHEME_STORAGE_KEY, scheme);
          }
        }
      } catch {
        // Storage restricted or unavailable
      }
      if (typeof document !== "undefined") {
        if (scheme === "light" || scheme === "dark") {
          document.documentElement.setAttribute("data-theme", scheme);
        } else {
          document.documentElement.removeAttribute("data-theme");
        }
      }
      syncThemeColorMeta(this.themeStyle, scheme);
    },

    openSettings(): void {
      this.settingsTokenInput = this.token;
      this.demoResetMessage = "";
      this.isSettingsOpen = true;
    },

    closeSettings(): void {
      this.settingsTokenInput = this.token;
      this.demoResetMessage = "";
      this.isSettingsOpen = false;
    },

    resetDemoData(): void {
      if (!this.isPreviewMock) {
        return;
      }
      resetPreviewData();
      this.token = PREVIEW_DEMO_TOKEN;
      this.settingsTokenInput = PREVIEW_DEMO_TOKEN;
      this.authenticationFailed = false;
      this.frequentMerchants = [...DEFAULT_FREQUENT_MERCHANTS];
      this.demoResetMessage = "Demo data restored.";
      this.loadFrequentMerchants();
      this.loadRecentTransactions();
    },

    clearStoredAccountCaches(): void {
      this.purgeGeneration += 1;
      this.authenticationFailed = false;
      this.frequentMerchants = [...DEFAULT_FREQUENT_MERCHANTS];
      this.recentTransactions = [];
      this.cardHistoryTransactions = [];
      this.recentlySyncedTransactions = [];
      this.allMerchants = [...DEFAULT_FREQUENT_MERCHANTS];
      this.cards = [];
      this.card = "";
      this.customCardInput = "";
      this.isCustomCard = true;
      this.autoCustomCard = true;
      this.cardManuallySelected = false;
      this.inferredCardBaseline = undefined;
      this.merchant = "";
      this.customMerchantInput = "";
      this.merchantUserSelected = false;
      this.merchantInferenceRequested = false;
      this.isCustomMerchant = false;
      this.inferredCategoryBaseline = undefined;
      this.closeMerchantSuggestions();
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.removeItem(MERCHANTS_STORAGE_KEY);
          localStorage.removeItem(CARDS_STORAGE_KEY);
          localStorage.removeItem(ACTIVITY_CACHE_KEY);
        }
      } catch {
        // Storage restricted or unavailable
      }
    },

    async saveToken(): Promise<void> {
      const trimmed = this.settingsTokenInput.trim();
      // Store before any wait so a reload keeps the token the user just saved.
      this.token = trimmed;
      try {
        if (typeof localStorage !== "undefined") {
          if (trimmed.length > 0) {
            localStorage.setItem(TOKEN_STORAGE_KEY, trimmed);
          } else {
            localStorage.removeItem(TOKEN_STORAGE_KEY);
          }
        }
      } catch {
        // Storage restricted or unavailable
      }
      if (trimmed.length === 0) {
        this.clearStoredAccountCaches();
      }
      this.closeSettings();

      const previous = this.tokenSaveTask;
      const task = (async () => {
        if (previous) {
          try {
            await previous;
          } catch {
            // An earlier token save must not block this one.
          }
        }
        if (this.token !== trimmed) {
          return;
        }
        if (trimmed.length > 0) {
          this.loadFrequentMerchants();
          this.loadRecentTransactions();
          this.syncPendingOutbox();
          return;
        }

        this.purgingToken = true;
        try {
          let inFlightSync = this.syncTask;
          while (inFlightSync) {
            const waited = inFlightSync;
            try {
              await waited;
            } catch {
              // A failed in-flight sync must not block the local purge.
            }
            inFlightSync = this.syncTask === waited ? undefined : this.syncTask;
          }

          let discardQueues = false;
          let queuesRemain = false;
          if (this.token === trimmed) {
            try {
              if (await deviceHasUnsyncedTransactions()) {
                queuesRemain = true;
                if (this.token === trimmed) {
                  discardQueues =
                    confirm(
                      "Permanently discard unsynced and failed transactions stored on this device? " +
                        "Cancel keeps them on this device.",
                    ) === true;
                }
              }
            } catch {
              // Storage restricted or unavailable
            }
          }
          if (discardQueues) {
            try {
              await discardLocalQueues();
              this.outboxCount = 0;
              this.deadLetterCount = 0;
              this.outboxItems = [];
              this.deadLetterItems = [];
              this.pendingTransactions = [];
              queuesRemain = false;
            } catch {
              // The commit failed. Leave the stored rows visible.
              this.syncError = "Unable to discard saved transactions.";
            }
          }
          if (!queuesRemain) {
            this.syncError = "";
            this.queueError = "";
          }
          if (this.token === trimmed) {
            // The drained sync may have scheduled a retry. There is no token left to send.
            clearRetryTimer();
          }

          // Not gated on the cleared token. A sync that was already running can
          // write cards back during the wait, and a replacement save waits for
          // this task before it loads its own caches.
          this.clearStoredAccountCaches();
          try {
            if (typeof localStorage !== "undefined" && this.token === trimmed) {
              // A newer save may have stored its own token while this clear waited.
              localStorage.removeItem(TOKEN_STORAGE_KEY);
            }
          } catch {
            // Storage restricted or unavailable
          }
        } finally {
          this.purgingToken = false;
        }
      })();
      this.tokenSaveTask = task;
      try {
        await task;
      } finally {
        if (this.tokenSaveTask === task) {
          this.tokenSaveTask = undefined;
        }
      }
    },

    // Remote data loaders
    async loadFrequentMerchants(): Promise<void> {
      if (!this.token) {
        return;
      }
      const requestToken = this.token;
      try {
        const response = await fetch("/api/merchants?limit=100", {
          headers: { Authorization: `Bearer ${requestToken}` },
        });
        if (this.token === requestToken && response.status === 401)
          this.authenticationFailed = true;
        if (!response.ok || this.token !== requestToken) {
          return;
        }
        this.authenticationFailed = false;
        const data = (await response.json()) as { merchants?: string[] };
        if (this.token !== requestToken) {
          return;
        }
        if (data.merchants && data.merchants.length > 0) {
          this.frequentMerchants = data.merchants.slice(0, 8);
          if (this.merchantUserSelected && !this.isCustomMerchant && this.merchant) {
            const selected = this.merchant;
            const index = this.frequentMerchants.findIndex(
              (m) =>
                typeof m === "string" && m.trim().toLowerCase() === selected.trim().toLowerCase(),
            );
            this.frequentMerchants =
              index === -1
                ? [selected, ...this.frequentMerchants.slice(0, 7)]
                : this.frequentMerchants.map((m, i) => (i === index ? selected : m));
          }

          // Merge distinct merchants into autocomplete cache
          const merged = [...this.allMerchants];
          for (const m of data.merchants) {
            if (!merged.includes(m)) {
              merged.push(m);
            }
          }
          this.allMerchants = merged;
          this.persistMerchants();
          this.syncHighlightedMerchant();
        }
      } catch {
        // Silently preserve default merchants on network or parse failures
      }
    },

    async loadRecentTransactions(): Promise<void> {
      if (!this.token) {
        return;
      }
      const requestToken = this.token;
      const requestSequence = ++this.recentRequestSequence;
      const preFetchSyncedIds = new Set(this.recentlySyncedTransactions.map((tx) => tx.id));
      try {
        const response = await fetch("/api/transactions?limit=50", {
          headers: { Authorization: `Bearer ${requestToken}` },
        });
        if (this.token !== requestToken || requestSequence !== this.recentRequestSequence) return;
        if (response.status === 401) this.authenticationFailed = true;
        if (!response.ok) {
          return;
        }
        this.authenticationFailed = false;
        const data = (await response.json()) as { transactions?: RecentTransaction[] };
        if (this.token !== requestToken || requestSequence !== this.recentRequestSequence) {
          return;
        }
        if (data.transactions) {
          const fetchedMap = new Map<string, RecentTransaction>();
          for (const tx of data.transactions) {
            fetchedMap.set(tx.id, tx);
          }
          // Preserve only transactions synced concurrently while this request was in flight
          const remainingSynced: RecentTransaction[] = [];
          for (const tx of this.recentlySyncedTransactions) {
            if (!fetchedMap.has(tx.id) && !preFetchSyncedIds.has(tx.id)) {
              fetchedMap.set(tx.id, tx);
              remainingSynced.push(tx);
            }
          }
          this.recentlySyncedTransactions = remainingSynced;

          const allMerged = Array.from(fetchedMap.values()).sort((a, b) => {
            const dateDiff = b.date.localeCompare(a.date);
            if (dateDiff !== 0) return dateDiff;
            return (b.created_at || "").localeCompare(a.created_at || "");
          });

          this.recentTransactions = allMerged.slice(0, 5);
          this.cardHistoryTransactions = allMerged;

          // Dynamically extract distinct merchants from recent transactions
          const extractedMerchants: string[] = [];
          for (const tx of allMerged) {
            const merchantName = tx.merchant?.trim();
            if (merchantName && !extractedMerchants.includes(merchantName)) {
              extractedMerchants.push(merchantName);
            }
          }
          if (extractedMerchants.length > 0) {
            const merged = [...this.allMerchants];
            for (const m of extractedMerchants) {
              if (!merged.includes(m)) {
                merged.push(m);
              }
            }
            this.allMerchants = merged;
            this.persistMerchants();
          }

          // Dynamically extract distinct cards from recent transactions and sort by frequency + recency
          const extractedCards: string[] = [];
          for (const tx of allMerged) {
            const cardName = tx.card?.trim();
            if (cardName && !extractedCards.includes(cardName)) {
              extractedCards.push(cardName);
            }
          }
          if (extractedCards.length > 0) {
            const previousDefaultCard = this.cards[0];
            const merged = [...this.cards];
            for (const c of extractedCards) {
              if (!merged.includes(c)) {
                merged.push(c);
              }
            }
            this.cards = sortCards(
              merged,
              getUsageTransactions(
                this.pendingTransactions,
                this.recentTransactions,
                this.cardHistoryTransactions,
              ),
            );
            if (this.autoCustomCard && !this.cardManuallySelected) {
              this.isCustomCard = false;
              this.autoCustomCard = false;
            }
            if (
              !this.cardManuallySelected &&
              !this.isCustomCard &&
              (!this.card || this.card === previousDefaultCard || !this.cards.includes(this.card))
            ) {
              this.card = this.cards[0];
            }
            if (this.inferredCardBaseline && !this.cardManuallySelected) {
              if (
                !this.inferredCardBaseline.card ||
                this.inferredCardBaseline.card === previousDefaultCard ||
                this.inferredCardBaseline.auto
              ) {
                this.inferredCardBaseline = {
                  card: this.cards[0] || "",
                  custom: false,
                  auto: false,
                };
              }
            }
            this.persistCards();
          }
          if (this.merchantInferenceRequested) {
            this.clearInferredDefaults();
            this.applyMerchantDefaults();
          }
          this.syncHighlightedMerchant();
        }
      } catch {
        // Silently preserve existing recent records on network or parse failures
      }
    },

    async recheckSyncStatus(): Promise<void> {
      const [pending, failed] = await Promise.all([getOutbox(), getDeadLetterQueue()]);
      this.outboxCount = pending.length;
      this.deadLetterCount = failed.length;
      if (this.isOutboxOpen) {
        this.outboxItems = pending;
        this.deadLetterItems = failed;
      }
      const nextPending = pending.map((item) => ({
        id: item.id,
        card: item.card,
        date: item.date,
        created_at: item.created_at,
      }));
      const prevIds = this.pendingTransactions.map((t) => t.id).join(",");
      const nextIds = nextPending.map((t) => t.id).join(",");
      this.pendingTransactions = nextPending;
      if (prevIds !== nextIds) {
        const previousDefaultCard = this.cards[0];
        const merged = [...this.cards];
        for (const item of nextPending) {
          const c = item.card?.trim();
          if (c && !merged.includes(c)) {
            merged.push(c);
          }
        }
        if (merged.length > 0) {
          this.cards = sortCards(
            merged,
            getUsageTransactions(
              this.pendingTransactions,
              this.recentTransactions,
              this.cardHistoryTransactions,
            ),
          );
          if (this.autoCustomCard && !this.cardManuallySelected) {
            this.isCustomCard = false;
            this.autoCustomCard = false;
          }
          if (
            !this.cardManuallySelected &&
            !this.isCustomCard &&
            (!this.card || this.card === previousDefaultCard || !this.cards.includes(this.card))
          ) {
            this.card = this.cards[0];
          }
          this.persistCards();
        }
      }
    },

    async openOutboxDrawer(tab: "pending" | "failed" = "pending"): Promise<void> {
      this.activeOutboxTab = tab;
      this.isOutboxOpen = true;
      await this.recheckSyncStatus();
    },

    closeOutboxDrawer(): void {
      this.isOutboxOpen = false;
      this.outboxItems = [];
      this.deadLetterItems = [];
    },

    async retryDLQItem(id: string): Promise<void> {
      if (this.isQueueActionPending || this.isSyncing) return;
      this.isQueueActionPending = true;
      this.queueError = "";
      try {
        await requeueDeadLetterItem(id);
        await this.syncPendingOutbox();
      } catch (error: unknown) {
        this.queueError =
          error instanceof Error ? error.message : "Unable to retry this transaction.";
      } finally {
        await this.recheckSyncStatus();
        this.isQueueActionPending = false;
      }
    },

    async discardDLQItem(id: string): Promise<void> {
      if (this.isQueueActionPending || this.isSyncing) return;
      if (!confirm("Permanently discard this failed transaction? This cannot be undone.")) return;
      this.isQueueActionPending = true;
      this.queueError = "";
      try {
        await deleteDeadLetterItem(id);
      } catch (error: unknown) {
        this.queueError =
          error instanceof Error ? error.message : "Unable to discard this transaction.";
      } finally {
        await this.recheckSyncStatus();
        this.isQueueActionPending = false;
      }
    },

    // Background sync
    async syncPendingOutbox(force = false): Promise<SyncResult> {
      if (this.purgingToken) {
        return { syncedCount: 0, failedCount: 0, unauthorized: false };
      }
      const previous = this.syncTask;
      const task = (async () => {
        if (previous) await previous;
        return this.performOutboxSync(force);
      })();
      this.syncTask = task;
      try {
        return await task;
      } finally {
        if (this.syncTask === task) this.syncTask = undefined;
      }
    },

    async performOutboxSync(force: boolean): Promise<SyncResult> {
      const requestToken = this.token;
      this.isSyncing = true;
      try {
        const result = await syncOutbox({
          token: this.token,
          force,
          onItemSynced: (item) => {
            if (this.token !== requestToken) {
              return;
            }
            this.pendingTransactions = this.pendingTransactions.filter((t) => t.id !== item.id);
            // Prepend newly synced record to local recent feed
            const newTx: RecentTransaction = {
              id: item.id,
              date: item.date,
              card: item.card,
              parent_bucket: item.parent_bucket,
              subcategory: item.subcategory,
              merchant: item.merchant,
              gross_amount: item.gross_amount,
              reimbursement: item.reimbursement,
              net_spend: item.gross_amount - item.reimbursement,
              currency: item.currency ?? "USD",
              ...(item.fx_rate != null ? { fx_rate: item.fx_rate } : {}),
              created_at: item.created_at,
            };
            this.recentlySyncedTransactions = [
              newTx,
              ...this.recentlySyncedTransactions.filter((t) => t.id !== item.id),
            ];
            this.recentTransactions = [
              newTx,
              ...this.recentTransactions.filter((t) => t.id !== item.id),
            ].slice(0, 5);
            this.cardHistoryTransactions = [
              newTx,
              ...this.cardHistoryTransactions.filter((t) => t.id !== item.id),
            ];
            const syncedCard = item.card?.trim();
            if (syncedCard) {
              const previousDefaultCard = this.cards[0];
              const nextCards = this.cards.includes(syncedCard)
                ? [...this.cards]
                : [syncedCard, ...this.cards];
              this.cards = sortCards(
                nextCards,
                getUsageTransactions(
                  this.pendingTransactions,
                  this.recentTransactions,
                  this.cardHistoryTransactions,
                ),
              );
              if (this.autoCustomCard && !this.cardManuallySelected) {
                this.isCustomCard = false;
                this.autoCustomCard = false;
              }
              if (
                !this.cardManuallySelected &&
                !this.isCustomCard &&
                (!this.card || this.card === previousDefaultCard || !this.cards.includes(this.card))
              ) {
                this.card = this.cards[0];
              }
              this.persistCards();
            }
          },
          onStatusChange: (_syncing, count) => {
            this.outboxCount = count;
          },
        });

        if (this.token === requestToken) {
          this.syncError = result.retryError ?? result.lastError ?? "";
          if (result.unauthorized) this.authenticationFailed = true;
          else if (result.syncedCount > 0) this.authenticationFailed = false;
        }

        return result;
      } finally {
        await this.recheckSyncStatus();
        this.isSyncing = false;
      }
    },

    // Initialization lifecycle
    init(): void {
      this.resetDateToToday();
      let storage: Storage | undefined;
      try {
        if (typeof localStorage !== "undefined") {
          storage = localStorage;
        }
      } catch {
        // Storage restricted or unavailable
      }
      if (storage) {
        try {
          const storedThemeStyle = storage.getItem(THEME_STYLE_STORAGE_KEY);
          if (storedThemeStyle === "flat" || storedThemeStyle === "neumorphic") {
            this.themeStyle = storedThemeStyle;
          }
        } catch {
          // Storage restricted or unavailable
        }
        try {
          const storedColorScheme = storage.getItem(COLOR_SCHEME_STORAGE_KEY);
          if (
            storedColorScheme === "light" ||
            storedColorScheme === "dark" ||
            storedColorScheme === "system"
          ) {
            this.colorScheme = storedColorScheme;
          }
        } catch {
          // Storage restricted or unavailable
        }
        syncThemeColorMeta(this.themeStyle, this.colorScheme);

        try {
          const storedToken = storage.getItem(TOKEN_STORAGE_KEY);
          if (storedToken) {
            this.token = storedToken;
          }
        } catch {
          // Storage restricted or unavailable
        }

        try {
          const storedCards = storage.getItem(CARDS_STORAGE_KEY);
          if (storedCards) {
            const parsed = JSON.parse(storedCards) as unknown;
            if (
              Array.isArray(parsed) &&
              parsed.every((item): item is string => typeof item === "string")
            ) {
              this.cards = parsed;
              if (parsed.length > 0) {
                this.card = parsed[0];
              }
            }
          }
        } catch {
          // Storage restricted or unavailable
        }

        try {
          const storedMerchants = storage.getItem(MERCHANTS_STORAGE_KEY);
          if (storedMerchants) {
            const parsed = JSON.parse(storedMerchants) as unknown;
            if (
              Array.isArray(parsed) &&
              parsed.every((item): item is string => typeof item === "string")
            ) {
              const merged = [...parsed];
              for (const def of DEFAULT_FREQUENT_MERCHANTS) {
                if (!merged.includes(def)) {
                  merged.push(def);
                }
              }
              this.allMerchants = merged;
            }
          }
        } catch {
          // Storage restricted or unavailable
        }

        try {
          const storedFxRates = storage.getItem(FX_RATES_STORAGE_KEY);
          if (storedFxRates) {
            const parsed = JSON.parse(storedFxRates) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              const loaded: Partial<Record<FxCurrency, number>> = {};
              for (const [code, rate] of Object.entries(parsed as Record<string, unknown>)) {
                const upper = code.trim().toUpperCase();
                if (
                  isSupportedCurrency(upper) &&
                  isFxConvertedCurrency(upper) &&
                  typeof rate === "number" &&
                  Number.isFinite(rate) &&
                  rate > 0
                ) {
                  loaded[upper] = rate;
                }
              }
              this.fxRates = loaded;
            }
          }
        } catch {
          // Storage restricted or unavailable
        }
      }
      this.syncFxRateInputFromCache();

      if (typeof document !== "undefined") {
        if (this.themeStyle === "flat") {
          document.documentElement.setAttribute("data-theme-style", "flat");
        } else {
          document.documentElement.removeAttribute("data-theme-style");
        }
        if (this.colorScheme === "light" || this.colorScheme === "dark") {
          document.documentElement.setAttribute("data-theme", this.colorScheme);
        } else {
          document.documentElement.removeAttribute("data-theme");
        }
      }

      if (this.cards.length === 0) {
        this.isCustomCard = true;
        this.autoCustomCard = true;
      }

      void this.recheckSyncStatus();

      setupSyncListeners((force) => {
        this.refreshUneditedDate();
        this.syncPendingOutbox(force);
      });

      if (this.hasToken) {
        this.loadFrequentMerchants();
        this.loadRecentTransactions();
        this.syncPendingOutbox();
      }
    },

    // Transaction submission with 0ms optimistic outbox write
    async submitTransaction(): Promise<boolean> {
      if (this.loading || this.purgingToken) {
        return false;
      }
      this.refreshUneditedDate();

      if (this.amountCents <= 0) {
        this.isError = true;
        this.statusMessage = "Please enter an amount";
        return false;
      }

      const trimmedCard = this.card.trim();
      if (!trimmedCard) {
        this.isError = true;
        this.statusMessage = "Please select or enter a card";
        return false;
      }

      const trimmedMerchant = this.merchant.trim();
      if (!trimmedMerchant) {
        this.isError = true;
        this.statusMessage = "Please select or enter a merchant";
        return false;
      }

      if (this.hasInvalidFxRateInput) {
        this.isError = true;
        this.statusMessage = "Please enter a valid positive FX rate or leave blank";
        return false;
      }

      this.loading = true;
      const submittedToken = this.token;
      const submittedPurgeGeneration = this.purgeGeneration;
      try {
        const isCredit = this.isNegative;
        const submittedCurrency = this.currency;
        const submittedAmountUnits = this.amountCents;
        const zeroDecimal = isZeroDecimalCurrency(submittedCurrency);
        const submittedAbsGross = zeroDecimal ? submittedAmountUnits : submittedAmountUnits / 100;
        const submittedGrossAmount = isCredit ? -submittedAbsGross : submittedAbsGross;
        const submittedReimbursement = 0.0;
        const submittedFxRate = isFxConvertedCurrency(submittedCurrency) ? this.fxRate : null;
        const formattedGross = zeroDecimal
          ? submittedAbsGross.toLocaleString("en-US")
          : submittedAbsGross.toFixed(2);
        const currencyPrefix =
          submittedCurrency === "USD"
            ? "$"
            : zeroDecimal
              ? `${submittedCurrency} `
              : `${submittedCurrency} $`;

        if (
          isFxConvertedCurrency(submittedCurrency) &&
          submittedFxRate !== null &&
          !this.fxCacheRefreshedWhileDirty
        ) {
          this.fxRates = { ...this.fxRates, [submittedCurrency]: submittedFxRate };
          this.persistFxRates();
        }

        const outboxItem: OutboxItem = {
          id:
            typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
              ? crypto.randomUUID()
              : `tx-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          date: this.date,
          card: trimmedCard,
          parent_bucket: this.parentBucket,
          subcategory: this.subcategory,
          merchant: trimmedMerchant,
          gross_amount: submittedGrossAmount,
          reimbursement: submittedReimbursement,
          currency: submittedCurrency,
          fx_rate: submittedFxRate,
          created_at: new Date().toISOString(),
        };

        // 1. Optimistic write to IndexedDB outbox
        await saveOutboxItem(outboxItem);
        this.outboxCount = await getOutboxCount();
        this.pendingTransactions = [
          {
            id: outboxItem.id,
            card: outboxItem.card,
            date: outboxItem.date,
            created_at: outboxItem.created_at,
          },
          ...this.pendingTransactions.filter((t) => t.id !== outboxItem.id),
        ];

        // 2. 0ms UI reset
        if (isCredit) {
          this.statusMessage = `Saved credit of ${currencyPrefix}${formattedGross} at ${trimmedMerchant}`;
        } else {
          this.statusMessage = `Saved ${currencyPrefix}${formattedGross} at ${trimmedMerchant}`;
        }
        this.isError = false;
        this.amountCents = 0;
        this.isNegative = false;
        this.fxRateDirty = false;
        this.fxCacheRefreshedWhileDirty = false;
        this.syncFxRateInputFromCache();
        this.categoryManuallySelected = false;
        this.cardManuallySelected = false;
        this.merchantInferenceRequested = false;
        this.resetDateToToday();
        this.closeMerchantSuggestions();

        // A clear that finished during the outbox write must not refill account caches.
        // Token text is not enough: a clear can save another empty token.
        const accountStillCurrent =
          this.token === submittedToken &&
          this.purgeGeneration === submittedPurgeGeneration &&
          !this.purgingToken;
        if (accountStillCurrent && !this.allMerchants.includes(trimmedMerchant)) {
          this.allMerchants.push(trimmedMerchant);
          this.persistMerchants();
        }

        this.inferredCategoryBaseline = undefined;
        this.inferredCardBaseline = undefined;
        this.parentBucket = "Guilt-Free";
        this.subcategory = BUCKET_SUBCATEGORIES["Guilt-Free"][0];
        this.isCustomMerchant = false;
        this.merchantUserSelected = false;
        this.merchant = "";
        this.customMerchantInput = "";

        if (accountStillCurrent) {
          const nextCards = this.cards.includes(trimmedCard)
            ? [...this.cards]
            : [trimmedCard, ...this.cards];
          this.cards = sortCards(
            nextCards,
            getUsageTransactions(
              this.pendingTransactions,
              this.recentTransactions,
              this.cardHistoryTransactions,
            ),
          );
          this.persistCards();
          this.isCustomCard = false;
          this.autoCustomCard = false;
          this.customCardInput = "";
          this.card = this.cards[0] || "";
        }

        // Local acceptance is complete; network work must not lock the next entry.
        this.loading = false;
        void this.syncPendingOutbox().catch((error: unknown) => {
          this.syncError = error instanceof Error ? error.message : "Unable to sync transactions.";
        });
        return true;
      } finally {
        this.loading = false;
      }
    },
  };
}
