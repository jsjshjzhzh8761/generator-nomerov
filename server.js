
const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { Pool } = require("pg");

const {
    generateNumber,
    RARITIES,
    GENERATION_COST
} = require("./game/generator");

const app = express();
app.use(express.json({ limit: "32kb" }));
app.use(express.static(path.join(__dirname, "public")));

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.NODE_ENV === "production"
        ? { rejectUnauthorized: false }
        : undefined
});

const STORAGE_MAX_SLOTS = 5;
const DAILY_LOGIN_REWARD = 10000;

const STORAGE_PRICES = {
    2: 25000,
    3: 100000,
    4: 350000,
    5: 1000000
};

const UPGRADE_CONFIG = {
    speed: {
        name: "Скорость вращения",
        column: "speed_level",
        bonuses: [2, 3, 4, 5, 6],
        prices: [35000, 75000, 150000, 300000, 550000]
    },
    luck: {
        name: "Шанс хорошего номера",
        column: "luck_level",
        bonuses: [5, 10, 15, 20, 25],
        prices: [50000, 110000, 230000, 450000, 850000]
    }
};

// ========================================
// УХОД ЗА НОМЕРАМИ
// ========================================

const CARE_CONFIG = {
    cleaning: {
        name: "Чистка",
        prices: [2000, 5000, 10000]
    },
    restoration: {
        name: "Восстановление",
        prices: [5000, 12000, 25000]
    },
    full: {
        name: "Полный уход",
        prices: [35000]
    }
};

const CARE_OUTCOMES = [
    { id: "excellent", name: "Отличный результат", weight: 20 },
    { id: "ordinary", name: "Обычный результат", weight: 60 },
    { id: "failed", name: "Неудачный результат", weight: 20 }
];

function randomCareOutcome() {
    const roll = crypto.randomInt(0, 100);

    if (roll < 20) return CARE_OUTCOMES[0];
    if (roll < 80) return CARE_OUTCOMES[1];

    return CARE_OUTCOMES[2];
}

function clampStat(value) {
    const number = Number(value);

    if (!Number.isFinite(number)) return 0;

    return Math.max(0, Math.min(100, Math.round(number)));
}

// ========================================
// РАСЧЁТ СОСТОЯНИЯ НОМЕРА
// ========================================

function calculateCondition(characteristics = {}) {
    const cleanliness = clampStat(characteristics.cleanliness);
    const wear = clampStat(characteristics.wear);
    const preservation = clampStat(characteristics.preservation);

    const score = Math.round(
        (cleanliness + (100 - wear) + preservation) / 3
    );

    if (score < 35) return "Плохое";
    if (score < 55) return "Среднее";
    if (score < 75) return "Хорошее";

    return "Отличное";
}

function applyCare(characteristics, careType, level, outcome) {
    const result = {
        cleanliness: clampStat(characteristics.cleanliness),
        wear: clampStat(characteristics.wear),
        age: Math.max(0, Math.min(30, Number(characteristics.age ?? 0))),
        preservation: clampStat(characteristics.preservation)
    };

    const intensity = level;

    let changes;

    if (careType === "cleaning") {
        changes = {
            cleanliness: 10 * intensity,
            wear: 0,
            preservation: 2 * intensity
        };
    } else if (careType === "restoration") {
        changes = {
            cleanliness: 2 * intensity,
            wear: -8 * intensity,
            preservation: 8 * intensity
        };
    } else {
        changes = {
            cleanliness: 15,
            wear: -20,
            preservation: 20
        };
    }

    if (outcome.id === "excellent") {
        changes.cleanliness *= 1.5;
        changes.wear *= 1.5;
        changes.preservation *= 1.5;
    } else if (outcome.id === "ordinary") {
        changes.cleanliness *= 0.75;
        changes.wear *= 0.75;
        changes.preservation *= 0.75;
    } else {
        changes.cleanliness = -Math.max(
            1,
            Math.round(Math.abs(changes.cleanliness) * 0.25)
        );

        changes.wear = Math.max(
            1,
            Math.round(Math.abs(changes.wear) * 0.25)
        );

        changes.preservation = -Math.max(
            1,
            Math.round(Math.abs(changes.preservation) * 0.25)
        );
    }

    result.cleanliness = clampStat(
        result.cleanliness + changes.cleanliness
    );

    result.wear = clampStat(
        result.wear + changes.wear
    );

    result.preservation = clampStat(
        result.preservation + changes.preservation
    );

    return result;
}

// ========================================
// ЕЖЕДНЕВНЫЕ ЗАДАНИЯ
// ========================================

const DAILY_TASKS = [
    {
        code: "generate_1",
        title: "Первая генерация",
        description: "Сделай 1 генерацию номера",
        target: 1,
        reward: 5000
    },
    {
        code: "generate_3",
        title: "Любитель генераций",
        description: "Сделай 3 генерации номеров",
        target: 3,
        reward: 10000
    },
    {
        code: "sell_1",
        title: "Первая продажа",
        description: "Продай 1 номер",
        target: 1,
        reward: 7500
    },
    {
        code: "keep_1",
        title: "Пополнение коллекции",
        description: "Сохрани 1 номер в хранилище",
        target: 1,
        reward: 5000
    },
    {
        code: "complete_3",
        title: "Активный игрок",
        description: "Выполни 3 других ежедневных задания",
        target: 3,
        reward: 10000
    }
];

async function ensureDailyTasks(client, playerId) {
    for (const task of DAILY_TASKS) {
        await client.query(
            `INSERT INTO daily_task_progress
                (player_id, task_date, task_code, progress, target, reward)
             VALUES ($1, CURRENT_DATE, $2, 0, $3, $4)
             ON CONFLICT (player_id, task_date, task_code)
             DO NOTHING`,
            [playerId, task.code, task.target, task.reward]
        );
    }

    await updateCombinedTask(client, playerId);
}

async function updateCombinedTask(client, playerId) {
    const result = await client.query(
        `SELECT COUNT(*) AS completed
         FROM daily_task_progress
         WHERE player_id = $1
           AND task_date = CURRENT_DATE
           AND task_code <> 'complete_3'
           AND completed_at IS NOT NULL`,
        [playerId]
    );

    const completed = Number(result.rows[0].completed);

    await client.query(
        `UPDATE daily_task_progress
         SET progress = LEAST(target, $2),
             completed_at = CASE
                 WHEN $2 >= target THEN COALESCE(completed_at, NOW())
                 ELSE NULL
             END
         WHERE player_id = $1
           AND task_date = CURRENT_DATE
           AND task_code = 'complete_3'`,
        [playerId, completed]
    );
}

async function advanceDailyTask(client, playerId, taskCode, amount = 1) {
    await client.query(
        `UPDATE daily_task_progress
         SET progress = LEAST(target, progress + $3),
             completed_at = CASE
                 WHEN progress + $3 >= target
                 THEN COALESCE(completed_at, NOW())
                 ELSE completed_at
             END
         WHERE player_id = $1
           AND task_date = CURRENT_DATE
           AND task_code = $2`,
        [playerId, taskCode, amount]
    );

    await updateCombinedTask(client, playerId);
}

async function getDailyTasks(client, playerId) {
    await ensureDailyTasks(client, playerId);

    const result = await client.query(
        `SELECT task_code, progress, target, reward,
                completed_at, claimed_at
         FROM daily_task_progress
         WHERE player_id = $1
           AND task_date = CURRENT_DATE
         ORDER BY id`,
        [playerId]
    );

    const byCode = new Map(
        result.rows.map(row => [row.task_code, row])
    );

    return DAILY_TASKS.map(task => {
        const row = byCode.get(task.code);

        return {
            code: task.code,
            title: task.title,
            description: task.description,
            progress: Number(row?.progress || 0),
            target: Number(row?.target || task.target),
            reward: Number(row?.reward || task.reward),
            completed: Boolean(row?.completed_at),
            claimed: Boolean(row?.claimed_at)
        };
    });
}

// ========================================
// ЕЖЕДНЕВНЫЙ БОНУС ЗА ВХОД
// ========================================

async function getDailyLoginReward(client, playerId) {
    const result = await client.query(
        `SELECT id
         FROM daily_login_rewards
         WHERE player_id = $1
           AND reward_date = CURRENT_DATE`,
        [playerId]
    );

    const claimed = result.rows.length > 0;

    return {
        reward: DAILY_LOGIN_REWARD,
        claimed,
        available: !claimed
    };
}

// ========================================
// ОШИБКИ API
// ========================================

class HttpError extends Error {
    constructor(status, message, details = {}) {
        super(message);
        this.status = status;
        this.details = details;
    }
}

function sendError(res, error, defaultMessage) {
    if (error instanceof HttpError) {
        return res.status(error.status).json({
            error: error.message,
            ...error.details
        });
    }

    console.error(defaultMessage, error);

    return res.status(500).json({
        error: defaultMessage
    });
}

// ========================================
// ТРАНЗАКЦИИ POSTGRESQL
// ========================================

async function withTransaction(callback) {
    const client = await pool.connect();

    try {
        await client.query("BEGIN");
        const result = await callback(client);
        await client.query("COMMIT");
        return result;
    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch (rollbackError) {
            console.error("Ошибка отмены транзакции:", rollbackError);
        }

        throw error;
    } finally {
        client.release();
    }
}

// ========================================
// TELEGRAM АВТОРИЗАЦИЯ
// ========================================

function verifyTelegramData(initData) {
    const botToken = process.env.BOT_TOKEN;

    if (!botToken || !initData || typeof initData !== "string") {
        return null;
    }

    const params = new URLSearchParams(initData);
    const receivedHash = params.get("hash");

    if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) {
        return null;
    }

    params.delete("hash");

    const dataCheckString = [...params.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${key}=${value}`)
        .join("\n");

    const secretKey = crypto
        .createHmac("sha256", "WebAppData")
        .update(botToken)
        .digest();

    const calculatedHash = crypto
        .createHmac("sha256", secretKey)
        .update(dataCheckString)
        .digest();

    const receivedBuffer = Buffer.from(receivedHash, "hex");

    if (
        receivedBuffer.length !== calculatedHash.length ||
        !crypto.timingSafeEqual(receivedBuffer, calculatedHash)
    ) {
        return null;
    }

    const authDate = Number(params.get("auth_date"));
    const now = Math.floor(Date.now() / 1000);

    if (
        !Number.isFinite(authDate) ||
        authDate > now + 60 ||
        now - authDate > 86400
    ) {
        return null;
    }

    try {
        const user = JSON.parse(params.get("user"));
        return user && user.id ? user : null;
    } catch {
        return null;
    }
}

function requireTelegramUser(req) {
    const user = verifyTelegramData(req.body?.initData);

    if (!user) {
        throw new HttpError(401, "Не удалось подтвердить данные Telegram");
    }

    return user;
}

// ========================================
// ПОЛУЧЕНИЕ ИГРОКА
// ========================================

async function getPlayerForUpdate(client, user) {
    const insertResult = await client.query(
        `INSERT INTO players (telegram_id, username, first_name)
         VALUES ($1, $2, $3)
         ON CONFLICT (telegram_id)
         DO UPDATE SET
            username = EXCLUDED.username,
            first_name = EXCLUDED.first_name
         RETURNING id`,
        [
            String(user.id),
            user.username || null,
            user.first_name || null
        ]
    );

    const result = await client.query(
        `SELECT id, telegram_id, username, first_name,
                balance, storage_slots, speed_level, luck_level
         FROM players
         WHERE id = $1
         FOR UPDATE`,
        [insertResult.rows[0].id]
    );

    return result.rows[0];
}

// ========================================
// СОСТОЯНИЕ ПРОКАЧКИ
// ========================================

function getUpgradeState(player) {
    const speedLevel = Number(player.speed_level || 0);
    const luckLevel = Number(player.luck_level || 0);

    const speed = UPGRADE_CONFIG.speed;
    const luck = UPGRADE_CONFIG.luck;

    const speedBonus = speed.bonuses
        .slice(0, speedLevel)
        .reduce((sum, value) => sum + value, 0);

    const luckBonus = luckLevel > 0
        ? luck.bonuses[luckLevel - 1]
        : 0;

    return {
        speed: {
            level: speedLevel,
            maxLevel: 5,
            bonus: speedBonus,
            nextBonus: speedLevel < 5 ? speed.bonuses[speedLevel] : null,
            nextTotalBonus: speedLevel < 5
                ? speedBonus + speed.bonuses[speedLevel]
                : speedBonus,
            nextPrice: speedLevel < 5 ? speed.prices[speedLevel] : null
        },
        luck: {
            level: luckLevel,
            maxLevel: 5,
            bonus: luckBonus,
            nextBonus: luckLevel < 5 ? luck.bonuses[luckLevel] : null,
            nextPrice: luckLevel < 5 ? luck.prices[luckLevel] : null
        }
    };
}

// ========================================
// ФОРМАТИРОВАНИЕ НОМЕРА
// ========================================

function formatNumber(row) {
    const saved = row.characteristics || {};
    const meta = saved._meta || {};

    const rarity = RARITIES.find(item => item.id === row.rarity);

    return {
        id: String(row.id),
        number: row.number,
        rarity: row.rarity,
        rarityName: rarity?.name || row.rarity,
        rarityChance: meta.rarityChance ?? rarity?.chance ?? null,
        baseSellPrice: meta.baseSellPrice || {
            min: rarity?.sellMin ?? 0,
            max: rarity?.sellMax ?? 0
        },

        // Состояние всегда рассчитывается по характеристикам.
        // Старое значение "unclassified" больше не используется.
        condition: calculateCondition(saved),

        status: row.status,
        combinationType: meta.combinationType || null,
        specialLetterSeries: meta.specialLetterSeries || false,
        characteristics: {
            cleanliness: saved.cleanliness,
            wear: saved.wear,
            age: saved.age,
            preservation: saved.preservation
        },
        soldPrice: row.sold_price == null ? null : Number(row.sold_price),
        createdAt: new Date(row.created_at).toISOString()
    };
}

// ========================================
// ЦЕНА ПРОДАЖИ
// ========================================

function calculateSalePrice(row) {
    const saved = row.characteristics || {};
    const meta = saved._meta || {};

    const rarity = RARITIES.find(item => item.id === row.rarity);

    const min = Number(meta.baseSellPrice?.min ?? rarity?.sellMin);
    const max = Number(meta.baseSellPrice?.max ?? rarity?.sellMax);

    if (
        !Number.isSafeInteger(min) ||
        !Number.isSafeInteger(max) ||
        min < 0 ||
        max < min
    ) {
        throw new Error("Некорректный диапазон цены номера");
    }

    return crypto.randomInt(min, max + 1);
}

// ========================================
// СЛУЖЕБНЫЕ МАРШРУТЫ
// ========================================

app.get("/health", (req, res) => {
    res.json({ status: "ok" });
});

app.get("/api/status", (req, res) => {
    res.json({
        status: "online",
        game: "ГЕНЕРАТОР НОМЕРОВ",
        version: "1.0.0"
    });
});

// ========================================
// ЗАГРУЗКА ИГРОКА
// ========================================

app.post("/api/auth", async (req, res) => {
    try {
        const user = requireTelegramUser(req);

        const data = await withTransaction(async client => {
            const player = await getPlayerForUpdate(client, user);

            const pendingResult = await client.query(
                `SELECT id, number, rarity, condition,
                        characteristics, status, sold_price, created_at
                 FROM numbers
                 WHERE player_id = $1 AND status = 'pending'
                 ORDER BY id DESC LIMIT 1`,
                [player.id]
            );

            const storedResult = await client.query(
                `SELECT id, number, rarity, condition,
                        characteristics, status, sold_price, created_at
                 FROM numbers
                 WHERE player_id = $1 AND status = 'stored'
                 ORDER BY id DESC`,
                [player.id]
            );

            const dailyTasks = await getDailyTasks(client, player.id);
            const dailyLoginReward = await getDailyLoginReward(client, player.id);

            return {
                player: {
                    ...player,
                    balance: Number(player.balance),
                    storage_slots: Number(player.storage_slots),
                    speed_level: Number(player.speed_level),
                    luck_level: Number(player.luck_level)
                },
                pendingNumber: pendingResult.rows.length
                    ? formatNumber(pendingResult.rows[0])
                    : null,
                storedNumbers: storedResult.rows.map(formatNumber),
                storageUsed: storedResult.rows.length,
                storageSlots: Number(player.storage_slots),
                upgrades: getUpgradeState(player),
                dailyTasks,
                dailyLoginReward
            };
        });

        res.json({ success: true, ...data });
    } catch (error) {
        return sendError(res, error, "Ошибка загрузки профиля");
    }
});

// ========================================
// ПОЛУЧЕНИЕ ЕЖЕДНЕВНОГО БОНУСА
// ========================================

app.post("/api/daily-reward/claim", async (req, res) => {
    try {
        const user = requireTelegramUser(req);

        const result = await withTransaction(async client => {
            const player = await getPlayerForUpdate(client, user);

            const claimResult = await client.query(
                `INSERT INTO daily_login_rewards
                    (player_id, reward_date, amount)
                 VALUES ($1, CURRENT_DATE, $2)
                 ON CONFLICT (player_id, reward_date)
                 DO NOTHING
                 RETURNING id`,
                [player.id, DAILY_LOGIN_REWARD]
            );

            if (!claimResult.rows.length) {
                return {
                    duplicate: true,
                    reward: DAILY_LOGIN_REWARD,
                    balance: Number(player.balance),
                    available: false,
                    claimed: true
                };
            }

            const updated = await client.query(
                `UPDATE players
                 SET balance = balance + $1
                 WHERE id = $2
                 RETURNING balance`,
                [DAILY_LOGIN_REWARD, player.id]
            );

            await client.query(
                `INSERT INTO transactions
                    (player_id, amount, type, description)
                 VALUES ($1, $2, 'daily_login_reward', $3)`,
                [
                    player.id,
                    DAILY_LOGIN_REWARD,
                    "Ежедневный бонус за вход"
                ]
            );

            return {
                duplicate: false,
                reward: DAILY_LOGIN_REWARD,
                balance: Number(updated.rows[0].balance),
                available: false,
                claimed: true
            };
        });

        res.json({ success: true, ...result });
    } catch (error) {
        return sendError(res, error, "Не удалось получить ежедневный бонус");
    }
});

// ========================================
// ПОЛУЧЕНИЕ НАГРАДЫ ЗА ЗАДАНИЕ
// ========================================

app.post("/api/daily-tasks/claim", async (req, res) => {
    try {
        const user = requireTelegramUser(req);
        const taskCode = req.body?.taskCode;

        if (!DAILY_TASKS.some(task => task.code === taskCode)) {
            throw new HttpError(400, "Неизвестное задание");
        }

        const result = await withTransaction(async client => {
            const player = await getPlayerForUpdate(client, user);

            await ensureDailyTasks(client, player.id);

            const taskResult = await client.query(
                `SELECT task_code, progress, target, reward,
                        completed_at, claimed_at
                 FROM daily_task_progress
                 WHERE player_id = $1
                   AND task_date = CURRENT_DATE
                   AND task_code = $2
                 FOR UPDATE`,
                [player.id, taskCode]
            );

            if (!taskResult.rows.length) {
                throw new HttpError(404, "Задание не найдено");
            }

            const task = taskResult.rows[0];

            if (task.claimed_at) {
                return {
                    duplicate: true,
                    reward: Number(task.reward),
                    balance: Number(player.balance),
                    dailyTasks: await getDailyTasks(client, player.id)
                };
            }

            if (!task.completed_at || Number(task.progress) < Number(task.target)) {
                throw new HttpError(400, "Задание ещё не выполнено");
            }

            const updated = await client.query(
                `UPDATE players
                 SET balance = balance + $1
                 WHERE id = $2
                 RETURNING balance`,
                [task.reward, player.id]
            );

            await client.query(
                `UPDATE daily_task_progress
                 SET claimed_at = NOW()
                 WHERE player_id = $1
                   AND task_date = CURRENT_DATE
                   AND task_code = $2
                   AND claimed_at IS NULL`,
                [player.id, taskCode]
            );

            await client.query(
                `INSERT INTO transactions
                    (player_id, amount, type, description)
                 VALUES ($1, $2, 'daily_task_reward', $3)`,
                [
                    player.id,
                    task.reward,
                    `Награда за ежедневное задание: ${taskCode}`
                ]
            );

            return {
                duplicate: false,
                reward: Number(task.reward),
                balance: Number(updated.rows[0].balance),
                dailyTasks: await getDailyTasks(client, player.id)
            };
        });

        res.json({ success: true, ...result });
    } catch (error) {
        return sendError(res, error, "Не удалось получить награду");
    }
});

// ========================================
// ГЕНЕРАЦИЯ НОМЕРА
// ========================================

app.post("/api/generate", async (req, res) => {
    try {
        const user = requireTelegramUser(req);
        const requestId = req.body?.requestId;

        if (
            typeof requestId !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)
        ) {
            throw new HttpError(400, "Некорректный идентификатор запроса");
        }

        const result = await withTransaction(async client => {
            const player = await getPlayerForUpdate(client, user);
            await ensureDailyTasks(client, player.id);

            const existingResult = await client.query(
                `SELECT id, number, rarity, condition,
                        characteristics, status, sold_price, created_at
                 FROM numbers
                 WHERE player_id = $1 AND generation_request_id = $2`,
                [player.id, requestId]
            );

            if (existingResult.rows.length > 0) {
                return {
                    duplicate: true,
                    balance: Number(player.balance),
                    number: formatNumber(existingResult.rows[0]),
                    dailyTasks: await getDailyTasks(client, player.id)
                };
            }

            const pendingResult = await client.query(
                `SELECT id FROM numbers
                 WHERE player_id = $1 AND status = 'pending'
                 LIMIT 1`,
                [player.id]
            );

            if (pendingResult.rows.length > 0) {
                throw new HttpError(409, "Сначала сохрани или продай предыдущий номер");
            }

            if (Number(player.balance) < GENERATION_COST) {
                throw new HttpError(400, "Недостаточно монет для генерации", {
                    balance: Number(player.balance),
                    required: GENERATION_COST
                });
            }

            const generated = generateNumber();

            const savedCharacteristics = {
                ...generated.characteristics,
                _meta: {
                    letters: generated.letters,
                    digits: generated.digits,
                    region: generated.region,
                    combinationType: generated.combinationType,
                    specialLetterSeries: generated.specialLetterSeries,
                    rarityChance: generated.rarityChance,
                    baseSellPrice: generated.baseSellPrice
                }
            };

            // Новому номеру сразу назначается русская категория состояния.
            const initialCondition = calculateCondition(savedCharacteristics);

            const balanceResult = await client.query(
                `UPDATE players
                 SET balance = balance - $1
                 WHERE id = $2 AND balance >= $1
                 RETURNING balance`,
                [GENERATION_COST, player.id]
            );

            if (!balanceResult.rows.length) {
                throw new HttpError(400, "Недостаточно монет");
            }

            const numberResult = await client.query(
                `INSERT INTO numbers
                    (player_id, number, rarity, condition,
                     characteristics, status, generation_request_id)
                 VALUES ($1, $2, $3, $4, $5::jsonb, 'pending', $6)
                 RETURNING id, number, rarity, condition,
                           characteristics, status, sold_price, created_at`,
                [
                    player.id,
                    generated.number,
                    generated.rarity,
                    initialCondition,
                    JSON.stringify(savedCharacteristics),
                    requestId
                ]
            );

            await client.query(
                `INSERT INTO transactions
                    (player_id, amount, type, description)
                 VALUES ($1, $2, 'generation', $3)`,
                [
                    player.id,
                    -GENERATION_COST,
                    `Генерация номера ${generated.number}`
                ]
            );

            await advanceDailyTask(client, player.id, "generate_1");
            await advanceDailyTask(client, player.id, "generate_3");

            return {
                duplicate: false,
                cost: GENERATION_COST,
                balance: Number(balanceResult.rows[0].balance),
                number: formatNumber(numberResult.rows[0]),
                dailyTasks: await getDailyTasks(client, player.id)
            };
        });

        res.status(result.duplicate ? 200 : 201).json({
            success: true,
            ...result
        });
    } catch (error) {
        return sendError(res, error, "Не удалось выполнить генерацию");
    }
});

// ========================================
// СОХРАНЕНИЕ НОМЕРА
// ========================================

app.post("/api/numbers/:id/keep", async (req, res) => {
    try {
        const user = requireTelegramUser(req);
        const numberId = req.params.id;

        if (!/^[1-9]\d*$/.test(numberId)) {
            throw new HttpError(400, "Некорректный ID номера");
        }

        const result = await withTransaction(async client => {
            const player = await getPlayerForUpdate(client, user);
            await ensureDailyTasks(client, player.id);

            const numberResult = await client.query(
                `SELECT id, number, rarity, condition,
                        characteristics, status, sold_price, created_at
                 FROM numbers
                 WHERE id = $1 AND player_id = $2
                 FOR UPDATE`,
                [numberId, player.id]
            );

            if (!numberResult.rows.length) {
                throw new HttpError(404, "Номер не найден");
            }

            const number = numberResult.rows[0];

            const countResult = await client.query(
                `SELECT COUNT(*) AS used
                 FROM numbers
                 WHERE player_id = $1 AND status = 'stored'`,
                [player.id]
            );

            const storageUsed = Number(countResult.rows[0].used);
            const storageSlots = Number(player.storage_slots);

            if (number.status === "stored") {
                return {
                    duplicate: true,
                    balance: Number(player.balance),
                    storageUsed,
                    storageSlots,
                    number: formatNumber(number),
                    dailyTasks: await getDailyTasks(client, player.id)
                };
            }

            if (number.status !== "pending") {
                throw new HttpError(409, "Этот номер уже был продан");
            }

            if (storageUsed >= storageSlots) {
                throw new HttpError(409, "В хранилище нет свободных мест", {
                    storageUsed,
                    storageSlots
                });
            }

            const updated = await client.query(
                `UPDATE numbers
                 SET status = 'stored'
                 WHERE id = $1 AND player_id = $2
                 RETURNING id, number, rarity, condition,
                           characteristics, status, sold_price, created_at`,
                [numberId, player.id]
            );

            await client.query(
                `INSERT INTO transactions
                    (player_id, amount, type, description)
                 VALUES ($1, 0, 'keep', $2)`,
                [player.id, `Сохранение номера ${number.number}`]
            );

            await advanceDailyTask(client, player.id, "keep_1");

            return {
                duplicate: false,
                balance: Number(player.balance),
                storageUsed: storageUsed + 1,
                storageSlots,
                number: formatNumber(updated.rows[0]),
                dailyTasks: await getDailyTasks(client, player.id)
            };
        });

        res.json({ success: true, ...result });
    } catch (error) {
        return sendError(res, error, "Не удалось сохранить номер");
    }
});

// ========================================
// ПРОДАЖА НОМЕРА
// ========================================

app.post("/api/numbers/:id/sell", async (req, res) => {
    try {
        const user = requireTelegramUser(req);
        const numberId = req.params.id;

        if (!/^[1-9]\d*$/.test(numberId)) {
            throw new HttpError(400, "Некорректный ID номера");
        }

        const result = await withTransaction(async client => {
            const player = await getPlayerForUpdate(client, user);
            await ensureDailyTasks(client, player.id);

            const numberResult = await client.query(
                `SELECT id, number, rarity, condition,
                        characteristics, status, sold_price, created_at
                 FROM numbers
                 WHERE id = $1 AND player_id = $2
                 FOR UPDATE`,
                [numberId, player.id]
            );

            if (!numberResult.rows.length) {
                throw new HttpError(404, "Номер не найден");
            }

            const number = numberResult.rows[0];

            if (number.status === "sold") {
                return {
                    duplicate: true,
                    balance: Number(player.balance),
                    soldPrice: Number(number.sold_price),
                    number: formatNumber(number),
                    dailyTasks: await getDailyTasks(client, player.id)
                };
            }

            if (!["pending", "stored"].includes(number.status)) {
                throw new HttpError(409, "Этот номер нельзя продать");
            }

            const salePrice = calculateSalePrice(number);

            const balanceResult = await client.query(
                `UPDATE players
                 SET balance = balance + $1
                 WHERE id = $2
                 RETURNING balance`,
                [salePrice, player.id]
            );

            const updated = await client.query(
                `UPDATE numbers
                 SET status = 'sold', sold_price = $1
                 WHERE id = $2 AND player_id = $3
                 RETURNING id, number, rarity, condition,
                           characteristics, status, sold_price, created_at`,
                [salePrice, numberId, player.id]
            );

            await client.query(
                `INSERT INTO transactions
                    (player_id, amount, type, description)
                 VALUES ($1, $2, 'sale', $3)`,
                [player.id, salePrice, `Продажа номера ${number.number}`]
            );

            await advanceDailyTask(client, player.id, "sell_1");

            return {
                duplicate: false,
                soldPrice: salePrice,
                balance: Number(balanceResult.rows[0].balance),
                number: formatNumber(updated.rows[0]),
                dailyTasks: await getDailyTasks(client, player.id)
            };
        });

        res.json({ success: true, ...result });
    } catch (error) {
        return sendError(res, error, "Не удалось продать номер");
    }
});

// ========================================
// УХОД ЗА НОМЕРОМ
// ========================================

app.post("/api/numbers/:id/care", async (req, res) => {
    try {
        const user = requireTelegramUser(req);
        const numberId = req.params.id;
        const careType = req.body?.careType;
        const level = req.body?.level;
        const requestId = req.body?.requestId;

        if (!/^[1-9]\d*$/.test(numberId)) {
            throw new HttpError(400, "Некорректный ID номера");
        }

        if (!Object.prototype.hasOwnProperty.call(CARE_CONFIG, careType)) {
            throw new HttpError(400, "Неизвестный вид ухода");
        }

        if (
            typeof requestId !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)
        ) {
            throw new HttpError(400, "Некорректный идентификатор запроса");
        }

        let selectedLevel = 1;

        if (careType === "full") {
            selectedLevel = 1;
        } else {
            if (![1, 2, 3].includes(Number(level))) {
                throw new HttpError(400, "Выбери уровень ухода от 1 до 3");
            }

            selectedLevel = Number(level);
        }

        const price = CARE_CONFIG[careType].prices[selectedLevel - 1];

        const result = await withTransaction(async client => {
            const player = await getPlayerForUpdate(client, user);

            const numberResult = await client.query(
                `SELECT id, number, rarity, condition,
                        characteristics, status, sold_price, created_at
                 FROM numbers
                 WHERE id = $1 AND player_id = $2
                 FOR UPDATE`,
                [numberId, player.id]
            );

            if (!numberResult.rows.length) {
                throw new HttpError(404, "Номер не найден");
            }

            const number = numberResult.rows[0];
            const saved = number.characteristics || {};
            const meta = saved._meta || {};

            const careRequests = Array.isArray(meta.careRequests)
                ? meta.careRequests
                : [];

            if (careRequests.includes(requestId)) {
                return {
                    duplicate: true,
                    balance: Number(player.balance),
                    number: formatNumber(number)
                };
            }

            if (number.status !== "stored") {
                throw new HttpError(409, "Ухаживать можно только за номером в хранилище");
            }

            if (Number(player.balance) < price) {
                throw new HttpError(400, "Недостаточно монет для ухода", {
                    balance: Number(player.balance),
                    required: price
                });
            }

            const outcome = randomCareOutcome();

            const updatedCharacteristics = applyCare(
                saved,
                careType,
                selectedLevel,
                outcome
            );

            const condition = calculateCondition(updatedCharacteristics);

            const updatedMeta = {
                ...meta,
                careRequests: [...careRequests, requestId].slice(-100)
            };

            const finalCharacteristics = {
                ...saved,
                ...updatedCharacteristics,
                _meta: updatedMeta
            };

            const balanceResult = await client.query(
                `UPDATE players
                 SET balance = balance - $1
                 WHERE id = $2 AND balance >= $1
                 RETURNING balance`,
                [price, player.id]
            );

            if (!balanceResult.rows.length) {
                throw new HttpError(400, "Недостаточно монет для ухода");
            }

            const updatedNumber = await client.query(
                `UPDATE numbers
                 SET characteristics = $1::jsonb,
                     condition = $2
                 WHERE id = $3 AND player_id = $4
                 RETURNING id, number, rarity, condition,
                           characteristics, status, sold_price, created_at`,
                [
                    JSON.stringify(finalCharacteristics),
                    condition,
                    numberId,
                    player.id
                ]
            );

            const careName = CARE_CONFIG[careType].name;

            await client.query(
                `INSERT INTO transactions
                    (player_id, amount, type, description)
                 VALUES ($1, $2, 'number_care', $3)`,
                [
                    player.id,
                    -price,
                    `${careName} номера ${number.number}. ${outcome.name}`
                ]
            );

            return {
                duplicate: false,
                careType,
                careName,
                level: selectedLevel,
                price,
                outcome: outcome.id,
                outcomeName: outcome.name,
                balance: Number(balanceResult.rows[0].balance),
                number: formatNumber(updatedNumber.rows[0])
            };
        });

        res.json({ success: true, ...result });
    } catch (error) {
        return sendError(res, error, "Не удалось выполнить уход за номером");
    }
});

// ========================================
// ПОКУПКА МЕСТА ХРАНИЛИЩА
// ========================================

app.post("/api/storage/purchase", async (req, res) => {
    try {
        const user = requireTelegramUser(req);
        const requestId = req.body?.requestId;

        if (
            typeof requestId !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)
        ) {
            throw new HttpError(400, "Некорректный идентификатор покупки");
        }

        const result = await withTransaction(async client => {
            const player = await getPlayerForUpdate(client, user);

            const existing = await client.query(
                `SELECT slot_number, price
                 FROM storage_purchases
                 WHERE player_id = $1 AND request_id = $2`,
                [player.id, requestId]
            );

            if (existing.rows.length) {
                return {
                    duplicate: true,
                    purchasedSlot: Number(existing.rows[0].slot_number),
                    purchasePrice: Number(existing.rows[0].price),
                    balance: Number(player.balance),
                    storageSlots: Number(player.storage_slots)
                };
            }

            const currentSlots = Number(player.storage_slots);

            if (currentSlots >= STORAGE_MAX_SLOTS) {
                throw new HttpError(400, "Все места хранилища уже открыты");
            }

            const nextSlot = currentSlots + 1;
            const price = STORAGE_PRICES[nextSlot];

            if (!price) {
                throw new HttpError(400, "Не удалось определить цену места");
            }

            if (Number(player.balance) < price) {
                throw new HttpError(400, "Недостаточно монет для покупки места", {
                    balance: Number(player.balance),
                    required: price,
                    nextSlot
                });
            }

            const updated = await client.query(
                `UPDATE players
                 SET balance = balance - $1, storage_slots = $2
                 WHERE id = $3 AND balance >= $1
                 RETURNING balance, storage_slots`,
                [price, nextSlot, player.id]
            );

            await client.query(
                `INSERT INTO storage_purchases
                    (player_id, request_id, slot_number, price)
                 VALUES ($1, $2, $3, $4)`,
                [player.id, requestId, nextSlot, price]
            );

            await client.query(
                `INSERT INTO transactions
                    (player_id, amount, type, description)
                 VALUES ($1, $2, 'storage_purchase', $3)`,
                [
                    player.id,
                    -price,
                    `Покупка места хранилища №${nextSlot}`
                ]
            );

            return {
                duplicate: false,
                purchasedSlot: nextSlot,
                purchasePrice: price,
                balance: Number(updated.rows[0].balance),
                storageSlots: Number(updated.rows[0].storage_slots)
            };
        });

        res.json({ success: true, ...result });
    } catch (error) {
        return sendError(res, error, "Не удалось купить место хранилища");
    }
});

// ========================================
// ПОКУПКА УЛУЧШЕНИЯ
// ========================================

app.post("/api/upgrades/purchase", async (req, res) => {
    try {
        const user = requireTelegramUser(req);
        const branch = req.body?.branch;
        const requestId = req.body?.requestId;

        if (!Object.prototype.hasOwnProperty.call(UPGRADE_CONFIG, branch)) {
            throw new HttpError(400, "Неизвестная ветка прокачки");
        }

        if (
            typeof requestId !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)
        ) {
            throw new HttpError(400, "Некорректный идентификатор покупки");
        }

        const config = UPGRADE_CONFIG[branch];

        const result = await withTransaction(async client => {
            const player = await getPlayerForUpdate(client, user);

            const existing = await client.query(
                `SELECT branch, level, bonus, price
                 FROM upgrade_purchases
                 WHERE player_id = $1 AND request_id = $2`,
                [player.id, requestId]
            );

            if (existing.rows.length) {
                const purchase = existing.rows[0];

                return {
                    duplicate: true,
                    branch: purchase.branch,
                    branchName: UPGRADE_CONFIG[purchase.branch].name,
                    purchasedLevel: Number(purchase.level),
                    bonus: Number(purchase.bonus),
                    price: Number(purchase.price),
                    balance: Number(player.balance),
                    upgrades: getUpgradeState(player)
                };
            }

            const currentLevel = Number(player[config.column] || 0);

            if (currentLevel >= 5) {
                throw new HttpError(400, "Все уровни этой ветки уже открыты");
            }

            const nextLevel = currentLevel + 1;
            const price = config.prices[currentLevel];
            const bonus = config.bonuses[currentLevel];

            if (Number(player.balance) < price) {
                throw new HttpError(400, "Недостаточно монет для улучшения", {
                    balance: Number(player.balance),
                    required: price,
                    branch,
                    nextLevel
                });
            }

            const updated = await client.query(
                `UPDATE players
                 SET balance = balance - $1,
                     ${config.column} = $2
                 WHERE id = $3 AND balance >= $1
                 RETURNING balance, speed_level, luck_level`,
                [price, nextLevel, player.id]
            );

            if (!updated.rows.length) {
                throw new HttpError(400, "Недостаточно монет для улучшения");
            }

            await client.query(
                `INSERT INTO upgrade_purchases
                    (player_id, request_id, branch, level, bonus, price)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [player.id, requestId, branch, nextLevel, bonus, price]
            );

            await client.query(
                `INSERT INTO transactions
                    (player_id, amount, type, description)
                 VALUES ($1, $2, 'upgrade_purchase', $3)`,
                [
                    player.id,
                    -price,
                    `Прокачка "${config.name}", уровень ${nextLevel}`
                ]
            );

            const updatedPlayer = {
                ...player,
                balance: updated.rows[0].balance,
                speed_level: updated.rows[0].speed_level,
                luck_level: updated.rows[0].luck_level
            };

            return {
                duplicate: false,
                branch,
                branchName: config.name,
                purchasedLevel: nextLevel,
                bonus,
                price,
                balance: Number(updated.rows[0].balance),
                upgrades: getUpgradeState(updatedPlayer)
            };
        });

        res.json({ success: true, ...result });
    } catch (error) {
        return sendError(res, error, "Не удалось купить улучшение");
    }
});

// ========================================
// ЗАПУСК СЕРВЕРА
// ========================================

async function startServer() {
    try {
        if (!process.env.DATABASE_URL) {
            throw new Error("DATABASE_URL не задан");
        }

        if (!process.env.BOT_TOKEN) {
            throw new Error("BOT_TOKEN не задан");
        }

        await pool.query("SELECT 1");

        const schemaPath = path.join(__dirname, "database", "schema.sql");
        const schema = fs.readFileSync(schemaPath, "utf8");

        await pool.query(schema);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS daily_login_rewards (
                id BIGSERIAL PRIMARY KEY,
                player_id BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
                reward_date DATE NOT NULL DEFAULT CURRENT_DATE,
                amount INTEGER NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                UNIQUE (player_id, reward_date)
            )
        `);

        console.log("PostgreSQL подключена");
        console.log("Таблицы базы данных проверены");
        console.log("Telegram авторизация подготовлена");
        console.log("Генератор номеров подключён");
        console.log("Сохранение номеров подключено");
        console.log("Продажа номеров подключена");
        console.log("Уход за номерами подключён");
        console.log("Расчёт состояния номеров подключён");
        console.log("Покупка мест хранилища подключена");
        console.log("Система прокачки подключена");
        console.log("Ежедневные задания подключены");
        console.log("Ежедневный бонус подключён");

        const PORT = process.env.PORT || 3000;

        app.listen(PORT, "0.0.0.0", () => {
            console.log(`Game server started on port ${PORT}`);
        });
    } catch (error) {
        console.error("Ошибка запуска:", error);
        process.exit(1);
    }
}

startServer();
