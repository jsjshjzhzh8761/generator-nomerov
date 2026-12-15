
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

const STORAGE_PRICES = {
    2: 25000,
    3: 100000,
    4: 350000,
    5: 1000000
};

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
        throw new HttpError(
            401,
            "Не удалось подтвердить данные Telegram"
        );
    }

    return user;
}

// ========================================
// ФОРМАТИРОВАНИЕ НОМЕРА
// ========================================

function formatNumber(row) {
    const saved = row.characteristics || {};
    const meta = saved._meta || {};

    const rarity = RARITIES.find(
        item => item.id === row.rarity
    );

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

        condition: row.condition,
        status: row.status,

        combinationType: meta.combinationType || null,
        specialLetterSeries: meta.specialLetterSeries || false,

        characteristics: {
            cleanliness: saved.cleanliness,
            wear: saved.wear,
            age: saved.age,
            preservation: saved.preservation
        },

        soldPrice: row.sold_price == null
            ? null
            : Number(row.sold_price),

        createdAt: new Date(row.created_at).toISOString()
    };
}

// ========================================
// ЦЕНА ПРОДАЖИ
// ========================================

function calculateSalePrice(row) {
    const saved = row.characteristics || {};
    const meta = saved._meta || {};

    const rarity = RARITIES.find(
        item => item.id === row.rarity
    );

    const min = Number(
        meta.baseSellPrice?.min ?? rarity?.sellMin
    );

    const max = Number(
        meta.baseSellPrice?.max ?? rarity?.sellMax
    );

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
// АВТОРИЗАЦИЯ И ЗАГРУЗКА ИГРОКА
// ========================================

app.post("/api/auth", async (req, res) => {
    try {
        const user = requireTelegramUser(req);

        const data = await withTransaction(async client => {
            const playerResult = await client.query(
                `INSERT INTO players
                    (telegram_id, username, first_name)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (telegram_id)
                 DO UPDATE SET
                    username = EXCLUDED.username,
                    first_name = EXCLUDED.first_name
                 RETURNING id, telegram_id, username,
                           first_name, balance, storage_slots`,
                [
                    String(user.id),
                    user.username || null,
                    user.first_name || null
                ]
            );

            const player = playerResult.rows[0];

            const pendingResult = await client.query(
                `SELECT id, number, rarity, condition,
                        characteristics, status, sold_price, created_at
                 FROM numbers
                 WHERE player_id = $1 AND status = 'pending'
                 ORDER BY id DESC
                 LIMIT 1`,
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

            return {
                player: {
                    ...player,
                    balance: Number(player.balance),
                    storage_slots: Number(player.storage_slots)
                },

                pendingNumber: pendingResult.rows.length
                    ? formatNumber(pendingResult.rows[0])
                    : null,

                storedNumbers: storedResult.rows.map(formatNumber),

                storageUsed: storedResult.rows.length,

                storageSlots: Number(player.storage_slots)
            };
        });

        res.json({
            success: true,
            ...data
        });

    } catch (error) {
        return sendError(
            res,
            error,
            "Ошибка загрузки профиля"
        );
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
            throw new HttpError(
                400,
                "Некорректный идентификатор запроса"
            );
        }

        const result = await withTransaction(async client => {
            const playerResult = await client.query(
                `INSERT INTO players
                    (telegram_id, username, first_name)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (telegram_id)
                 DO UPDATE SET
                    username = EXCLUDED.username,
                    first_name = EXCLUDED.first_name
                 RETURNING id, balance`,
                [
                    String(user.id),
                    user.username || null,
                    user.first_name || null
                ]
            );

            const player = playerResult.rows[0];

            const existingResult = await client.query(
                `SELECT id, number, rarity, condition,
                        characteristics, status, sold_price, created_at
                 FROM numbers
                 WHERE player_id = $1
                   AND generation_request_id = $2`,
                [player.id, requestId]
            );

            if (existingResult.rows.length > 0) {
                return {
                    duplicate: true,
                    balance: Number(player.balance),
                    number: formatNumber(existingResult.rows[0])
                };
            }

            const pendingResult = await client.query(
                `SELECT id
                 FROM numbers
                 WHERE player_id = $1 AND status = 'pending'
                 LIMIT 1`,
                [player.id]
            );

            if (pendingResult.rows.length > 0) {
                throw new HttpError(
                    409,
                    "Сначала сохрани или продай предыдущий номер"
                );
            }

            if (Number(player.balance) < GENERATION_COST) {
                throw new HttpError(
                    400,
                    "Недостаточно монет для генерации",
                    {
                        balance: Number(player.balance),
                        required: GENERATION_COST
                    }
                );
            }

            const generated = generateNumber();

            const balanceResult = await client.query(
                `UPDATE players
                 SET balance = balance - $1
                 WHERE id = $2 AND balance >= $1
                 RETURNING balance`,
                [GENERATION_COST, player.id]
            );

            if (balanceResult.rows.length === 0) {
                throw new HttpError(400, "Недостаточно монет");
            }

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

            const numberResult = await client.query(
                `INSERT INTO numbers
                    (
                        player_id, number, rarity, condition,
                        characteristics, status, generation_request_id
                    )
                 VALUES ($1, $2, $3, $4, $5::jsonb, 'pending', $6)
                 RETURNING id, number, rarity, condition,
                           characteristics, status, sold_price, created_at`,
                [
                    player.id,
                    generated.number,
                    generated.rarity,
                    "unclassified",
                    JSON.stringify(savedCharacteristics),
                    requestId
                ]
            );

            await client.query(
                `INSERT INTO transactions
                    (player_id, amount, type, description)
                 VALUES ($1, $2, $3, $4)`,
                [
                    player.id,
                    -GENERATION_COST,
                    "generation",
                    `Генерация номера ${generated.number}`
                ]
            );

            return {
                duplicate: false,
                cost: GENERATION_COST,
                balance: Number(balanceResult.rows[0].balance),
                number: formatNumber(numberResult.rows[0])
            };
        });

        res.status(result.duplicate ? 200 : 201).json({
            success: true,
            ...result
        });

    } catch (error) {
        return sendError(
            res,
            error,
            "Не удалось выполнить генерацию"
        );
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
            const playerResult = await client.query(
                `SELECT id, balance, storage_slots
                 FROM players
                 WHERE telegram_id = $1
                 FOR UPDATE`,
                [String(user.id)]
            );

            if (playerResult.rows.length === 0) {
                throw new HttpError(404, "Игрок не найден");
            }

            const player = playerResult.rows[0];

            const numberResult = await client.query(
                `SELECT id, number, rarity, condition,
                        characteristics, status, sold_price, created_at
                 FROM numbers
                 WHERE id = $1 AND player_id = $2
                 FOR UPDATE`,
                [numberId, player.id]
            );

            if (numberResult.rows.length === 0) {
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
                    number: formatNumber(number)
                };
            }

            if (number.status !== "pending") {
                throw new HttpError(
                    409,
                    "Этот номер уже был продан"
                );
            }

            if (
                storageSlots < 1 ||
                storageSlots > STORAGE_MAX_SLOTS ||
                storageUsed >= storageSlots
            ) {
                throw new HttpError(
                    409,
                    "В хранилище нет свободных мест",
                    { storageUsed, storageSlots }
                );
            }

            const updated = await client.query(
                `UPDATE numbers
                 SET status = 'stored'
                 WHERE id = $1 AND player_id = $2
                 RETURNING id, number, rarity, condition,
                           characteristics, status, sold_price, created_at`,
                [numberId, player.id]
            );

            return {
                duplicate: false,
                balance: Number(player.balance),
                storageUsed: storageUsed + 1,
                storageSlots,
                number: formatNumber(updated.rows[0])
            };
        });

        res.json({
            success: true,
            ...result
        });

    } catch (error) {
        return sendError(
            res,
            error,
            "Не удалось сохранить номер"
        );
    }
});

// ========================================
// ПРОДАЖА ВЫПАВШЕГО ИЛИ СОХРАНЁННОГО НОМЕРА
// ========================================

app.post("/api/numbers/:id/sell", async (req, res) => {
    try {
        const user = requireTelegramUser(req);
        const numberId = req.params.id;

        if (!/^[1-9]\d*$/.test(numberId)) {
            throw new HttpError(400, "Некорректный ID номера");
        }

        const result = await withTransaction(async client => {
            const playerResult = await client.query(
                `SELECT id, balance
                 FROM players
                 WHERE telegram_id = $1
                 FOR UPDATE`,
                [String(user.id)]
            );

            if (playerResult.rows.length === 0) {
                throw new HttpError(404, "Игрок не найден");
            }

            const player = playerResult.rows[0];

            const numberResult = await client.query(
                `SELECT id, number, rarity, condition,
                        characteristics, status, sold_price, created_at
                 FROM numbers
                 WHERE id = $1 AND player_id = $2
                 FOR UPDATE`,
                [numberId, player.id]
            );

            if (numberResult.rows.length === 0) {
                throw new HttpError(404, "Номер не найден");
            }

            const number = numberResult.rows[0];

            if (number.status === "sold") {
                return {
                    duplicate: true,
                    balance: Number(player.balance),
                    soldPrice: Number(number.sold_price),
                    number: formatNumber(number)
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
                 SET status = 'sold',
                     sold_price = $1
                 WHERE id = $2 AND player_id = $3
                 RETURNING id, number, rarity, condition,
                           characteristics, status, sold_price, created_at`,
                [salePrice, numberId, player.id]
            );

            await client.query(
                `INSERT INTO transactions
                    (player_id, amount, type, description)
                 VALUES ($1, $2, $3, $4)`,
                [
                    player.id,
                    salePrice,
                    "sale",
                    `Продажа номера ${number.number}`
                ]
            );

            return {
                duplicate: false,
                soldPrice: salePrice,
                balance: Number(balanceResult.rows[0].balance),
                number: formatNumber(updated.rows[0])
            };
        });

        res.json({
            success: true,
            ...result
        });

    } catch (error) {
        return sendError(
            res,
            error,
            "Не удалось продать номер"
        );
    }
});

// ========================================
// ПОКУПКА МЕСТА В ХРАНИЛИЩЕ
// ========================================

app.post("/api/storage/purchase", async (req, res) => {
    try {
        const user = requireTelegramUser(req);
        const requestId = req.body?.requestId;

        if (
            typeof requestId !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)
        ) {
            throw new HttpError(
                400,
                "Некорректный идентификатор покупки"
            );
        }

        const result = await withTransaction(async client => {
            // Блокируем профиль, чтобы две покупки одновременно
            // не смогли открыть одно и то же место.
            const playerResult = await client.query(
                `SELECT id, balance, storage_slots
                 FROM players
                 WHERE telegram_id = $1
                 FOR UPDATE`,
                [String(user.id)]
            );

            if (playerResult.rows.length === 0) {
                throw new HttpError(404, "Игрок не найден");
            }

            const player = playerResult.rows[0];

            // Проверяем повторный запрос покупки.
            const existingPurchase = await client.query(
                `SELECT slot_number, price
                 FROM storage_purchases
                 WHERE player_id = $1 AND request_id = $2`,
                [player.id, requestId]
            );

            if (existingPurchase.rows.length > 0) {
                const purchase = existingPurchase.rows[0];

                return {
                    duplicate: true,
                    purchasedSlot: Number(purchase.slot_number),
                    purchasePrice: Number(purchase.price),
                    balance: Number(player.balance),
                    storageSlots: Number(player.storage_slots)
                };
            }

            const currentSlots = Number(player.storage_slots);

            if (
                !Number.isInteger(currentSlots) ||
                currentSlots < 1 ||
                currentSlots > STORAGE_MAX_SLOTS
            ) {
                throw new HttpError(
                    500,
                    "Некорректное состояние хранилища"
                );
            }

            if (currentSlots >= STORAGE_MAX_SLOTS) {
                throw new HttpError(
                    400,
                    "Все места хранилища уже открыты"
                );
            }

            // Покупать можно только следующее место.
            const nextSlot = currentSlots + 1;
            const price = STORAGE_PRICES[nextSlot];

            if (!Number.isSafeInteger(price)) {
                throw new HttpError(
                    500,
                    "Не удалось определить цену места"
                );
            }

            const balance = Number(player.balance);

            if (balance < price) {
                throw new HttpError(
                    400,
                    "Недостаточно монет для покупки места",
                    {
                        balance,
                        required: price,
                        nextSlot
                    }
                );
            }

            // Списываем монеты и открываем место.
            const updatedPlayer = await client.query(
                `UPDATE players
                 SET balance = balance - $1,
                     storage_slots = $2
                 WHERE id = $3 AND balance >= $1
                 RETURNING balance, storage_slots`,
                [price, nextSlot, player.id]
            );

            if (updatedPlayer.rows.length === 0) {
                throw new HttpError(
                    400,
                    "Недостаточно монет для покупки"
                );
            }

            // Записываем покупку.
            await client.query(
                `INSERT INTO storage_purchases
                    (player_id, request_id, slot_number, price)
                 VALUES ($1, $2, $3, $4)`,
                [player.id, requestId, nextSlot, price]
            );

            // Записываем списание в историю.
            await client.query(
                `INSERT INTO transactions
                    (player_id, amount, type, description)
                 VALUES ($1, $2, $3, $4)`,
                [
                    player.id,
                    -price,
                    "storage_purchase",
                    `Покупка места хранилища №${nextSlot}`
                ]
            );

            return {
                duplicate: false,
                purchasedSlot: nextSlot,
                purchasePrice: price,
                balance: Number(updatedPlayer.rows[0].balance),
                storageSlots: Number(updatedPlayer.rows[0].storage_slots)
            };
        });

        res.json({
            success: true,
            ...result
        });

    } catch (error) {
        return sendError(
            res,
            error,
            "Не удалось купить место хранилища"
        );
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

        const schemaPath = path.join(
            __dirname,
            "database",
            "schema.sql"
        );

        const schema = fs.readFileSync(schemaPath, "utf8");

        await pool.query(schema);

        console.log("PostgreSQL подключена");
        console.log("Таблицы базы данных проверены");
        console.log("Telegram авторизация подготовлена");
        console.log("Генератор номеров подключён");
        console.log("Сохранение номеров подключено");
        console.log("Продажа номеров подключена");
        console.log("Покупка мест хранилища подключена");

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
