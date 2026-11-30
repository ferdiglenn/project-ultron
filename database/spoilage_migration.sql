
-- PROJECT ULTRON
-- Batch Inventory and Automatic Spoilage Migration

BEGIN;

CREATE TABLE IF NOT EXISTS ingredient_batches (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    ingredient_id BIGINT NOT NULL
        REFERENCES ingredients(id),

    received_quantity NUMERIC(12,3) NOT NULL
        CHECK (received_quantity > 0),

    remaining_quantity NUMERIC(12,3) NOT NULL
        CHECK (remaining_quantity >= 0),

    unit_cost NUMERIC(12,2)
        CHECK (unit_cost >= 0),

    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    expiration_date DATE,

    recorded_by BIGINT REFERENCES users(id),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CHECK (remaining_quantity <= received_quantity)
);

ALTER TABLE inventory_movements
ADD COLUMN IF NOT EXISTS batch_id BIGINT
REFERENCES ingredient_batches(id);

CREATE INDEX IF NOT EXISTS idx_batches_ingredient
ON ingredient_batches(ingredient_id);

CREATE INDEX IF NOT EXISTS idx_batches_expiration
ON ingredient_batches(expiration_date);

CREATE INDEX IF NOT EXISTS idx_batches_remaining
ON ingredient_batches(remaining_quantity);

CREATE INDEX IF NOT EXISTS idx_movements_batch
ON inventory_movements(batch_id);

ALTER TABLE ingredient_batches ENABLE ROW LEVEL SECURITY;

COMMIT;
