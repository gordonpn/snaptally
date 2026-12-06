# SnapTally Budgeting Methodology and Category Taxonomy

This document formalizes the budgeting framework, canonical parent buckets, subcategories, sinking fund workflows, and expense classification rules used across SnapTally.

---

## 1. Budgeting Framework: Conscious Spending Plan

SnapTally uses a budgeting framework inspired by Ramit Sethi's **Conscious Spending Plan (CSP)**. Rather than tracking hundreds of micro-budgets or restrictive itemized caps, income and expenses are grouped into four high-level buckets with benchmark percentage allocations based on net (after-tax) take-home pay:

| Bucket | Target Allocation | Description |
| :--- | :--- | :--- |
| **Fixed Costs** | 50% to 60% | Non-negotiable essentials, rent, utilities, groceries, transit, debt minimums, and core subscriptions. |
| **Investments** | 10%+ | Long-term wealth accumulation: retirement accounts (Roth IRA, 401k match), index funds, and brokerage deposits. |
| **Savings Goals** | 5% to 10% | Dedicated sinking funds for predictable future large expenditures (vacations, emergency reserve, annual bills). |
| **Guilt-Free Spending** | 20% to 35% | Discretionary day-to-day spending for lifestyle, hobbies, dining out, drinks, and impulse purchases. |

---

## 2. Canonical Category Taxonomy

> **Implementation status:** The transaction fields and calculations below describe the target budgeting model. In the initial baseline schema, transactions use a single free-form `category`. The expanded transaction schema adds `parent_bucket`, `subcategory`, `gross_amount`, `reimbursement`, and `net_spend`.

The target transaction model requires a `parent_bucket` and a `subcategory`. The canonical structure is defined below:

### 2.1. Fixed Costs (Parent Bucket: `Fixed Costs`)
Expenses necessary to live and work. These are generally predictable monthly commitments:

- `Rent`: Housing payments, lease commitments, and rent.
- `Utilities`: Electric, gas, water, trash, and home internet.
- `Groceries`: Supermarket food, household essentials, and cleaning supplies (distinct from restaurant dining).
- `Subscriptions`: Recurring software, digital tools, or ongoing services.
- `Transit`: Commuting expenses, subway/train passes, rideshare, fuel, vehicle insurance, registration, and routine maintenance.
- `Healthcare`: Mental health therapy sessions, medical copays, dental care, prescriptions, and out-of-pocket health essentials.
- `Fitness`: Climbing gym memberships, day passes, routine gym dues, and physical fitness training.

### 2.2. Savings Goals / Sinking Funds (Parent Bucket: `Savings`)
Allocations toward future known expenses or emergency protection:

- `Emergency Fund`: Contributions to liquid high-yield savings to maintain a safety net.
- `Investments`: Wealth accumulation transfers into index funds, brokerage, or retirement accounts.
- `Travel Fund`: Sinking fund dedicated to flights, lodging, and planned vacations.

### 2.3. Guilt-Free Spending (Parent Bucket: `Guilt-Free`)
Discretionary lifestyle purchases that can be spent freely without anxiety once the other buckets are funded:

- `Dining`: Sit-down restaurants, social dinners, and full-service meals.
- `Takeout`: Fast casual, takeout pickup, and food delivery apps (Chipotle, Shake Shack, McDonald's, Uber Eats).
- `Coffee & Snacks`: Coffee shops, cafes, bakeries, ice cream (Berryline), bubble tea, and quick snacks.
- `Bars`: Drinks, pubs, lounges, and nightlife.
- `Shopping`: Clothing, electronics, gear, home decor, and personal items.
- `Entertainment`: Concerts, movies, sporting events, and recreational activities.

### 2.4. Income (Parent Bucket: `Income`)
Cash inflows and payroll deposits representing top-of-funnel cash velocity:

- `Salary`: Regular payroll direct deposits and primary employment compensation.
- `Other`: Standalone non-salary inflows that do not repay an expense already tracked in SnapTally, such as an allowance or subsidy for an untracked purchase.

Refunds and repayments for tracked expenses are recorded as credits in the original expense category, not as income.

---

## 3. Sinking Funds versus Monthly Discretionary Spend

A critical source of budget distortion is confusing **sinking fund drawdowns** with **monthly discretionary cash flow**.

### 3.1. Sinking Fund Mechanism
A sinking fund is an accrual reserve:
1. **Accumulation (Inflow):** You save a fixed dollar amount each month into high-yield savings (e.g. $400/month into `Travel Fund`). This counts toward your monthly 5% to 10% Savings target.
2. **Drawdown (Outflow):** When booking a $1,200 flight, that expenditure draws down against the accumulated $2,400 Travel Fund reserve.
3. **Budget Impact:** Sinking fund disbursements must **not** count against that month's Guilt-Free spending allowance. In downstream analysis, sinking fund expenses are evaluated against the specific fund balance, not the 20% to 35% monthly discretionary pool.

### 3.2. Categorizing Travel Spending
Travel expenses follow three distinct rules based on context:

1. **Major Vacation Bookings (Sinking Fund):**
   - Flights, hotels, long-term Airbnbs, train tours, and rental cars booked for a planned holiday.
   - **Parent Bucket:** `Savings`
   - **Subcategory:** `Travel Fund`
   - **Accounting Treatment:** Deducted from the cumulative Travel Fund balance.

2. **Spontaneous Leisure and Day Trips (Discretionary Cash Flow):**
   - Impromptu day trips, weekend road trips, or dining while on vacation paid directly from that month's paycheck.
   - **Parent Bucket:** `Guilt-Free`
   - **Subcategory:** `Travel`, `Dining`, `Entertainment`, or `Shopping`.
   - **Accounting Treatment:** Counts against the active month's Guilt-Free spending ceiling.

3. **Daily Commuting and Transit (Fixed Cost):**
   - Subway passes, bus fares, commuter rail, daily highway tolls, gas, and parking for work.
   - **Parent Bucket:** `Fixed Costs`
   - **Subcategory:** `Transit`
   - **Accounting Treatment:** Evaluated as part of non-negotiable living expenses.

---

## 4. Handling Reimbursements, Credits, and Split Expenses

Refunds and repayments for tracked expenses are recorded as negative expense transactions (`gross_amount < 0`) in the original expense category. The stored `reimbursement` field and `net_spend = gross_amount - reimbursement` contract remain available for existing split and offset records; new intake credits use the plus/minus (`±`) toggle.

1. **Two-Step Reimbursement Workflow (Real-World Cash Flow):**
   - At point of sale, log the full purchase on your card (e.g., $120.00 to `Guilt-Free -> Dining`).
   - When your friend sends their share later (e.g., $60.00 via peer-to-peer transfer), log a credit of -$60.00 to the same category using the plus/minus (`±`) toggle button on the intake keypad.
   - **Monthly Aggregation:** Downstream aggregation computes $\sum \text{net\_spend} = \$120.00 + (-\$60.00) = \$60.00$, accurately reflecting your true out-of-pocket dining spend without needing inline split math or secondary drawers.

2. **Corporate / Reimbursable Work Travel:**
   - Log the initial expense when booked (e.g., $450.00 to `Fixed Costs -> Transit`).
   - When your employer pays you back, log the -$450.00 credit to `Fixed Costs -> Transit`.
   - **Net Impact:** Neutral ($0.00 impact on monthly budget metrics).

3. **Rewards Optimization and Auditing Treatment:**
   - Negative gross transactions (`gross_amount < 0`) represent returns or cash reimbursements. They are excluded from forward-looking payment routing optimization, which evaluates only positive outgoing expenditures.
   - For retrospective rewards auditing, reverse points only for merchant returns when the issuer reverses them. Cash reimbursement credits reduce net spend but do not reverse points earned on the original card charge. Do not apply negative multipliers to card routing scores.

4. **Expense Repayments Are Not Income:**
   - When an expense was already logged in SnapTally (such as a $120 dinner or $450 flight), record the repayment as a credit in that same expense category to reduce net spend.
   - Do not classify the repayment as `Income -> Other` just because cash arrived. Use `Income -> Other` only for standalone inflows that do not repay a tracked expense.

---

## 5. Analysis Metrics and Calculations

With the dual-scope expansion into both intake and analysis, SnapTally computes the following monthly metrics:

1. **Monthly Bucket Totals:**
   $$\text{Bucket Spend} = \sum_{\text{bucket}} \text{net\_spend}$$
2. **Pacing and Burn Rate:**
   $$\text{Guilt-Free Daily Allowance} = \frac{\text{Monthly Target} - \text{Current Net Spend}}{\text{Days Remaining in Month}}$$
3. **Sinking Fund Balance Tracking:**
   $$\text{Current Fund Reserve} = \text{Initial Balance} + \sum \text{Allocations} - \sum \text{Drawdowns}$$
4. **Income Allocation Comparison:**
   Calculates actual spend percentages against the Conscious Spending Plan benchmarks (50-60% Fixed, 10%+ Investments, 5-10% Savings, 20-35% Guilt-Free).
5. **Rewards Leakage and Modular Intelligence:**
   Calculates credit card multiplier routing efficiency in deterministic code, and dispatches structured anomaly summaries to the modular intelligence engine. See [docs/analytics.md](analytics.md) for complete mathematical contracts and inference schemas.

---

## 6. Credit Card Multiplier and Payment Routing Matrix

> **Illustrative, unimplemented proposal:** This six-bucket matrix is not the
> active taxonomy or a planned expansion in issue #41. The implemented contract
> remains the [four-bucket analysis profile](monthly-budgets.md#contracts-for-downstream-analysis).
> Card names and rewards below are examples, not the owner's wallet or application
> defaults. Shared category preferences start at `null` (no routing hint).

| Category Bucket | Subcategory | Target Card / Payment Method | Reward Optimization |
| :--- | :--- | :--- | :--- |
| **Fixed Essentials** | Rent & Housing | Checking ACH | Zero fee |
| | Core Utilities | Fidelity Rewards Visa | 2% cash back |
| | Transit & Commute | Fidelity Rewards Visa | 2% cash back (reserve Amex Gold for 3x flights) |
| | Phone & Internet (Net) | Fidelity Rewards Visa | 2% cash back after employer subsidy |
| **Variable Essentials** | Groceries & Supermarkets | American Express Gold Card | 4x points (Star Market, H Mart, Trader Joe's) |
| | Household & Personal Care | Fidelity Rewards Visa | 2% cash back |
| **Guilt-Free Living** | Restaurants & Dining | American Express Gold Card | 4x points (sit-down dining, social outings) |
| | Fast Casual & Takeout | American Express Gold Card | 4x points (DoorDash, Grubhub, pickup) |
| | Cafes & Bakeries | American Express Gold Card | 4x points (espresso, bakeries, coffee beans) |
| | Entertainment & Recreation | Capital One Savor | 3% to 4% cash back on eligible entertainment ticket purchases |
| | Climbing & Fitness | Fidelity Rewards Visa | 2% cash back (gym dues and gear typically code as 1% on Savor) |
| | Personal Hobbies & Tech | PayPal Cashback Mastercard | 3% cash back when paying via PayPal checkout |
| **Debt Service** | CAD Family Loan Interest | Wise / Checking ACH | Low-fee FX remittance (monthly interest-only) |
| **Sinking Funds** | Travel & Escapes | American Express Gold / Wealthsimple VIP | Point transfers, no foreign transaction fees |
| | Annual Subscriptions | Fidelity Rewards Visa | 2% cash back |
| **Long-Term Wealth** | Post-Tax Brokerage | Fidelity Brokerage | Direct index investing (VOO / VTI) |

---

## 7. Food Segregation and Basket Item Splitting

Broad category logging creates blind spots in spending analysis. SnapTally adopts two principles for detailed category tracking:

### 7.1 Food Segregation
Food expenditures must not be lumped into a single generic "Food" bucket. Home groceries are strictly separated from dining out, convenience takeout, and cafes:
1. `Fixed Costs -> Groceries`: Essential weekly home nutrition (Star Market, H Mart, Trader Joe's).
2. `Guilt-Free -> Dining`: Sit-down dinners, social gatherings, and full-service meals.
3. `Guilt-Free -> Takeout`: Fast casual, delivery apps (Uber Eats, DoorDash), convenience delivery premiums, and quick pickup.
4. `Guilt-Free -> Coffee & Snacks`: Daily coffee runs, bakeries, cafes, ice cream, bubble tea, and casual treats.

This segregation clarifies whether a high food month was driven by grocery inflation or convenience delivery premiums.

### 7.2 Basket Item Splitting (Multi-Category Retailers)
Purchases at retailers like Amazon or Target often span multiple economic categories on a single receipt (for example, a $120 Amazon order containing $40 of household cleaning supplies and $80 of climbing or homelab gear). In accordance with Issue #62, purchases can be recorded as separate, unlinked entries sharing the same date and card:
- Entry A: $40.00 -> `Variable Essentials -> Household & Personal Care`
- Entry B: $80.00 -> `Guilt-Free Living -> Personal Hobbies & Tech`

---

## 8. Income Normalization and Pre-Tax Wealth Velocity

### 8.1 Biweekly 2-Check Baseline and the 3rd Paycheck Windfall
Biweekly payroll can produce 26 or 27 paychecks in a calendar year, depending on the employer payroll schedule (which can result in two or three 3-paycheck months):
- **Baseline Budget**: All monthly targets are modeled against the standard **2-check baseline** net take-home pay.
- **The 3rd Paycheck Rule**: Paychecks beyond the two-check monthly baseline are never absorbed into recurring monthly lifestyle spending. Treat them as automatic lump-sum allocations directly into sinking funds (e.g. Travel, Emergency Buffer) or post-tax brokerage, based on the employer calendar-year payroll schedule.
- **Social Security Withholding Cap**: In late-year months when the Social Security tax cap is reached and net take-home rises due to the cessation of OASDI withholding, the surplus difference is routed into sinking funds rather than inflating monthly lifestyle budgets.

### 8.2 Pre-Tax Wealth Velocity Banner
Traditional budgeting applications look only at post-tax checking accounts, creating the false impression that wealth velocity is lagging. SnapTally tracks automated payroll deductions alongside liquid investments:
- Traditional 401(k): Automated pre-tax retirement contributions.
- Health Savings Account (HSA): Automated pre-tax healthcare savings.
- Post-Tax Brokerage Surplus: Automated monthly taxable brokerage contributions.
- **Durable Wealth Velocity**: Combining automated payroll investments with taxable brokerage yields steady balance sheet growth.
- **Total Capital Allocations**: Sinking fund cash reserves (earmarked for deferred expenditures like travel and annual bills), combined with durable wealth velocity, reflect total non-lifestyle capital allocations.

---

## 9. Cross-Border Property and CAD Ring-Fencing

SnapTally plans to separate US domestic living cash flow from Canadian property and CAD flows. Analysis excludes the Property bucket from USD totals (#297). Dedicated Checking and e-Transfer payment rails are not yet implemented:

- **Planned Direction (`#63`)**: Introduce non-card `Checking` and `e-Transfer` payment rails alongside a ring-fenced `Property / CAD` category so Canadian mortgage, rent, taxes, and maintenance stay excluded from US lifestyle pacing.
- **Retired Legacy Models**: The earlier spreadsheet-era family-loan interest-only ledger, multi-unit duplex operating-deduction breakdown, and `=GOOGLEFINANCE("CURRENCY:CADUSD")` conversion model were retired rather than scheduled for schema implementation.
- **Rated foreign cash**: Intake accepts `USD`, `CAD`, `TWD`, `HKD`, and `VND`. Native `TWD`, `HKD`, and `VND` cash shipped in #283, which closed #215. Monthly and category analysis counts `USD` rows as entered. `CAD`, `TWD`, `HKD`, and `VND` count only when `fx_rate` is present (USD per 1 native unit, #297). A `CAD`, `TWD`, `HKD`, or `VND` row with a null `fx_rate` stays excluded. `USD` rows count as entered and store a null rate. Analysis does not add raw native amounts into the USD totals. Unedited purchase dates refresh on visibility, reconnect, and submit (#293, which closed #216). Trip tags (#224) and the store strip (#225) are still open. Longitudinal analysis windows are #264.
