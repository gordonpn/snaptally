-- Computes USD-equivalent expense net spend and count for a specified calendar month (YYYY-MM).
-- Includes USD rows as-is and foreign-cash rows (TWD, HKD, VND) only when fx_rate is present; CAD is never converted.
SELECT
    ROUND(
        COALESCE(
            SUM(
                CASE
                    WHEN currency = 'USD' THEN net_spend
                    WHEN currency IN ('TWD', 'HKD', 'VND') AND fx_rate IS NOT NULL
                        THEN ROUND((net_spend * fx_rate) * (1.0 + 1e-12), 2)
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
    OR (currency IN ('TWD', 'HKD', 'VND') AND fx_rate IS NOT NULL)
  );
