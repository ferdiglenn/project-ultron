
BEGIN;

CREATE TABLE IF NOT EXISTS payment_refunds (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    payment_id BIGINT NOT NULL
        REFERENCES payments(id),

    recorded_by BIGINT
        REFERENCES users(id),

    amount NUMERIC(12,2) NOT NULL
        CHECK (amount > 0),

    reason TEXT NOT NULL
        CHECK (LENGTH(TRIM(reason)) > 0),

    idempotency_key VARCHAR(100) NOT NULL UNIQUE,

    refunded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_refunds_payment
    ON payment_refunds(payment_id);

CREATE INDEX IF NOT EXISTS idx_refunds_refunded_at
    ON payment_refunds(refunded_at);

ALTER TABLE payment_refunds ENABLE ROW LEVEL SECURITY;

COMMIT;
