
const express = require("express");
const path = require("path");

const app = express();

app.use(express.json());

// Интерфейс Telegram Mini App
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/status", (req, res) => {
    res.json({
        status: "online",
        game: "ГЕНЕРАТОР НОМЕРОВ",
        version: "1.0.0"
    });
});

app.get("/health", (req, res) => {
    res.json({ status: "ok" });
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, "0.0.0.0", () => {
    console.log(`Game server started on port ${PORT}`);
});
