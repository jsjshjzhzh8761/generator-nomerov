
-- =========================================
-- ГЕНЕРАТОР НОМЕРОВ — СХЕМА БАЗЫ
-- =========================================

CREATE TABLE IF NOT EXISTS players (
    id BIGSERIAL PRIMARY KEY,
    telegram_id BIGINT UNIQUE NOT NULL,
    username TEXT,
    first_name TEXT,
    balance BIGINT NOT NULL DEFAULT 25000,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE players
ALTER COLUMN balance SET DEFAULT 25000;


-- Номера игроков
CREATE TABLE IF NOT EXISTS numbers (
    id BIGSERIAL PRIMARY KEY,
    player_id BIGINT NOT NULL
        REFERENCES players(id) ON DELETE CASCADE,
    number TEXT NOT NULL,
    rarity TEXT NOT NULL DEFAULT 'common',
    condition TEXT NOT NULL DEFAULT 'new',
    characteristics JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'stored',
    generation_request_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE numbers
ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'stored';

ALTER TABLE numbers
ADD COLUMN IF NOT EXISTS generation_request_id TEXT;


-- История операций
CREATE TABLE IF NOT EXISTS transactions (
    id BIGSERIAL PRIMARY KEY,
    player_id BIGINT NOT NULL
        REFERENCES players(id) ON DELETE CASCADE,
    amount BIGINT NOT NULL,
    type TEXT NOT NULL,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);


-- =========================================
-- ОДНОРАЗОВОЕ ОБНОВЛЕНИЕ ТЕСТОВОГО БАЛАНСА
-- =========================================

-- Обновляем только старые неиспользованные профили
-- со стартовыми 1000 монетами.
-- Профили с номерами или историей операций не затрагиваем.

UPDATE players AS p
SET balance = 25000
WHERE p.balance = 1000
AND NOT EXISTS (
    SELECT 1
    FROM transactions AS t
    WHERE t.player_id = p.id
)
AND NOT EXISTS (
    SELECT 1
    FROM numbers AS n
    WHERE n.player_id = p.id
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
