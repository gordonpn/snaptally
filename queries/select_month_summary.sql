-- Computes USD-equivalent expense net spend and count for a specified calendar month (YYYY-MM).
-- Includes USD rows as-is and foreign-currency rows (CAD, TWD, HKD, VND) when fx_rate is present; unrated rows (fx_rate IS NULL) are excluded.
SELECT
    ROUND(
        COALESCE(
            SUM(
                CASE
                    WHEN currency = 'USD' THEN net_spend
                    WHEN currency IN ('CAD', 'TWD', 'HKD', 'VND') AND fx_rate IS NOT NULL
                        -- One double ULP lifts a binary half-cent tie without crossing a true below-tie value.
                        THEN ROUND((net_spend * fx_rate) * (1.0 + 2.220446049250313e-16), 2)
                END
            ),
            0.0
        ),
        2
    ) + 0.0 AS month_net_spend,
    COUNT(*) AS month_count
FROM transactions
WHERE date >= ?1 || '-01'
  AND date <= ?1 || '-31'
  AND parent_bucket != 'Income'
  AND (
    currency = 'USD'
    OR (currency IN ('CAD', 'TWD', 'HKD', 'VND') AND fx_rate IS NOT NULL)
  );
