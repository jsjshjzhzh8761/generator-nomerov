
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
    speed_level SMALLINT NOT NULL DEFAULT 0,
    luck_level SMALLINT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE players
ALTER COLUMN balance SET DEFAULT 25000;

ALTER TABLE players
ADD COLUMN IF NOT EXISTS storage_slots INTEGER NOT NULL DEFAULT 1;

ALTER TABLE players
ADD COLUMN IF NOT EXISTS speed_level SMALLINT NOT NULL DEFAULT 0;

ALTER TABLE players
ADD COLUMN IF NOT EXISTS luck_level SMALLINT NOT NULL DEFAULT 0;

-- НОМЕРА
CREATE TABLE IF NOT EXISTS numbers (
    id BIGSERIAL PRIMARY KEY,
    player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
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
    player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    amount BIGINT NOT NULL,
    type TEXT NOT NULL,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ПОКУПКИ ХРАНИЛИЩА
CREATE TABLE IF NOT EXISTS storage_purchases (
    id BIGSERIAL PRIMARY KEY,
    player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    request_id UUID NOT NULL,
    slot_number INTEGER NOT NULL CHECK (slot_number BETWEEN 2 AND 5),
    price BIGINT NOT NULL CHECK (price >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (player_id, request_id),
    UNIQUE (player_id, slot_number)
);

-- ПОКУПКИ ПРОКАЧКИ
CREATE TABLE IF NOT EXISTS upgrade_purchases (
    id BIGSERIAL PRIMARY KEY,
    player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    request_id UUID NOT NULL,
    branch TEXT NOT NULL CHECK (branch IN ('speed', 'luck')),
    level SMALLINT NOT NULL CHECK (level BETWEEN 1 AND 5),
    bonus NUMERIC(5,2) NOT NULL,
    price BIGINT NOT NULL CHECK (price > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (player_id, request_id),
    UNIQUE (player_id, branch, level)
);

-- ЕЖЕДНЕВНЫЕ ЗАДАНИЯ
CREATE TABLE IF NOT EXISTS daily_task_progress (
    id BIGSERIAL PRIMARY KEY,
    player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    task_date DATE NOT NULL DEFAULT CURRENT_DATE,
    task_code TEXT NOT NULL,
    progress INTEGER NOT NULL DEFAULT 0 CHECK (progress >= 0),
    target INTEGER NOT NULL CHECK (target > 0),
    reward BIGINT NOT NULL CHECK (reward >= 0),
    completed_at TIMESTAMPTZ,
    claimed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (player_id, task_date, task_code)
);

-- ИНДЕКСЫ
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

CREATE INDEX IF NOT EXISTS idx_upgrade_purchases_player
ON upgrade_purchases(player_id);

CREATE INDEX IF NOT EXISTS idx_daily_tasks_player_date
ON daily_task_progress(player_id, task_date);
