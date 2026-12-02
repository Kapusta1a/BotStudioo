require("dotenv").config();

const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const { Bot, Keyboard, session } = require("grammy");
const { Pool } = require("pg");

const token = process.env.BOT_TOKEN;
if (!token) throw new Error("BOT_TOKEN is required. Add it in the hosting environment.");

const adminIds = new Set(
  (process.env.ADMIN_IDS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PG_SSL === "true" ? { rejectUnauthorized: false } : undefined,
  connectionTimeoutMillis: 10000
});

const bot = new Bot(token);

const mainKeyboard = new Keyboard()
  .text("🛠 Заказать бота").text("📦 Наши услуги").row()
  .text("💼 Портфолио").text("✉️ Связаться")
  .resized();

const cancelKeyboard = new Keyboard().text("❌ Отмена").resized();

const steps = [
  { key: "kind", question: "Какой бот вам нужен? Например: магазин, запись клиентов, AI-помощник или свой вариант." },
  { key: "description", question: "Опишите, что бот должен делать. Можно простыми словами." },
  { key: "budget", question: "Какой примерный бюджет? Можно написать «пока не знаю»." },
  { key: "deadline", question: "Когда нужен готовый бот? Например: за неделю, к определённой дате или без спешки." },
  { key: "contact", question: "Оставьте контакт для связи: @username или удобный способ связаться." }
];

bot.use(session({
  initial: () => ({ order: null, step: 0 })
}));

function isAdmin(ctx) {
  return adminIds.has(String(ctx.from?.id));
}

async function saveRequest(user, order) {
  const result = await pool.query(
    `INSERT INTO requests
      (telegram_user_id, username, first_name, project_type, description, budget, deadline, contact)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     RETURNING id, created_at`,
    [
      String(user.id),
      user.username || null,
      user.first_name || null,
      order.kind,
      order.description,
      order.budget,
      order.deadline,
      order.contact
    ]
  );
  return result.rows[0];
}

function formatRequest(row) {
  return [
    `Заявка #${row.id}`,
    `Тип: ${row.project_type}`,
    `Описание: ${row.description}`,
    `Бюджет: ${row.budget}`,
    `Сроки: ${row.deadline}`,
    `Контакт: ${row.contact}`,
    `Telegram ID: ${row.telegram_user_id}`,
    `Username: ${row.username ? "@" + row.username : "не указан"}`
  ].join("\n");
}

bot.command("start", async (ctx) => {
  ctx.session.order = null;
  ctx.session.step = 0;
  await ctx.reply(
    "Привет! Это BOT STUDIO 🤖\n\nПомогаем создавать Telegram-ботов для бизнеса и личных проектов. Выберите, что вас интересует:",
    { reply_markup: mainKeyboard }
  );
});

bot.command("cancel", async (ctx) => {
  ctx.session.order = null;
  ctx.session.step = 0;
  await ctx.reply("Заявка отменена. Если захотите начать заново — нажмите «Заказать бота».", {
    reply_markup: mainKeyboard
  });
});

bot.command("requests", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Эта команда доступна только администратору.");
  const result = await pool.query(
    "SELECT * FROM requests ORDER BY created_at DESC LIMIT 10"
  );
  if (!result.rowCount) return ctx.reply("Заявок пока нет.");
  for (const row of result.rows) {
    await ctx.reply(formatRequest(row));
  }
});

bot.hears("🛠 Заказать бота", async (ctx) => {
  ctx.session.order = {};
  ctx.session.step = 0;
  await ctx.reply(steps[0].question, { reply_markup: cancelKeyboard });
});

bot.hears("📦 Наши услуги", async (ctx) => {
  await ctx.reply(
    "Наши услуги:\n\n• Telegram-боты для магазинов и каталогов\n• Боты для записи клиентов и заявок\n• Боты поддержки и FAQ\n• Интеграции с таблицами и внешними сервисами\n• AI-помощники\n\nСтоимость и сроки оцениваем после обсуждения задачи."
  );
});

bot.hears("💼 Портфолио", async (ctx) => {
  await ctx.reply(
    "Портфолио BOT STUDIO сейчас формируется. Готовые демонстрационные проекты появятся здесь. Хотите обсудить свою идею — нажмите «Заказать бота»."
  );
});

bot.hears("✉️ Связаться", async (ctx) => {
  await ctx.reply("Чтобы связаться с нами, оставьте заявку через кнопку «Заказать бота». Мы ответим по указанному вами контакту.");
});

bot.hears("❌ Отмена", async (ctx) => {
  ctx.session.order = null;
  ctx.session.step = 0;
  await ctx.reply("Хорошо, остановил заполнение заявки.", { reply_markup: mainKeyboard });
});

bot.on("message:text", async (ctx) => {
  if (!ctx.session.order) return;
  const value = ctx.message.text.trim();
  if (!value) return ctx.reply("Отправьте, пожалуйста, текстовый ответ.");
  const step = steps[ctx.session.step];
  ctx.session.order[step.key] = value;
  ctx.session.step += 1;

  if (ctx.session.step < steps.length) {
    return ctx.reply(steps[ctx.session.step].question, { reply_markup: cancelKeyboard });
  }

  try {
    const saved = await saveRequest(ctx.from, ctx.session.order);
    const summary = formatRequest({
      ...saved,
      ...ctx.session.order,
      telegram_user_id: String(ctx.from.id),
      username: ctx.from.username
    });

    await ctx.reply(
      `Спасибо! Заявка #${saved.id} принята 🤝\n\nМы изучим задачу и свяжемся с вами по указанному контакту.`,
      { reply_markup: mainKeyboard }
    );

    for (const adminId of adminIds) {
      try {
        await bot.api.sendMessage(adminId, "🔔 Новая заявка BOT STUDIO\n\n" + summary);
      } catch (error) {
        console.error("Could not notify admin", adminId, error.message);
      }
    }
  } catch (error) {
    console.error("Could not save request:", error);
    await ctx.reply("Не удалось сохранить заявку. Попробуйте позже или напишите нам ещё раз.", {
      reply_markup: mainKeyboard
    });
  } finally {
    ctx.session.order = null;
    ctx.session.step = 0;
  }
});

bot.catch((error) => console.error("Bot error:", error));

async function start() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS requests (
      id BIGSERIAL PRIMARY KEY,
      telegram_user_id TEXT NOT NULL,
      username TEXT,
      first_name TEXT,
      project_type TEXT NOT NULL,
      description TEXT NOT NULL,
      budget TEXT NOT NULL,
      deadline TEXT NOT NULL,
      contact TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const publicDir = path.resolve(__dirname, "..", "public");
  const mimeTypes = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".txt": "text/plain; charset=utf-8",
    ".xml": "application/xml; charset=utf-8"
  };

  const server = http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url, "http://localhost");
    if (requestUrl.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true, service: "bot-studio" }));
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "allow": "GET, HEAD" });
      return res.end("Method not allowed");
    }

    let pathname;
    try {
      pathname = decodeURIComponent(requestUrl.pathname);
    } catch {
      res.writeHead(400);
      return res.end("Bad request");
    }

    const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\\/+/, "");
    const filePath = path.resolve(publicDir, relativePath);
    if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
      res.writeHead(403);
      return res.end("Forbidden");
    }

    try {
      const body = await fs.readFile(filePath);
      const contentType = mimeTypes[path.extname(filePath).toLowerCase()] || "application/octet-stream";
      res.writeHead(200, {
        "content-type": contentType,
        "cache-control": filePath.endsWith(".html") ? "no-cache" : "public, max-age=3600"
      });
      return res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      return res.end("Not found");
    }
  });

  const port = Number(process.env.PORT || 10000);
  server.listen(port, "0.0.0.0", () => {
    console.log(`Health server listening on ${port}`);
  });

  await bot.start({
    onStart: (info) => console.log(`Bot @${info.username} started`)
  });
}

start().catch((error) => {
  console.error("Startup failed:", error);
  process.exit(1);
});

async function shutdown() {
  try { await bot.stop(); } catch {}
  try { await pool.end(); } catch {}
  process.exit(0);
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
