# SnapTally Operational Runbook

This runbook documents the step-by-step procedures for provisioning, deploying, verifying, and maintaining SnapTally in production on Cloudflare Pages and Cloudflare D1.

---

## 1. Architecture Overview

SnapTally operates as a serverless edge application on Cloudflare:

- **Frontend Host**: Cloudflare Pages serving pre-rendered static assets from `./dist` (Astro static output, Tailwind CSS, DaisyUI, Alpine.js).
- **Edge Compute**: Cloudflare Pages Functions running on `workerd` isolates in `./functions/api/`.
- **Database**: Cloudflare D1 (serverless SQLite) bound to Pages Functions under the environment variable `DB`.
- **Authentication**: Pre-shared Bearer token stored in the client and validated against the secret environment variable `API_BEARER_TOKEN`.

See [API security](API-SECURITY.md) for validation bounds, per-client rate limits,
preview migration requirements, and fail-closed recovery. Schema-changing PRs
validate migrations in a fresh local database and skip shared-database previews
until merge; only main pushes apply remote preview migrations.

---

## 2. Prerequisites

Before running deployment commands, ensure the following prerequisites are met:

1. **Toolchain**:
   - Install [mise](https://mise.jdx.dev/getting-started.html), review the repository
     `.mise.toml`, and run `mise trust` followed by `mise install`.
   - Run `mise exec -- bash scripts/verify-toolchain.sh` (or `just toolchain-verify`).
   - Activate mise in your shell or prefix commands with `mise exec --`, then run
     `pnpm install --frozen-lockfile` for project tools including Wrangler.
   - See [toolchain onboarding](toolchain.md) for exact pins and upgrade guidance.
2. **Cloudflare Authentication**:
   Verify that Wrangler is authenticated against your Cloudflare account:
   ```bash
   pnpm wrangler whoami
   ```
   If not logged in, authenticate via:
   ```bash
   pnpm wrangler login
   ```
   Note your Cloudflare `Account ID` from the command output.

---

For synthetic local fixtures, safe resets, and SQL checks, see
[Local development database](local-database.md).

## 3. Remote Database Provisioning (Cloudflare D1)

SnapTally requires a production Cloudflare D1 database named `budget-db`.

### 3.1 Create Remote D1 Database

Execute the following command to create the remote database:

```bash
pnpm wrangler d1 create budget-db
```

Output example:
```text
Created database 'budget-db' with ID 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'
```

### 3.2 Update Project Configuration

Copy the returned `database_id` into [wrangler.jsonc](../wrangler.jsonc), replacing the dummy placeholder:

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "snaptally",
  "pages_build_output_dir": "./dist",
  "compatibility_date": "2026-09-01",
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "budget-db",
      "database_id": "YOUR_ACTUAL_DATABASE_ID_HERE",
      "migrations_dir": "migrations"
    }
  ],
  "env": {
    "preview": {
      "d1_databases": [
        {
          "binding": "DB",
          "database_name": "budget-db-preview",
          "database_id": "YOUR_PREVIEW_DATABASE_ID_HERE",
          "migrations_dir": "migrations"
        }
      ]
    }
  }
}
```

### 3.3 Apply Migrations to Production D1

Apply the database schema migrations sequentially to the remote database:

```bash
pnpm wrangler d1 migrations apply budget-db --remote
```

Confirm that all migrations (`0000_init.sql`, `0001_expanded_schema.sql`, and `0002_multi_tenant_schema.sql`) report successful execution.

### 3.4 Verify Remote Schema and Seed Data

Verify that the `users`, `user_tokens`, and `transactions` tables exist, and that the default user was seeded:

```bash
pnpm wrangler d1 execute budget-db --remote --command "SELECT * FROM users;"
```

Expected output:
```text
┌─────────────┬──────────────┬─────────────────────┐
│ id          │ name         │ created_at          │
├─────────────┼──────────────┼─────────────────────┤
│ usr_default │ Default User │ 2026-10-01 00:00:00 │
└─────────────┴──────────────┴─────────────────────┘
```

---

## 4. Cloudflare Pages Setup and Configuration

### 4.1 Create Cloudflare Pages Project

Create the Pages project with `main` as the production branch:

```bash
pnpm wrangler pages project create snaptally --production-branch main
```

### 4.2 Configure Database Binding

Bind the production D1 database to the Pages project:

1. Open the [Cloudflare Dashboard](https://dash.cloudflare.com/).
2. Navigate to **Workers & Pages** > **snaptally** > **Settings** > **Functions**.
3. Under **D1 Database Bindings**, click **Add binding**:
   - Variable name: `DB`
   - D1 database: `budget-db`
4. Click **Save**.

### 4.3 Configure Production Secrets

Set the pre-shared secret token for API authorization:

```bash
pnpm wrangler pages secret put API_BEARER_TOKEN --project-name snaptally
```
When prompted, enter a secure, randomly generated alphanumeric token (minimum 32 characters).

### 4.4 Custom Subdomain Configuration (tally.gordon-pn.com)

SnapTally is served in production on the custom subdomain `https://tally.gordon-pn.com`.

#### 1. Add Custom Domain to Cloudflare Pages Project

The recommended method is via the Cloudflare Dashboard to avoid storing credentials in shell history or process arguments:

1. Navigate to **Workers & Pages** > **snaptally** > **Custom domains**.
2. Click **Set up a custom domain**.
3. Enter `tally.gordon-pn.com` and click **Continue**.

Alternatively, when provisioning via the Cloudflare API, supply the API token through standard input to curl config rather than command-line arguments to prevent credential exposure in shell history or process tables:

```bash
printf "header = \"Authorization: Bearer %s\"\n" "$CLOUDFLARE_API_TOKEN" | curl --config - \
  --request POST \
  "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/pages/projects/snaptally/domains" \
  --header "Content-Type: application/json" \
  --data '{"name": "tally.gordon-pn.com"}'
```

#### 2. Configure DNS CNAME Record

In the `gordon-pn.com` Cloudflare DNS zone, establish a proxied CNAME record pointing to the Pages project:

- **Type**: `CNAME`
- **Name**: `tally`
- **Target**: `snaptally-5wq.pages.dev`
- **Proxy Status**: Proxied (Orange cloud enabled)
- **TTL**: Auto

#### 3. SSL/TLS Provisioning and Always Use HTTPS Configuration

Cloudflare provisions an edge SSL/TLS certificate (Google Trust Services / Cloudflare Universal SSL) supporting TLS 1.3.

To prevent cleartext transmission of API bearer tokens over HTTP, explicitly enable **Always Use HTTPS** in Cloudflare zone settings:

1. In the Cloudflare Dashboard, open the `gordon-pn.com` zone.
2. Navigate to **SSL/TLS** > **Edge Certificates**.
3. Toggle **Always Use HTTPS** to **On**.

Alternatively, enable the setting via the Cloudflare API:

```bash
printf "header = \"Authorization: Bearer %s\"\n" "$CLOUDFLARE_API_TOKEN" | curl --config - \
  --request PATCH \
  "https://api.cloudflare.com/client/v4/zones/${CLOUDFLARE_ZONE_ID}/settings/always_use_https" \
  --header "Content-Type: application/json" \
  --data '{"value": "on"}'
```

Verify domain resolution, certificate negotiation, and HTTPS redirection:

```bash
# Verify DNS CNAME resolution to Cloudflare edge IPs
dig tally.gordon-pn.com +short

# Verify TLS negotiation and HTTP/2 response
curl -svo /dev/null https://tally.gordon-pn.com 2>&1 | grep -E "SSL connection|HTTP/"

# Verify HTTP to HTTPS redirect
curl -sI http://tally.gordon-pn.com | grep -E "HTTP/|location:"
```

#### 4. Client Origin Isolation and Migration Considerations

Browser storage mechanisms (`localStorage`, `IndexedDB`, and Service Worker cache) are strictly isolated by origin (`scheme://host:port`):

- **Offline Outbox**: Transactions queued in IndexedDB on the previous Pages origin (`https://snaptally-5wq.pages.dev`) cannot be accessed by `https://tally.gordon-pn.com`. Operators and users should ensure the app is online on the previous origin so all queued transactions synchronize before migrating. Before leaving that origin, copy both IndexedDB database `snaptally_db` stores `outbox` and `dead_letter_queue` and localStorage keys `snaptally_outbox_fallback` and `snaptally_dlq_fallback`, even when Sync Status is empty. A row saved while IndexedDB could not open stays in those keys after IndexedDB works again, and Sync Status does not show it. The Activity CSV download is only the D1 snapshot.
- **Client Authentication**: The `API_BEARER_TOKEN` stored in `localStorage` does not transfer across origins. When accessing `https://tally.gordon-pn.com` for the first time, open **Settings** (gear icon) and configure the API bearer token.
- **Old Origin Access**: If unsynced offline records remain on `https://snaptally-5wq.pages.dev`, users can navigate back to that origin to sync them.

---

## 5. Deployment Procedures

### 5.1 Manual Deployment via CLI

To build and deploy directly from your local terminal:

```bash
# 1. Build static assets
pnpm build

# 2. Deploy to Cloudflare Pages
pnpm wrangler pages deploy ./dist --project-name snaptally
```

The output will provide the production deployment URL (e.g. `https://snaptally-5wq.pages.dev`).

### 5.2 Automated CI/CD Deployment via GitHub Actions

To enable automated production deployments on merges to `main` and automated preview deployments with pull request comment links (for same-repository, non-Dependabot pull requests), configure a GitHub Actions deployment workflow.

#### Required Repository Secrets
In your GitHub repository settings under **Settings** > **Secrets and variables** > **Actions**, add:
- `CLOUDFLARE_API_TOKEN`: Cloudflare API token with `Account > Cloudflare Pages: Edit`, `Account > D1: Edit`, and `User > Memberships: Read` permissions.
- `CLOUDFLARE_ACCOUNT_ID`: Your Cloudflare Account ID.

#### Workflow Definition (`.github/workflows/deploy.yml`)
```yaml
name: deploy

on:
  push:
    branches:
      - main
  pull_request:
    types: [opened, synchronize, reopened]

concurrency:
  group: pages-${{ github.head_ref || github.ref_name }}
  cancel-in-progress: false

jobs:
  deploy:
    name: runner / deploy
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
      deployments: write
    if: |
      github.event_name == 'push' ||
      (github.event_name == 'pull_request' &&
       github.event.pull_request.head.repo.full_name == github.repository &&
       github.actor != 'dependabot[bot]')
    outputs:
      alias-url: ${{ steps.wrangler.outputs.pages-deployment-alias-url }}
      deployment-url: ${{ steps.wrangler.outputs.deployment-url }}
    steps:
      - name: Checkout repository
        uses: actions/checkout@v7
        with:
          persist-credentials: false

      - name: Check Cloudflare credentials
        id: check-credentials
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
        run: ./.github/scripts/check-cloudflare-credentials.sh

      - name: Setup pnpm
        if: steps.check-credentials.outputs.configured == 'true'
        uses: pnpm/action-setup@v4
        with:
          version: 12

      - name: Setup Node.js
        if: steps.check-credentials.outputs.configured == 'true'
        uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: pnpm

      - name: Install dependencies
        if: steps.check-credentials.outputs.configured == 'true'
        run: pnpm install --frozen-lockfile

      - name: Build static assets
        if: steps.check-credentials.outputs.configured == 'true'
        run: pnpm build

      - name: Deploy to Cloudflare Pages
        id: wrangler
        if: steps.check-credentials.outputs.configured == 'true'
        uses: cloudflare/wrangler-action@9acf94ace14e7dc412b076f2c5c20b8ce93c79cd # v3
        with:
          apiToken: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          accountId: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          command: pages deploy ./dist --project-name=snaptally --branch=${{ github.head_ref || github.ref_name }}
          gitHubToken: ${{ secrets.GITHUB_TOKEN }}

  preview-comment:
    name: runner / preview-comment
    needs: deploy
    if: github.event_name == 'pull_request' && (needs.deploy.outputs.deployment-url != '' || needs.deploy.outputs.alias-url != '')
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
      pull-requests: write
    steps:
      - name: Checkout repository
        uses: actions/checkout@v7
        with:
          persist-credentials: false

      - name: Comment preview URL on pull request
        uses: actions/github-script@v8
        env:
          ALIAS_URL: ${{ needs.deploy.outputs.alias-url }}
          DEPLOYMENT_URL: ${{ needs.deploy.outputs.deployment-url }}
        with:
          script: |
            const { default: commentPreview } = await import('${{ github.workspace }}/.github/scripts/comment-preview.js');
            await commentPreview({ github, context });
```

### 5.3 Continuous Integration and Code Coverage

Pull requests targeting `main` and commits to `main` trigger automated linting, typechecking, unit tests, code coverage analysis, integration tests, and static builds via `.github/workflows/ci.yml`.

#### Codecov Configuration and Secret
SnapTally uses Codecov to host visual coverage breakdowns and post line-by-line pull request diff analysis:

- Repository secret: `CODECOV_TOKEN` (configured under **Settings** > **Secrets and variables** > **Actions**). Obtain from the repository dashboard on [Codecov](https://app.codecov.io/).
- Workflow configuration: In `.github/workflows/ci.yml`, `codecov/codecov-action@v7` uploads `coverage/lcov.info` with `fail_ci_if_error: false` and falls back to OIDC when `CODECOV_TOKEN` is unset.
- Threshold configuration: [codecov.yml](../codecov.yml) enforces an 80% coverage threshold, alongside `--test-coverage-lines=90 --test-coverage-functions=90 --test-coverage-branches=85` in `package.json`.

---

## 6. Post-Deployment Smoke Tests

Execute the following checks against your live production domain (`https://tally.gordon-pn.com`):

### 6.1 Unauthorized Request Rejection
```bash
curl -i --http2 https://tally.gordon-pn.com/api/transactions
```
- **Expected Status**: `HTTP/2 401 Unauthorized` (or `HTTP/1.1 401 Unauthorized`)
- **Expected Payload**: `{"error":"Unauthorized"}`

### 6.2 Authenticated Query Verification
Verify that an authenticated read request succeeds:
```bash
curl -i --http2 -H "Authorization: Bearer <YOUR_SECRET_TOKEN>" \
  https://tally.gordon-pn.com/api/transactions?limit=1
```
- **Expected Status**: `HTTP/2 200 OK` (or `HTTP/1.1 200 OK`)
- **Expected Payload**: `{"transactions":[...]}` (empty array `[]` on an empty database or array of recent transaction objects)

### 6.3 Authenticated Transaction Insertion and Cleanup
Use an explicit identifier (`id: "smoke-test-tx-01"`) so repeated runs do not accumulate unindexed records, and remove the test record afterward to avoid polluting production data:

```bash
# 1. Insert synthetic smoke test record
curl -i --http2 -X POST https://tally.gordon-pn.com/api/transactions \
  -H "Authorization: Bearer <YOUR_SECRET_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "smoke-test-tx-01",
    "date": "2026-10-01",
    "card": "Amex Gold",
    "parent_bucket": "Guilt-Free",
    "subcategory": "Coffee",
    "merchant": "George Howell",
    "gross_amount": 4.50,
    "reimbursement": 0.00
  }'
```
- **Expected Status**: `HTTP/2 201 Created` (or `HTTP/1.1 201 Created`)
- **Expected Payload**: `{"ok":true,"id":"smoke-test-tx-01"}`

```bash
# 2. Clean up synthetic record from production database
pnpm wrangler d1 execute budget-db --remote \
  --command "DELETE FROM transactions WHERE id = 'smoke-test-tx-01';"
```

### 6.4 Client PWA Verification
1. Open `https://tally.gordon-pn.com` in Safari on iOS or Chrome on Android.
2. In Safari, tap Share > **Add to Home Screen**.
3. Launch SnapTally from the home screen (verify standalone full-screen presentation without browser URL bars).
4. Tap the **Settings** gear icon in the header.
5. Paste your configured `API_BEARER_TOKEN` and save (required due to origin isolation when migrating from `snaptally-5wq.pages.dev`).
6. Verify the status indicator turns green.
7. Enter a test transaction using the ATM keypad and tap **Save Expense**.
8. Open the **Recent Transactions** feed to confirm the record was persisted.

---

## 7. Diagnostics and Troubleshooting

### 7.1 Real-Time Function Log Streaming
Stream live execution logs from Cloudflare Pages Functions:
```bash
pnpm wrangler pages deployment tail --project-name snaptally
```

### 7.2 Database Backups and Export
To export the complete remote database schema and data:
```bash
pnpm wrangler d1 export budget-db --remote --output ./backup.sql
```

### 7.3 Applying Future Migrations
When adding new migrations in `migrations/`:
1. Test locally: `pnpm db:migrate:local`
2. Test automated unit tests: `pnpm test`
3. Apply to production:
   ```bash
   pnpm wrangler d1 migrations apply budget-db --remote
   ```

### 7.4 Common Failure Modes

| Symptom | Root Cause | Remediation |
| :--- | :--- | :--- |
| `HTTP 401 Unauthorized` | Missing or mismatched Bearer token | Verify client token matches `API_BEARER_TOKEN` in Pages secret settings. |
| `HTTP 500` on database calls | Missing `DB` binding | Ensure Cloudflare Pages Functions settings have `DB` bound to `budget-db`. |
| Migration failed on `BEGIN` | Explicit transaction statements in D1 SQL | Remove manual `BEGIN TRANSACTION` and `COMMIT` statements; D1 manages batches automatically. |
| Keypad layout bouncing on iOS | Missing viewport meta tags | Ensure `Layout.astro` contains `viewport-fit=cover` and styling includes `overscroll-none`. |
| Custom domain returns HTTP 403 or CNAME error | CNAME target mismatch or missing DNS record | Ensure DNS CNAME for `tally.gordon-pn.com` points to `snaptally-5wq.pages.dev` with proxy enabled. |

---

## 8. Historical Google Sheets Backfill

`scripts/backfill.ts` ingests exported `Budgeting - *.csv` sheets into Cloudflare D1. The CSV exports contain personal financial data and are never committed; place them in `data/sheets/` (gitignored). `Budgeting - General.csv` is an overview page and is skipped.
`just test` uses synthetic fixtures and requires no personal exports. `just typecheck` validates the API and backfill scripts and tests separately for their Cloudflare and Node.js environments.

### 8.1 Repeatable Five-Step Operational Workflow

SnapTally implements a deterministic, resumable, and audited backfill lifecycle:

1. **Manifest Generation & Verification**:
   Indexes all source files, computing SHA-256 hashes, valid transaction counts, and a canonical manifest hash. Any modification to source sheets between planning and execution is detected and rejected.
2. **Read-Only Plan & Row Classification**:
   Queries existing records in the target D1 database (scoped to `--user-id` and `--default-card`) and classifies source transactions into four disjoint sets:
   - `already_present`: Source transaction ID and content exactly match an existing database row. Skipped.
   - `missing`: Source transaction does not exist in target database. Candidate for insertion.
   - `conflicting`: Source transaction ID matches a database record, but field values differ (or a content match exists under a shifted row index). Reported with field diffs; execution halts.
   - `extra`: Database record exists for the tenant and card but is absent in source sheets (such as reconciliation items added in previous backfills). Reported for audit awareness.
   Generates a sanitized JSON plan artifact in `.backfill-runs/plan-<timestamp>-<runId>.json` without modifying database state.
3. **Operator Review & Approval Gate**:
   The operator inspects the plan summary. No database writes occur without explicit confirmation (`--yes` or `--confirm`). If neither flag is supplied to `apply`, the runner exits with code 2 (Approval Required). Run `plan` with the same target and scope to generate the summary and artifact.
4. **Resumable Apply with Concurrency Protection**:
   Acquires an exclusive lock file (`.backfill-runs/.backfill.lock`). If another process holds the lock, execution aborts. Stale locks from dead PIDs are automatically detected and pruned.
   Inserts missing transactions in chunks of 100 using `INSERT INTO transactions ... ON CONFLICT(id) DO NOTHING`. After each batch, progress is committed to `.backfill-runs/checkpoint-<runId>.json`. If interrupted, rerun with `resume --run-id <runId>` to continue from the last completed batch without duplicate writes.
5. **Post-Apply Verification**:
   Immediately following execution (or independently via `verify`), queries the target database to confirm that the row count matches expected totals (`preCount + missingCount`) and that all source transactions are present.

### 8.2 Operational Procedures

#### Step 1: Validate Locally
Always validate in a local environment first:

```bash
# 1. Preview row classification against local D1 simulation (read-only)
just backfill-plan-local

# 2. Ingest missing rows into local D1 with confirmation
node scripts/backfill.ts apply --local --yes

# 3. Verify local consistency
just backfill-verify-local
```

#### Step 2: Plan and Verify Against Production (Read-Only)
Run a read-only plan against production Cloudflare D1:

```bash
# 1. Take a pre-flight remote backup snapshot
just db-backup-remote

# 2. Plan backfill against production D1 (read-only, writes plan artifact)
just backfill-plan-remote

# 3. Optional: specify archive directory
node scripts/backfill.ts plan --remote --dir data/sheets/2026-11-09/01_CURRENT_BUDGETS
```

Review the printed summary:
- Verify that `conflicting` is 0.
- Verify that `missing` matches expected additions.
- Note any `extra` rows (such as historical statement reconciliation records).

#### Step 3: Apply to Production
Execute batch insertion only after approving the plan:

```bash
# Apply missing records to production D1 (requires --yes)
node scripts/backfill.ts apply --remote --yes --dir data/sheets/2026-11-09/01_CURRENT_BUDGETS
```

If an apply run is interrupted midway, inspect the run ID in `.backfill-runs/` and resume:

```bash
node scripts/backfill.ts resume --remote --run-id <RUN_ID> --dir data/sheets/2026-11-09/01_CURRENT_BUDGETS
```

#### Step 4: Verify Production Integrity
Confirm that all source transactions are present in production D1:

```bash
node scripts/backfill.ts verify --remote --dir data/sheets/2026-11-09/01_CURRENT_BUDGETS
```

### 8.3 CLI Commands and Flags

```bash
node scripts/backfill.ts [command] [options]
```

**Commands**:
- `plan`: (Default) Read-only simulation. Classifies transactions against D1 and writes a plan artifact.
- `apply`: Writes missing transactions to D1 in batches. Requires `--yes` or exits with code 2.
- `resume`: Continues an interrupted apply run from a saved checkpoint using `--run-id`.
- `verify`: Compares target D1 against source sheets, exiting with code 0 on consistency or 3 on drift.

**Options**:
- `--dir <path>`: Source directory containing CSV sheets (default: `data/sheets`).
- `--file <path>`: Single CSV file to ingest.
- `--local`: Target local D1 SQLite database.
- `--remote`: Target production Cloudflare D1 database.
- `--plan-file <path>`: Specific plan artifact JSON to execute.
- `--run-id <id>`: Execution ID for resumption.
- `--artifacts-dir <path>`: Storage directory for run records (default: `.backfill-runs`).
- `--user-id <id>`: Tenant user identifier (default: `usr_default`).
- `--default-card <card>`: Card identifier for imported records (default: `Historical`).
- `--yes`, `--confirm`: Explicit confirmation to perform database mutations.
- `--dry-run`: Enforces read-only operation even with `apply`.

**Exit Codes**:
- `0` (Success): Operation completed with verified consistency.
- `1` (Execution Error): Runtime failure, unhandled exception, or input validation error.
- `2` (Approval Required): Apply attempted without explicit `--yes` confirmation.
- `3` (Verification Failure): Row count mismatch or consistency drift detected during verify.

### 8.4 Ingestion and Classification Invariants

- Amounts are stored in the original currency recorded in the sheet (`USD` or `CAD`) without conversion.
- Zero-amount rows are spreadsheet formula anchors and are skipped.
- Invalid calendar dates, malformed decimal amounts, and amounts that round to zero are skipped.
- Unterminated CSV quotes stop the import before any database writes.
- Temporary SQL files are readable only by the current user and are removed after Wrangler succeeds or fails.
- Row IDs are deterministic hashes of the source file, row position, date, gross amount, and currency, so re-running an unchanged export inserts nothing new (`ON CONFLICT(id) DO NOTHING`).
- All valid `Salary.csv` payroll rows map to `Income -> Salary`, regardless of amount. Repayments are not inferred from row amounts.
- Potential content duplicates with altered row indices are flagged as `row_shift_duplicate` conflicts.
- Audit artifacts in `.backfill-runs/` contain file hashes, counts, sample IDs, and category distributions, but redact individual merchant and dollar amounts to protect privacy.

### 8.5 Verification Queries

Scope verification queries to the tenant (`user_id`) and card (`card`) specified during the import (defaulting to `usr_default` and `Historical`). Replace `--local` with `--remote` when verifying production:

```bash
# Verify record counts and date coverage (adjust user_id and card to match backfill options)
pnpm wrangler d1 execute budget-db --local \
  --command "SELECT count(*), min(date), max(date) FROM transactions WHERE user_id = 'usr_default' AND card = 'Historical';"

# Verify distribution across categories and currencies
pnpm wrangler d1 execute budget-db --local \
  --command "SELECT currency, parent_bucket, subcategory, count(*) FROM transactions WHERE user_id = 'usr_default' AND card = 'Historical' GROUP BY 1, 2, 3 ORDER BY 1, 2, 4 DESC;"
```

### 8.6 Rollback

Backfilled rows are scoped to the imported tenant (`user_id`) and default card `Historical` (unless `--default-card` was overridden). Always include both `user_id` and `card` in the deletion predicate to avoid deleting other tenants' data or live intake transactions:

```bash
# Roll back historical backfill for a specific tenant and card (replace --local with --remote if rolling back production)
pnpm wrangler d1 execute budget-db --local \
  --command "DELETE FROM transactions WHERE user_id = 'usr_default' AND card = 'Historical';"
```

### 8.7 Historical CAD FX Rate Backfill

Use `scripts/backfill-cad-fx.ts` to populate `fx_rate` (USD per 1 CAD) on historical unrated `CAD` rows (`WHERE currency = 'CAD' AND fx_rate IS NULL`) using Bank of Canada `FXCADUSD` daily observations. Weekend and holiday transaction dates carry forward the nearest prior published business-day rate. Only completed historical dates on or before yesterday UTC are backfilled so today or future-dated rows are skipped rather than stamped with a provisional prior rate.

1. Confirm `0009_allow_fx_rate_on_cad.sql` is applied on the target D1 database before running writes.
2. Validate end-to-end against a migrated non-production local D1 copy (`just db-reset-local` and `just test`). If the local database has no eligible unrated `CAD` rows yet, insert synthetic unrated `CAD` test rows on completed historical dates, run `just backfill-cad-fx-dry-run` followed by `just backfill-cad-fx-local`, confirm `Unrated rows after` drops to zero for eligible dates, and reset with `just db-reset-local`.
3. Before any `--remote` write, create a production snapshot with `just db-backup-remote`.
4. Run `--dry-run` first, execute updates, and verify zero eligible unrated `CAD` rows remain using `source.maxEligibleDate` recorded in that apply run's audit artifact (do not recalculate the cutoff after midnight UTC):

```bash
# Local preview and apply on a migrated copy with eligible CAD rows
just db-reset-local
just backfill-cad-fx-dry-run
just backfill-cad-fx-local

# Production backup, preview, apply, and verify (replace <maxEligibleDate> with source.maxEligibleDate from the apply audit JSON)
just db-backup-remote
node scripts/backfill-cad-fx.ts --dry-run --remote
node scripts/backfill-cad-fx.ts --remote --yes
pnpm wrangler d1 execute budget-db --remote \
  --command "SELECT COUNT(*) AS unrated_cad FROM transactions WHERE currency = 'CAD' AND fx_rate IS NULL AND date <= '<maxEligibleDate>';"
```

Each run writes a sanitized date-to-rate audit JSON file in `.backfill-runs/` (`cad-fx-<runId>.json`, mode `0600`) containing only dates, row counts, and assigned rates without transaction IDs, merchants, cards, or amounts. Repeat runs are idempotent because rows with non-null `fx_rate` and `USD` rows are never modified.

## 9. Client Sync Status

The header pending and failed badges open the local Sync Status drawer. Pending
transactions show merchant, amount, date, and retry count. Use **Sync Now** to
retry immediately. Network and HTTP server failures remain queued with backoff;
the drawer distinguishes them from authentication errors and quarantined items.

Failed transactions retain the original payload and rejection reason in the
browser's dead-letter queue. **Retry** restores the selected transaction to the
outbox and triggers sync. **Discard** permanently removes it after confirmation.
Review the rejection reason before retrying; an unchanged invalid payload can be
quarantined again. Failed-item counts and warnings are restored from browser storage on reload.
These records are local to the device and browser, so clearing site data removes them. Before Discard or clearing site data, copy both `snaptally_db` stores `outbox` and `dead_letter_queue` and localStorage keys `snaptally_outbox_fallback` and `snaptally_dlq_fallback`, even when Sync Status is empty. A fallback row written while IndexedDB could not open is not shown after IndexedDB works again. The Activity CSV is the server snapshot and does not include either copy.

Retry resets the selected record's retry state without bypassing other pending
records' backoff. The drawer shows the full retry total and any recorded HTTP
status. IndexedDB recovery moves a failed record into the outbox in one transaction;
an aborted move or discard reports an error and retains the failed record.
If IndexedDB cannot open, recovery can still act on a matching fallback record;
without that fallback copy, the drawer reports the database error.
Web Locks coordinate sync across tabs in supported browsers. Runtimes without
Web Locks retain only per-tab synchronization.
Each sync request has a 30-second timeout, including response-body reads. A timeout
releases the shared sync lock and retains the transaction for retry unless an HTTP
201 response already confirmed it was committed.

For an authentication warning, open **Settings**, correct the bearer token, and
save it. The warning clears after a successful authenticated request. The warning
and failed-item count are independent of transient amount or save messages.

## Dependency and workflow maintenance

`.github/dependabot.yml` schedules npm/pnpm and GitHub Actions version updates
each Monday at 09:00 America/New_York on the default branch (`main`), with at most
five open version-update PRs per ecosystem. Runtime and development minor/patch
updates are grouped separately. Major npm updates remain separate for explicit
compatibility review. Action updates are grouped and retain immutable commit pins.

Security updates are event-driven by advisories, independently of the weekly
version-update schedule. The `security` groups apply only to security updates.
In repository Settings, enable Dependency graph, Dependabot alerts, and Dependabot
security updates. Configuration alone cannot enable these repository settings.
Do not set a custom `target-branch`: security updates must continue to target the
default branch. See [GitHub's security-update configuration](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/secure-your-dependencies/configure-security-updates).

For each update PR:

1. Review the advisory, upstream release notes and grouped dependency changes.
   Run `pnpm audit` to assess the current lockfile; old issue counts are not a
   current vulnerability report. Resolve transitive findings through a compatible
   direct dependency upgrade rather than bypassing audit findings.
2. Require CI typecheck, unit tests, build, coverage, CodeQL and reviewdog results.
   Dependabot PRs receive a read-only token and no application deployment secrets;
   preview deployment and LLM reviews are intentionally skipped. Reviewdog can
   report read-only PR findings as workflow annotations.
3. Verify intake, offline queueing and synchronization for runtime changes.
   Review pnpm lockfile changes together with the manifest.
4. Merge only after review. No auto-merge is configured, including major upgrades.

All workflow actions are pinned to full upstream commit SHAs with release-tag
comments. Verify the upstream repository and peeled commit (`git ls-remote
https://github.com/OWNER/REPO.git refs/tags/VERSION 'refs/tags/VERSION^{}'`) when
reviewing a pin update. Checkouts disable credential persistence so later
dependency scripts do not inherit git credentials.

PR-Agent and DeepSeek Review run for non-draft same-repository human PRs on
`opened`, `reopened`, `synchronize`, and `ready_for_review`, or maintainer comments
beginning with `/review` (plus `/describe`, `/improve`, or `/ask` for PR-Agent).
Both workflows use a read-only `authorize` job checked out from `base.sha` on
`pull_request` (or the default branch on `issue_comment`) before any
secret-bearing job runs, serialize reviews per PR with cancellation disabled, and
prefer `REVIEW_GATEWAY_TOKEN` to route requests through
`https://shunt-shim.gordon-pn.com/v1` (`fast` for DeepSeek Review and
`openai/fast` for PR-Agent, whose LiteLLM provider prefix is removed before
the gateway request). When `REVIEW_GATEWAY_TOKEN` is absent or empty, both
workflows fall back to `DEEPSEEK_API_KEY` against HTTPS `DEEPSEEK_API_BASE`;
when `REVIEW_GATEWAY_TOKEN` is configured, gateway errors fail closed rather than
silently bypassing `shunt-shim`. Before invocation, both validate
`GITHUB_TOKEN` plus either `REVIEW_GATEWAY_TOKEN` or (`DEEPSEEK_API_KEY` and
HTTPS `DEEPSEEK_API_BASE`). PR-Agent requires `handle_push_trigger` and
`/review` push commands to review synchronized commits.
Only the routing boolean is shared at job scope. Provider credentials are scoped
to validation and the selected reviewer step; gateway review steps do not inherit
the direct DeepSeek credential.
Before setting `REVIEW_GATEWAY_TOKEN`, deploy the gateway with client-labeled
token support and provision its matching `snaptally:<token>` entry in
`GATEWAY_TOKENS`. Configure the repository secret only after those prerequisites
are complete; otherwise reviews fail until provisioning finishes or the secret
is removed.
