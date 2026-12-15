
const express = require("express");
const path = require("path");
const fs = require("fs");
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

// Проверка состояния сервера
app.get("/health", (req, res) => {
    res.json({ status: "ok" });
});

// Информация об игре
app.get("/api/status", (req, res) => {
    res.json({
        status: "online",
        game: "ГЕНЕРАТОР НОМЕРОВ",
        version: "1.0.0"
    });
});

// Запуск сервера и подготовка базы данных
async function startServer() {
    try {
        if (!process.env.DATABASE_URL) {
            throw new Error("DATABASE_URL не задан");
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
