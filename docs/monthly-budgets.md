# Monthly category budget targets

Migration `0006_monthly_budgets_schema.sql` creates `monthly_budgets` without
inserting any financial targets or changing existing transactions. Apply it through
the existing D1 migration workflow. It can also be applied to an empty SQLite
schema because it has no dependencies on other tables.

Each target has a stable `id`, a calendar month in `YYYY-MM` format, a
`parent_bucket`, a `subcategory`, and a nonnegative finite `target_amount`.
Zero is a valid explicit target. The combination of month, bucket, and subcategory
is unique, so a category can have different targets in different months, and the
same subcategory name can belong to different buckets. The unique index begins
with `year_month` to support a monthly target lookup. `created_at` defaults to the
insertion timestamp.

The table follows the current single-user budgeting scope in issue #104. It does
not provide tenant isolation. Before enabling budgets for multiple users, add a
user association and include it in the uniqueness and query contracts.

## Analysis response pacing

`GET /api/analysis/monthly` reports the USD daily allowance as
`guilt_free_pacing.daily_burn_rate`: remaining Guilt-Free target divided by the
inclusive UTC days remaining, rounded to cents. Elapsed months return `null`
rather than dividing by zero. This is an allowance, not historical daily spend;
an overspent target yields a negative value. Analysis remains single-user and
does not provide tenant isolation.

## Local example targets

`seeds/monthly_budgets_demo.sql` is an optional local fixture with deterministic
IDs and a fixed January 2000 month. It provides one zero-value placeholder for
each of the four CSP analysis buckets: `Fixed Costs`, `Savings`, `Investments`,
and `Guilt-Free`. These are examples, not actual budgets or spending advice.
Rerunning the fixture leaves existing targets unchanged.

After applying migrations to the local database, load the fixture explicitly:

```sh
pnpm wrangler d1 migrations apply budget-db --local
pnpm wrangler d1 execute budget-db --local --file=seeds/monthly_budgets_demo.sql
```

Never run the demo seed against production. No deployment workflow or migration
loads it. To configure real budgets, choose the intended month and category
amounts explicitly; do not copy zero-value demo rows into an active month.

## Contracts for downstream analysis

- Targets use USD reporting amounts. This table has no currency dimension.
  Transactions keep the currency they were entered in: `USD`, `CAD`, `TWD`,
  `HKD`, or `VND`. Monthly and category queries count `USD` rows as entered.
  `CAD`, `TWD`, `HKD`, and `VND` count only when `fx_rate` is present. `fx_rate`
  is USD per 1 native unit. A `CAD`, `TWD`, `HKD`, or `VND` row with a null
  `fx_rate` stays excluded. `USD` rows count as entered and store a null rate.
  Analysis does not
  add raw native amounts into the USD totals. See
  `queries/aggregate_monthly_buckets.sql` and
  `queries/aggregate_category_breakdown.sql` for the monthly and category
  analysis endpoints. The transactions response's `month_summary` uses
  `queries/select_month_summary.sql`, which also excludes Income.
  All three queries exclude the Property bucket.
  Longitudinal windows remain #264.
  Checking and e-Transfer rails remain #63. Excluding the Property bucket is
  not the same as converting CAD, and a CAD row with a null `fx_rate` stays out.
- `src/config/budget-profile.ts` defines the four-bucket analysis profile, derived
  from intake. `toAnalysisCategory` maps `Savings -> Investments` transactions to
  `Investments -> Investments` without mutating stored rows. Other recognized
  spending categories retain their pair; Income and unknown categories return
  `null` and must be excluded or surfaced separately by analysis callers.
- Writers must call `isMonthlyBudgetTarget` before persisting real targets. It
  requires an analysis bucket/subcategory pair, an exact `YYYY-MM` month (01–12),
  and a finite nonnegative numeric USD `target_amount`. It rejects the intake
  alias `Savings -> Investments`; targets use `Investments -> Investments` so
  investments cannot have two target identities. SQL strings remain unconstrained
  for historical compatibility; this helper does not install API validation.
- `CSP_BENCHMARKS` supplies percentage ranges of net take-home pay: Fixed Costs
  50–60%, Investments 10% or more, Savings 5–10%, and Guilt-Free 20–35%.
  These are reference metadata, not actual configured budgets, and must not be
  inserted as dollar targets. `CATEGORY_CARD_PREFERENCES` has one entry per
  analysis category with `preferred_card: null` (no hint). Callers must supply
  the owner's actual preferences rather than assume a wallet.

```ts
import { isMonthlyBudgetTarget, toAnalysisCategory } from "../src/config/budget-profile.ts";

const category = toAnalysisCategory({ parent_bucket: "Savings", subcategory: "Investments" });
// category: { parent_bucket: "Investments", subcategory: "Investments" }
const target = { year_month: "2026-11", ...category, target_amount: 250 };
if (!isMonthlyBudgetTarget(target)) throw new Error("Invalid monthly budget target");
// Persist target with an application-generated ID through a parameterized writer.
```

- This schema does not add a budget CRUD API, alerts, or UI. Shipped monthly and
  category aggregation is `GET /api/analysis/monthly` and
  `GET /api/analysis/categories` (closed #42), including the Guilt-Free pacing
  described above. Those handlers count `USD` as entered and convert `CAD`,
  `TWD`, `HKD`, and `VND` only when `fx_rate` is present. They exclude the
  Property bucket. Longitudinal windows and anomaly flags remain #264.
  Home Overview remains #44,
  and alerting remains #36.
