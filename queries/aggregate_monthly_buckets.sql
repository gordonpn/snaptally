-- Aggregates USD and converted foreign-currency (CAD, TWD, HKD, VND) net spend and counts by stored category pair for a calendar month (YYYY-MM) when fx_rate is present; unrated rows (fx_rate IS NULL) and ring-fenced Property rows are excluded regardless of currency.
-- Downstream analysis maps Savings -> Investments and separates Income from unrecognized categories.
SELECT
    parent_bucket,
    subcategory,
    ROUND(
        COALESCE(
            SUM(
                CASE
                    WHEN currency = 'USD' THEN net_spend
                    WHEN currency IN ('CAD', 'TWD', 'HKD', 'VND') AND fx_rate IS NOT NULL
                        -- One double ULP lifts a binary half-cent tie without crossing a true below-tie value.
                        THEN ROUND((ROUND(net_spend, 2) * fx_rate) * (1.0 + 2.220446049250313e-16), 2)
                END
            ),
            0.0
        ),
        2
    ) + 0.0 AS net_spend,
    COUNT(*) AS transaction_count
FROM transactions
WHERE date >= ?1 || '-01'
  AND date <= ?1 || '-31'
  AND parent_bucket != 'Property'
  AND (
    currency = 'USD'
    OR (currency IN ('CAD', 'TWD', 'HKD', 'VND') AND fx_rate IS NOT NULL)
  )
GROUP BY parent_bucket, subcategory
ORDER BY parent_bucket ASC, subcategory ASC;
