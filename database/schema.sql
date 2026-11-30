
-- ==========================================
-- PROJECT ULTRON
-- Merchant Sales and Inventory System
-- Initial Database Schema
-- ==========================================

-- 1. USER ACCOUNTS
CREATE TABLE users (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    full_name VARCHAR(150) NOT NULL,
    username VARCHAR(50) NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role VARCHAR(20) NOT NULL
        CHECK (role IN ('owner', 'employee')),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    failed_login_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. MENU CATEGORIES
CREATE TABLE menu_categories (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name VARCHAR(100) NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. MENU ITEMS
CREATE TABLE menu_items (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    category_id BIGINT REFERENCES menu_categories(id),
    name VARCHAR(150) NOT NULL,
    description TEXT,
    price NUMERIC(12,2) NOT NULL CHECK (price >= 0),
    is_available BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. INGREDIENTS
CREATE TABLE ingredients (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name VARCHAR(150) NOT NULL UNIQUE,
    unit VARCHAR(30) NOT NULL,
    current_stock NUMERIC(12,3) NOT NULL DEFAULT 0
        CHECK (current_stock >= 0),
    minimum_stock NUMERIC(12,3) NOT NULL DEFAULT 0
        CHECK (minimum_stock >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. RECIPES
CREATE TABLE recipes (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    menu_item_id BIGINT NOT NULL REFERENCES menu_items(id),
    version INTEGER NOT NULL DEFAULT 1,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (menu_item_id, version)
);

-- 6. RECIPE INGREDIENTS
CREATE TABLE recipe_ingredients (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    recipe_id BIGINT NOT NULL REFERENCES recipes(id),
    ingredient_id BIGINT NOT NULL REFERENCES ingredients(id),
    quantity NUMERIC(12,3) NOT NULL CHECK (quantity > 0),
    UNIQUE (recipe_id, ingredient_id)
);

-- 7. CUSTOMER ORDERS
CREATE TABLE orders (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_number VARCHAR(40) NOT NULL UNIQUE,
    created_by BIGINT REFERENCES users(id),
    order_type VARCHAR(20) NOT NULL
        CHECK (order_type IN ('regular', 'bulk')),
    order_source VARCHAR(20) NOT NULL
        CHECK (order_source IN ('dine_in', 'grab')),
    grab_order_number VARCHAR(100),
    preparation_status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (preparation_status IN
            ('pending', 'preparing', 'served', 'cancelled')),
    payment_status VARCHAR(20) NOT NULL DEFAULT 'unpaid'
        CHECK (payment_status IN ('unpaid', 'paid', 'voided')),
    total_amount NUMERIC(12,2) NOT NULL DEFAULT 0
        CHECK (total_amount >= 0),
    cancellation_reason TEXT,
    void_reason TEXT,
    served_at TIMESTAMPTZ,
    paid_at TIMESTAMPTZ,
    voided_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CHECK (
        (order_source = 'grab' AND grab_order_number IS NOT NULL)
        OR
        (order_source = 'dine_in' AND grab_order_number IS NULL)
    )
);

-- 8. ORDER ITEMS
CREATE TABLE order_items (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id BIGINT NOT NULL REFERENCES orders(id),
    menu_item_id BIGINT REFERENCES menu_items(id),
    item_name VARCHAR(150) NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_price NUMERIC(12,2) NOT NULL CHECK (unit_price >= 0),
    subtotal NUMERIC(12,2) NOT NULL CHECK (subtotal >= 0)
);

-- 9. PAYMENTS
CREATE TABLE payments (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id BIGINT NOT NULL REFERENCES orders(id),
    recorded_by BIGINT REFERENCES users(id),
    amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
    payment_method VARCHAR(20) NOT NULL
        CHECK (payment_method IN ('cash', 'e_wallet')),
    payment_status VARCHAR(20) NOT NULL DEFAULT 'completed'
        CHECK (payment_status IN ('completed', 'voided')),
    paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. INVENTORY MOVEMENTS
CREATE TABLE inventory_movements (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    ingredient_id BIGINT NOT NULL REFERENCES ingredients(id),
    recorded_by BIGINT REFERENCES users(id),
    movement_type VARCHAR(30) NOT NULL
        CHECK (movement_type IN (
            'purchase',
            'sale_usage',
            'spoilage',
            'adjustment'
        )),
    quantity NUMERIC(12,3) NOT NULL CHECK (quantity > 0),
    unit_cost NUMERIC(12,2) CHECK (unit_cost >= 0),
    reference_type VARCHAR(30),
    reference_id BIGINT,
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 11. AUDIT LOGS
CREATE TABLE audit_logs (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id BIGINT REFERENCES users(id),
    action VARCHAR(100) NOT NULL,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ==========================================
-- INDEXES FOR COMMON SEARCHES
-- ==========================================

CREATE INDEX idx_orders_created_at
    ON orders(created_at);

CREATE INDEX idx_orders_payment_status
    ON orders(payment_status);

CREATE INDEX idx_orders_preparation_status
    ON orders(preparation_status);

CREATE INDEX idx_inventory_ingredient
    ON inventory_movements(ingredient_id);

CREATE INDEX idx_inventory_created_at
    ON inventory_movements(created_at);

CREATE INDEX idx_audit_logs_created_at
    ON audit_logs(created_at);

CREATE INDEX idx_order_items_order
    ON order_items(order_id);
