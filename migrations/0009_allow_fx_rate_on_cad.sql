-- Migration 0009: Allow optional fx_rate on CAD transactions while keeping USD restricted to NULL.
DROP TRIGGER IF EXISTS validate_fx_rate_currency_insert;
DROP TRIGGER IF EXISTS validate_fx_rate_currency_update;

CREATE TRIGGER IF NOT EXISTS validate_fx_rate_currency_insert
BEFORE INSERT ON transactions
WHEN NEW.currency = 'USD' AND NEW.fx_rate IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'USD transactions cannot have an fx_rate');
END;

CREATE TRIGGER IF NOT EXISTS validate_fx_rate_currency_update
BEFORE UPDATE OF currency, fx_rate ON transactions
WHEN NEW.currency = 'USD' AND NEW.fx_rate IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'USD transactions cannot have an fx_rate');
END;
