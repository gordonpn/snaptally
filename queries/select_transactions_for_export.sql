-- Read-only snapshot. Optional date bounds are inclusive and do not change stored rows.
SELECT
    id,
    date,
    card,
    parent_bucket,
    subcategory,
    merchant,
    gross_amount,
    reimbursement,
    net_spend,
    currency,
    fx_rate,
    created_at
FROM transactions
WHERE (?1 IS NULL OR date >= ?1)
  AND (?2 IS NULL OR date <= ?2)
ORDER BY date ASC, created_at ASC, rowid ASC;
