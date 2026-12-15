
const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { Pool } = require("pg");

const app = express();

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.NODE_ENV === "production"
        ? { rejectUnauthorized: false }
        : undefined
});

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

// Проверка подлинности данных Telegram
function verifyTelegramData(initData) {
    const botToken = process.env.BOT_TOKEN;

    if (!botToken || !initData) {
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

// Авторизация и регистрация игрока
app.post("/api/auth", async (req, res) => {
    try {
        const initData = req.body?.initData;
        const user = verifyTelegramData(initData);

        if (!user) {
            return res.status(401).json({
                error: "Не удалось подтвердить данные Telegram"
            });
        }

        const result = await pool.query(
            `INSERT INTO players
                (telegram_id, username, first_name)
             VALUES ($1, $2, $3)
             ON CONFLICT (telegram_id)
             DO UPDATE SET
                username = EXCLUDED.username,
                first_name = EXCLUDED.first_name
             RETURNING id, telegram_id, username, first_name, balance`,
            [
                String(user.id),
                user.username || null,
                user.first_name || null
            ]
        );

        res.json({
            success: true,
            player: result.rows[0]
        });

    } catch (error) {
        console.error("Ошибка авторизации:", error.message);

        res.status(500).json({
            error: "Внутренняя ошибка сервера"
        });
    }
});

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
