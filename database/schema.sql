
-- =========================================
-- ГЕНЕРАТОР НОМЕРОВ — СХЕМА БАЗЫ ДАННЫХ
-- =========================================

-- ИГРОКИ
CREATE TABLE IF NOT EXISTS players (
    id BIGSERIAL PRIMARY KEY,
    telegram_id BIGINT UNIQUE NOT NULL,
    username TEXT,
    first_name TEXT,
    balance BIGINT NOT NULL DEFAULT 25000,
    storage_slots INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE players
ALTER COLUMN balance SET DEFAULT 25000;

ALTER TABLE players
ADD COLUMN IF NOT EXISTS storage_slots INTEGER NOT NULL DEFAULT 1;


-- НОМЕРА
CREATE TABLE IF NOT EXISTS numbers (
    id BIGSERIAL PRIMARY KEY,
    player_id BIGINT NOT NULL
        REFERENCES players(id) ON DELETE CASCADE,
    number TEXT NOT NULL,
    rarity TEXT NOT NULL DEFAULT 'common',
    condition TEXT NOT NULL DEFAULT 'unclassified',
    characteristics JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'stored',
    generation_request_id TEXT,
    sold_price BIGINT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE numbers
ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'stored';

ALTER TABLE numbers
ADD COLUMN IF NOT EXISTS generation_request_id TEXT;

ALTER TABLE numbers
ADD COLUMN IF NOT EXISTS sold_price BIGINT;


-- ИСТОРИЯ ОПЕРАЦИЙ
CREATE TABLE IF NOT EXISTS transactions (
    id BIGSERIAL PRIMARY KEY,
    player_id BIGINT NOT NULL
        REFERENCES players(id) ON DELETE CASCADE,
    amount BIGINT NOT NULL,
    type TEXT NOT NULL,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);


-- ПОКУПКИ МЕСТ ХРАНИЛИЩА
CREATE TABLE IF NOT EXISTS storage_purchases (
    id BIGSERIAL PRIMARY KEY,
    player_id BIGINT NOT NULL
        REFERENCES players(id) ON DELETE CASCADE,
    request_id UUID NOT NULL,
    slot_number INTEGER NOT NULL
        CHECK (slot_number BETWEEN 2 AND 5),
    price BIGINT NOT NULL
        CHECK (price >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE (player_id, request_id),
    UNIQUE (player_id, slot_number)
);


-- =========================================
-- ИНДЕКСЫ
-- =========================================

CREATE INDEX IF NOT EXISTS idx_numbers_player
ON numbers(player_id);

CREATE INDEX IF NOT EXISTS idx_numbers_pending
ON numbers(player_id, status)
WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_transactions_player
ON transactions(player_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_numbers_generation_request
ON numbers(player_id, generation_request_id)
WHERE generation_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_storage_purchases_player
ON storage_purchases(player_id);
