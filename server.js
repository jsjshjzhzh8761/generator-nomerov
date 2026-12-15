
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

        if (!user || !user.id) {
            return null;
        }

        return user;
    } catch {
        return null;
    }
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
// АВТОРИЗАЦИЯ И СОСТОЯНИЕ ИГРОКА
// ========================================

app.post("/api/auth", async (req, res) => {
    try {
        const user = verifyTelegramData(req.body?.initData);

        if (!user) {
            return res.status(401).json({
                error: "Не удалось подтвердить данные Telegram"
            });
        }

        const playerResult = await pool.query(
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

        // Получаем номер, который ещё ожидает решения.
        const pendingResult = await pool.query(
            `SELECT id, number, rarity, condition,
                    characteristics, status, sold_price, created_at
             FROM numbers
             WHERE player_id = $1 AND status = 'pending'
             ORDER BY id DESC
             LIMIT 1`,
            [player.id]
        );

        // Получаем сохранённые номера.
        const storedResult = await pool.query(
            `SELECT id, number, rarity, condition,
                    characteristics, status, sold_price, created_at
             FROM numbers
             WHERE player_id = $1 AND status = 'stored'
             ORDER BY id DESC`,
            [player.id]
        );

        res.json({
            success: true,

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
        });

    } catch (error) {
        console.error("Ошибка авторизации:", error.message);

        res.status(500).json({
            error: "Внутренняя ошибка сервера"
        });
    }
});

// ========================================
// ГЕНЕРАЦИЯ НОМЕРА
// ========================================

app.post("/api/generate", async (req, res) => {
    const user = verifyTelegramData(req.body?.initData);

    if (!user) {
        return res.status(401).json({
            error: "Не удалось подтвердить данные Telegram"
        });
    }

    const requestId = req.body?.requestId;

    if (
        typeof requestId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)
    ) {
        return res.status(400).json({
            error: "Некорректный идентификатор запроса"
        });
    }

    let client;
    let transactionStarted = false;

    try {
        client = await pool.connect();

        await client.query("BEGIN");
        transactionStarted = true;

        const playerResult = await client.query(
            `INSERT INTO players
                (telegram_id, username, first_name)
             VALUES ($1, $2, $3)
             ON CONFLICT (telegram_id)
             DO UPDATE SET
                username = EXCLUDED.username,
                first_name = EXCLUDED.first_name
             RETURNING id, balance, storage_slots`,
            [
                String(user.id),
                user.username || null,
                user.first_name || null
            ]
        );

        const player = playerResult.rows[0];

        // Повторный запрос возвращает прежний результат.
        const existingResult = await client.query(
            `SELECT id, number, rarity, condition,
                    characteristics, status, sold_price, created_at
             FROM numbers
             WHERE player_id = $1
               AND generation_request_id = $2`,
            [player.id, requestId]
        );

        if (existingResult.rows.length > 0) {
            await client.query("COMMIT");
            transactionStarted = false;

            return res.json({
                success: true,
                duplicate: true,
                balance: Number(player.balance),
                number: formatNumber(existingResult.rows[0])
            });
        }

        // Нельзя создавать новый номер, пока предыдущий
        // ожидает решения игрока.
        const pendingResult = await client.query(
            `SELECT id
             FROM numbers
             WHERE player_id = $1 AND status = 'pending'
             LIMIT 1`,
            [player.id]
        );

        if (pendingResult.rows.length > 0) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(409).json({
                error: "Сначала сохрани или продай предыдущий номер",
                pendingNumberId: String(pendingResult.rows[0].id)
            });
        }

        if (Number(player.balance) < GENERATION_COST) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(400).json({
                error: "Недостаточно монет для генерации",
                balance: Number(player.balance),
                required: GENERATION_COST
            });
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
            throw new Error("Не удалось списать монеты");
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
                    player_id,
                    number,
                    rarity,
                    condition,
                    characteristics,
                    status,
                    generation_request_id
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

        await client.query("COMMIT");
        transactionStarted = false;

        res.status(201).json({
            success: true,
            cost: GENERATION_COST,
            balance: Number(balanceResult.rows[0].balance),
            number: formatNumber(numberResult.rows[0])
        });

    } catch (error) {
        if (client && transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error("Ошибка отмены:", rollbackError.message);
            }
        }

        console.error("Ошибка генерации:", error.message);

        res.status(500).json({
            error: "Не удалось выполнить генерацию"
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

// ========================================
// СОХРАНЕНИЕ НОМЕРА
// ========================================

app.post("/api/numbers/:id/keep", async (req, res) => {
    const user = verifyTelegramData(req.body?.initData);

    if (!user) {
        return res.status(401).json({
            error: "Не удалось подтвердить данные Telegram"
        });
    }

    const numberId = req.params.id;

    if (!/^[1-9]\d*$/.test(numberId)) {
        return res.status(400).json({
            error: "Некорректный ID номера"
        });
    }

    let client;
    let transactionStarted = false;

    try {
        client = await pool.connect();

        await client.query("BEGIN");
        transactionStarted = true;

        const playerResult = await client.query(
            `SELECT id, balance, storage_slots
             FROM players
             WHERE telegram_id = $1
             FOR UPDATE`,
            [String(user.id)]
        );

        if (playerResult.rows.length === 0) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(404).json({
                error: "Игрок не найден"
            });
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
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(404).json({
                error: "Номер не найден"
            });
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
            await client.query("COMMIT");
            transactionStarted = false;

            return res.json({
                success: true,
                duplicate: true,
                balance: Number(player.balance),
                storageUsed,
                storageSlots,
                number: formatNumber(number)
            });
        }

        if (number.status !== "pending") {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(409).json({
                error: "Этот номер уже был продан"
            });
        }

        if (
            storageSlots < 1 ||
            storageSlots > STORAGE_MAX_SLOTS ||
            storageUsed >= storageSlots
        ) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(409).json({
                error: "В хранилище нет свободных мест",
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

        await client.query("COMMIT");
        transactionStarted = false;

        res.json({
            success: true,
            balance: Number(player.balance),
            storageUsed: storageUsed + 1,
            storageSlots,
            number: formatNumber(updated.rows[0])
        });

    } catch (error) {
        if (client && transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error("Ошибка отмены:", rollbackError.message);
            }
        }

        console.error("Ошибка сохранения:", error.message);

        res.status(500).json({
            error: "Не удалось сохранить номер"
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

// ========================================
// ПРОДАЖА НОМЕРА
// ========================================

app.post("/api/numbers/:id/sell", async (req, res) => {
    const user = verifyTelegramData(req.body?.initData);

    if (!user) {
        return res.status(401).json({
            error: "Не удалось подтвердить данные Telegram"
        });
    }

    const numberId = req.params.id;

    if (!/^[1-9]\d*$/.test(numberId)) {
        return res.status(400).json({
            error: "Некорректный ID номера"
        });
    }

    let client;
    let transactionStarted = false;

    try {
        client = await pool.connect();

        await client.query("BEGIN");
        transactionStarted = true;

        const playerResult = await client.query(
            `SELECT id, balance
             FROM players
             WHERE telegram_id = $1
             FOR UPDATE`,
            [String(user.id)]
        );

        if (playerResult.rows.length === 0) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(404).json({
                error: "Игрок не найден"
            });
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
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(404).json({
                error: "Номер не найден"
            });
        }

        const number = numberResult.rows[0];

        if (number.status === "sold") {
            await client.query("COMMIT");
            transactionStarted = false;

            return res.json({
                success: true,
                duplicate: true,
                balance: Number(player.balance),
                soldPrice: Number(number.sold_price),
                number: formatNumber(number)
            });
        }

        if (number.status !== "pending") {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(409).json({
                error: "Этот номер уже сохранён в хранилище"
            });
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

        await client.query("COMMIT");
        transactionStarted = false;

        res.json({
            success: true,
            duplicate: false,
            soldPrice: salePrice,
            balance: Number(balanceResult.rows[0].balance),
            number: formatNumber(updated.rows[0])
        });

    } catch (error) {
        if (client && transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error("Ошибка отмены:", rollbackError.message);
            }
        }

        console.error("Ошибка продажи:", error.message);

        res.status(500).json({
            error: "Не удалось продать номер"
        });

    } finally {
        if (client) {
            client.release();
        }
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
        console.log("Восстановление игровых данных подключено");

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
