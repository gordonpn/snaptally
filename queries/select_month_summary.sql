-- Computes USD-equivalent expense net spend and count for a specified calendar month (YYYY-MM).
-- Excludes Income and ring-fenced Property rows, and unrated foreign-currency rows (fx_rate IS NULL).
SELECT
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
    ) + 0.0 AS month_net_spend,
    COUNT(*) AS month_count
FROM transactions
WHERE date >= ?1 || '-01'
  AND date <= ?1 || '-31'
  AND parent_bucket NOT IN ('Income', 'Property')
  AND (
    currency = 'USD'
    OR (currency IN ('CAD', 'TWD', 'HKD', 'VND') AND fx_rate IS NOT NULL)
  );
