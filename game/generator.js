
const crypto = require("crypto");

// Основная экономика игры
const STARTING_BALANCE = 25_000;
const GENERATION_COST = 10_000;

// 1 000 000 условных единиц позволяют точно
// представить даже шанс 0,005%.
const TOTAL_CHANCE_UNITS = 1_000_000;

// Базовые шансы и диапазоны продажи
const RARITIES = [
    {
        id: "common",
        name: "Обычный",
        chance: 65,
        chanceUnits: 650_000,
        sellMin: 5_000,
        sellMax: 15_000
    },
    {
        id: "uncommon",
        name: "Необычный",
        chance: 27,
        chanceUnits: 270_000,
        sellMin: 15_000,
        sellMax: 30_000
    },
    {
        id: "beautiful",
        name: "Красивый",
        chance: 7.5,
        chanceUnits: 75_000,
        sellMin: 30_000,
        sellMax: 60_000
    },
    {
        id: "rare",
        name: "Редкий",
        chance: 0.45,
        chanceUnits: 4_500,
        sellMin: 60_000,
        sellMax: 125_000
    },
    {
        id: "epic",
        name: "Эпический",
        chance: 0.045,
        chanceUnits: 450,
        sellMin: 125_000,
        sellMax: 250_000
    },
    {
        id: "legendary",
        name: "Легендарный",
        chance: 0.005,
        chanceUnits: 50,
        sellMin: 250_000,
        sellMax: 1_000_000
    }
];

// Проверяем, что сумма шансов равна 100%.
const totalConfiguredChance = RARITIES.reduce(
    (sum, rarity) => sum + rarity.chanceUnits,
    0
);

if (totalConfiguredChance !== TOTAL_CHANCE_UNITS) {
    throw new Error("Ошибка: сумма шансов редкости не равна 100%");
}

// Разрешённые буквы российских автомобильных номеров
const LETTERS = "АВЕКМНОРСТУХ";

function randomInt(min, max) {
    if (
        !Number.isSafeInteger(min) ||
        !Number.isSafeInteger(max) ||
        max < min
    ) {
        throw new RangeError("Некорректный диапазон случайного числа");
    }

    return crypto.randomInt(min, max + 1);
}

// Выбираем редкость по базовым шансам
function generateRarity() {
    const roll = crypto.randomInt(0, TOTAL_CHANCE_UNITS);

    let cumulativeChance = 0;

    for (const rarity of RARITIES) {
        cumulativeChance += rarity.chanceUnits;

        if (roll < cumulativeChance) {
            return { ...rarity };
        }
    }

    throw new Error("Не удалось определить редкость номера");
}

// Создаём буквенную комбинацию
function generateLetters() {
    return Array.from({ length: 3 }, () => {
        return LETTERS[randomInt(0, LETTERS.length - 1)];
    });
}

// Определяем тип цифровой комбинации
function analyzeDigits(digits) {
    const [a, b, c] = digits.split("").map(Number);

    if (a === b && b === c) {
        return "triple";
    }

    if (b === 0 && c === 0) {
        return "round";
    }

    if (a === c && a !== b) {
        return "mirror";
    }

    if (b === a + 1 && c === b + 1) {
        return "sequence";
    }

    if (a === b || b === c || a === c) {
        return "pair";
    }

    return "regular";
}

// Создаём номер формата А777АА 77
function createNumber() {
    const letters = generateLetters();

    const digits = String(randomInt(1, 999)).padStart(3, "0");

    const region = String(randomInt(1, 99)).padStart(2, "0");

    return {
        value: `${letters[0]}${digits}${letters[1]}${letters[2]} ${region}`,
        letters: letters.join(""),
        digits,
        region,
        combinationType: analyzeDigits(digits),
        specialLetterSeries:
            letters[0] === letters[1] &&
            letters[1] === letters[2]
    };
}

// Генерируем характеристики номера
function generateCharacteristics() {
    return {
        cleanliness: randomInt(0, 100),
        wear: randomInt(0, 100),
        age: randomInt(0, 30),
        preservation: randomInt(0, 100)
    };
}

// Главная функция генерации
function generateNumber() {
    const plate = createNumber();
    const rarity = generateRarity();

    return {
        number: plate.value,
        letters: plate.letters,
        digits: plate.digits,
        region: plate.region,

        rarity: rarity.id,
        rarityName: rarity.name,
        rarityChance: rarity.chance,

        baseSellPrice: {
            min: rarity.sellMin,
            max: rarity.sellMax
        },

        combinationType: plate.combinationType,
        specialLetterSeries: plate.specialLetterSeries,

        characteristics: generateCharacteristics(),

        createdAt: new Date().toISOString()
    };
}

module.exports = {
    STARTING_BALANCE,
    GENERATION_COST,
    RARITIES,
    generateNumber,
    generateRarity,
    generateCharacteristics
};
