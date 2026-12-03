-- Migration 0008: Add nullable fx_rate (USD per 1 native unit) to transactions.
ALTER TABLE transactions ADD COLUMN fx_rate REAL DEFAULT NULL CHECK (
    fx_rate IS NULL
    OR (
        typeof(fx_rate) IN ('integer', 'real')
        AND fx_rate > 0.0
        AND fx_rate <= 1.7976931348623157e308
    )
);

CREATE TRIGGER IF NOT EXISTS validate_fx_rate_currency_insert
BEFORE INSERT ON transactions
WHEN NEW.currency IN ('USD', 'CAD') AND NEW.fx_rate IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'USD and CAD transactions cannot have an fx_rate');
END;

CREATE TRIGGER IF NOT EXISTS validate_fx_rate_currency_update
BEFORE UPDATE OF currency, fx_rate ON transactions
WHEN NEW.currency IN ('USD', 'CAD') AND NEW.fx_rate IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'USD and CAD transactions cannot have an fx_rate');
END;
