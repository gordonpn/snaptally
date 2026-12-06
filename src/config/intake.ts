export const BUCKET_SUBCATEGORIES = {
  "Guilt-Free": ["Dining", "Takeout", "Coffee & Snacks", "Bars", "Shopping", "Entertainment"],
  "Fixed Costs": [
    "Rent",
    "Utilities",
    "Groceries",
    "Subscriptions",
    "Transit",
    "Healthcare",
    "Fitness",
  ],
  Savings: ["Emergency Fund", "Investments", "Travel Fund"],
  Income: ["Salary", "Other"],
} as const;

export type ParentBucket = keyof typeof BUCKET_SUBCATEGORIES;
export type Subcategory = (typeof BUCKET_SUBCATEGORIES)[ParentBucket][number];

export const SUPPORTED_CURRENCIES = ["USD", "CAD", "TWD", "HKD", "VND"] as const;
export type TransactionCurrency = (typeof SUPPORTED_CURRENCIES)[number];

export const FX_CONVERTED_CURRENCIES = ["CAD", "TWD", "HKD", "VND"] as const;
export type FxCurrency = (typeof FX_CONVERTED_CURRENCIES)[number];

export interface CurrencyConfig {
  readonly code: TransactionCurrency;
  readonly decimals: 0 | 2;
  readonly keypadMaxUnits: number;
  readonly apiMaxAmount: number;
  readonly fxConverted: boolean;
}

export const TWO_DECIMAL_API_MAX_AMOUNT = 1_000_000;
export const TWO_DECIMAL_KEYPAD_MAX_CENTS = 10_000_000;
export const ZERO_DECIMAL_MAX_AMOUNT = 100_000_000;

export const CURRENCY_CONFIG: Readonly<Record<TransactionCurrency, CurrencyConfig>> = {
  USD: {
    code: "USD",
    decimals: 2,
    keypadMaxUnits: TWO_DECIMAL_KEYPAD_MAX_CENTS,
    apiMaxAmount: TWO_DECIMAL_API_MAX_AMOUNT,
    fxConverted: false,
  },
  CAD: {
    code: "CAD",
    decimals: 2,
    keypadMaxUnits: TWO_DECIMAL_KEYPAD_MAX_CENTS,
    apiMaxAmount: TWO_DECIMAL_API_MAX_AMOUNT,
    fxConverted: true,
  },
  TWD: {
    code: "TWD",
    decimals: 0,
    keypadMaxUnits: ZERO_DECIMAL_MAX_AMOUNT,
    apiMaxAmount: ZERO_DECIMAL_MAX_AMOUNT,
    fxConverted: true,
  },
  HKD: {
    code: "HKD",
    decimals: 2,
    keypadMaxUnits: TWO_DECIMAL_KEYPAD_MAX_CENTS,
    apiMaxAmount: TWO_DECIMAL_API_MAX_AMOUNT,
    fxConverted: true,
  },
  VND: {
    code: "VND",
    decimals: 0,
    keypadMaxUnits: ZERO_DECIMAL_MAX_AMOUNT,
    apiMaxAmount: ZERO_DECIMAL_MAX_AMOUNT,
    fxConverted: true,
  },
};

/** Returns true when value is one of the supported transaction currency codes. */
export function isSupportedCurrency(value: string): value is TransactionCurrency {
  return Object.hasOwn(CURRENCY_CONFIG, value);
}

/** Returns true when the currency uses a persisted fx_rate for USD reporting. */
export function isFxConvertedCurrency(currency: TransactionCurrency): currency is FxCurrency {
  return CURRENCY_CONFIG[currency].fxConverted;
}

/** Returns true when the currency uses integer major-unit entry with no decimal shift. */
export function isZeroDecimalCurrency(currency: TransactionCurrency): boolean {
  return CURRENCY_CONFIG[currency].decimals === 0;
}

/** Returns the maximum absolute API gross/reimbursement amount for a currency. */
export function getCurrencyMaxAmount(currency: TransactionCurrency): number {
  return CURRENCY_CONFIG[currency].apiMaxAmount;
}

/** Returns the maximum keypad raw unit count for a currency. */
export function getCurrencyKeypadMaxUnits(currency: TransactionCurrency): number {
  return CURRENCY_CONFIG[currency].keypadMaxUnits;
}

/**
 * One double ULP. It lifts a binary value that landed just below a half-cent tie.
 * A larger relative nudge, such as 1e-12, also moves values that are truly below the tie.
 */
const HALF_AWAY_RELATIVE_ULP = Number.EPSILON;

/** Rounds a finite number half away from zero to the given decimal places without -0. */
export function roundHalfAwayFromZero(value: number, decimals = 2): number {
  if (!Number.isFinite(value)) {
    throw new RangeError("Value must be finite");
  }
  const sign = value < 0 ? -1 : 1;
  const factor = 10 ** decimals;
  const rounded =
    (sign * Math.round(Math.abs(value) * factor * (1 + HALF_AWAY_RELATIVE_ULP))) / factor;
  if (!Number.isFinite(rounded)) {
    throw new RangeError("Value must be finite");
  }
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** Reports whether amount * fxRate stays finite through the same cent-scale used for rounding. */
export function fxProductIsFinite(amount: number, fxRate: number): boolean {
  if (!Number.isFinite(amount) || !Number.isFinite(fxRate)) {
    return false;
  }
  const converted = amount * fxRate;
  const scaled = Math.abs(converted) * 100 * (1 + HALF_AWAY_RELATIVE_ULP);
  return Number.isFinite(converted) && Number.isFinite(scaled);
}

/** Converts a native amount to USD using fx_rate, returning null for unconverted or unrated rows. */
export function convertToUsd(
  amount: number,
  currency: TransactionCurrency,
  fxRate: number | null | undefined,
): number | null {
  if (!Number.isFinite(amount)) {
    return null;
  }
  if (currency === "USD") {
    return roundHalfAwayFromZero(amount, 2);
  }
  if (!isFxConvertedCurrency(currency)) {
    return null;
  }
  if (typeof fxRate !== "number" || !Number.isFinite(fxRate) || fxRate <= 0) {
    return null;
  }
  return roundHalfAwayFromZero(amount * fxRate, 2);
}

/**
 * Formats a stored activity amount in its own currency.
 * USD keeps the bare dollar sign. Other currencies keep their code.
 * Zero-decimal currencies do not use a dollar sign or cent places.
 */
export function formatStoredAmount(
  amount: number,
  currency: string | null | undefined,
  incomePositive = false,
): string {
  const upper = typeof currency === "string" ? currency.trim().toUpperCase() : "";
  const resolved = isSupportedCurrency(upper) ? upper : null;
  const zeroDecimal = resolved !== null && isZeroDecimalCurrency(resolved);
  const digits = zeroDecimal ? Math.abs(amount).toFixed(0) : Math.abs(amount).toFixed(2);
  const sign = amount < 0 ? "-" : incomePositive && amount > 0 ? "+" : "";
  if (resolved === null) {
    const label = upper.length > 0 ? upper : "USD";
    return label === "USD" ? `${sign}$${digits}` : `${label} ${sign}${digits}`;
  }
  if (resolved === "USD") {
    return `${sign}$${digits}`;
  }
  if (zeroDecimal) {
    return `${resolved} ${sign}${digits}`;
  }
  return `${resolved} ${sign}$${digits}`;
}

export const DEFAULT_FREQUENT_MERCHANTS: readonly string[] = [
  "Amazon Cafeteria",
  "Amazon",
  "Star Market",
  "Stop & Shop",
  "Parking",
  "Trader Joe's",
  "McDonald's",
  "Shaw's",
  "Greco",
  "Dig",
  "Gas",
  "Shake Shack",
  "Chipotle",
  "J Pace",
  "Yoki Express",
  "Uniqlo",
  "Bloc Shop",
  "CVS",
  "Berryline",
  "Marshall's",
];
