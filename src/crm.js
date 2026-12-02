require("dotenv").config();

const http = require("node:http");
const { Bot, Keyboard } = require("grammy");
const { Pool } = require("pg");

const token = process.env.CRM_BOT_TOKEN;
if (!token) throw new Error("CRM_BOT_TOKEN is required.");

const adminIds = new Set(
  (process.env.CRM_ADMIN_IDS || process.env.ADMIN_IDS || "")
    .split(",").map((value) => value.trim()).filter(Boolean)
);
if (!adminIds.size) throw new Error("Set CRM_ADMIN_IDS to your Telegram numeric user ID.");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PG_SSL === "true" ? { rejectUnauthorized: false } : undefined,
  connectionTimeoutMillis: 10000
});

const bot = new Bot(token);
const drafts = new Map();
const statuses = {
  new: "Новый",
  prepared: "Предложение готово",
  contacted: "Написали",
  replied: "Ответил",
  negotiating: "Обсуждаем",
  won: "Заказ получен",
  lost: "Неактуально"
};
const addSteps = [
  ["company", "Название компании или имя специалиста?"],
  ["niche", "Чем занимается бизнес?"],
  ["city", "Город или регион?"],
  ["contact", "Открытый контакт: сайт, публичная страница или username. Если нет — напишите «нет». "],
  ["need", "Что можно улучшить для этого бизнеса? Например, запись, заявки, каталог, сайт."],
  ["service", "Что предлагаем: бот, сайт или оба варианта?"]
];

function isAdmin(ctx) {
  return adminIds.has(String(ctx.from?.id));
}
function adminOnly(ctx) {
  return isAdmin(ctx);
}
function mainKeyboard() {
  return new Keyboard()
    .text("➕ Добавить клиента").text("📋 Клиенты").row()
    .text("📊 Статистика").text("❓ Помощь")
    .resized();
}
function statusName(status) {
  return statuses[status] || status;
}
function leadCard(row) {
  return [
    `Клиент #${row.id} — ${row.company}`,
    `Сфера: ${row.niche}`,
    `Регион: ${row.city}`,
    `Контакт: ${row.contact || "не указан"}`,
    `Идея: ${row.need}`,
    `Предлагаем: ${row.service}`,
    `Статус: ${statusName(row.status)}`,
    `Добавлен: ${new Date(row.created_at).toLocaleString("ru-RU")}`
  ].join("\n");
}
function draftMessage(row) {
  return [
    `Здравствуйте! Увидел(а) вашу компанию «${row.company}».`,
    "",
    `Заметил(а), что в сфере «${row.niche}» может быть полезно ${row.need.toLowerCase()}.`,
    "",
    `Я представляю BOT STUDIO — мы разрабатываем Telegram-ботов и сайты для бизнеса. Могу предложить решение: ${row.service.toLowerCase()}.`,
    "",
    "Если вам актуально, могу коротко показать, как это могло бы работать именно для вашей компании.",
    "",
    "С уважением, BOT STUDIO"
  ].join("\n");
}


async function fetchJson(url, options = {}, timeoutMs = 45000) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).hostname}`);
  return response.json();
}

async function findOpenStreetMapLeads(city) {
  const headers = { "User-Agent": "BOT-STUDIO-CRM/1.1 (public business discovery)" };

  // Resolve the city explicitly inside Russia; the previous city= parameter
  // was too restrictive and often returned no result for smaller towns.
  const geocodeUrl = new URL("https://nominatim.openstreetmap.org/search");
  geocodeUrl.search = new URLSearchParams({
    q: city + ", Россия",
    countrycodes: "ru",
    format: "jsonv2",
    limit: "1",
    addressdetails: "1"
  });
  const places = await fetchJson(geocodeUrl, { headers }, 15000);
  if (!places.length) {
    return { found: [], message: "Город не найден в OpenStreetMap. Попробуйте написать название вместе с регионом." };
  }

  const place = places[0];
  const lat = Number(place.lat);
  const lon = Number(place.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new Error("Геокодер вернул некорректные координаты города");
  }

  // Search a broad set of named public businesses and organisations.
  // "out center 80" is valid Overpass QL; the former "out center tags 45"
  // caused parser errors on Overpass and made every search fail.
  const query = `[out:json][timeout:35];
(
  nwr(around:7000,${lat},${lon})[name][shop];
  nwr(around:7000,${lat},${lon})[name][office];
  nwr(around:7000,${lat},${lon})[name][amenity];
  nwr(around:7000,${lat},${lon})[name][craft];
  nwr(around:7000,${lat},${lon})[name][tourism];
);
out center 80;`;

  const endpoints = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter"
  ];
  let data;
  let lastError;
  for (const endpoint of endpoints) {
    try {
      data = await fetchJson(endpoint, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ data: query })
      }, 50000);
      if (data.remark) throw new Error("Overpass: " + data.remark);
      break;
    } catch (error) {
      lastError = error;
      console.error("Overpass endpoint failed:", endpoint, error.message);
    }
  }
  if (!data) throw new Error("Все серверы OpenStreetMap временно недоступны: " + (lastError?.message || "unknown error"));

  const found = [];
  const seen = new Set();
  for (const item of data.elements || []) {
    const tags = item.tags || {};
    const name = tags.name || tags.brand;
    if (!name) continue;
    const ref = `osm:${item.type}:${item.id}`;
    if (seen.has(ref)) continue;
    seen.add(ref);

    const kind = tags.shop || tags.office || tags.amenity || tags.craft || tags.tourism || "организация";
    const contact =
      tags.website || tags["contact:website"] ||
      tags.phone || tags["contact:phone"] ||
      tags.email || tags["contact:email"] ||
      `https://www.openstreetmap.org/${item.type}/${item.id}`;

    const saved = await pool.query(
      `INSERT INTO crm_leads
        (company,niche,city,contact,need,service,status,created_by,source_ref)
       VALUES ($1,$2,$3,$4,$5,$6,'new','finder',$7)
       ON CONFLICT (source_ref) DO NOTHING
       RETURNING id`,
      [
        String(name).slice(0, 250),
        String(kind).slice(0, 120),
        city,
        String(contact).slice(0, 500),
        "Проверить актуальность публичных контактов и оценить, может ли бизнесу помочь сайт, онлайн-запись или обработка заявок.",
        "Telegram-бот или сайт",
        ref
      ]
    );
    if (saved.rowCount) found.push({ id: saved.rows[0].id, name, kind });
    if (found.length >= 50) break;
  }

  return {
    found,
    total: (data.elements || []).length,
    location: place.display_name
  };
}

bot.command("start", async (ctx) => {
  if (!adminOnly(ctx)) return ctx.reply("Этот CRM доступен только владельцу BOT STUDIO.");
  await ctx.reply(
    "BOT STUDIO CRM 🤖\n\nЗдесь ведём базу потенциальных клиентов, готовим персональные предложения и отслеживаем ответы. Бот не рассылает сообщения автоматически.",
    { reply_markup: mainKeyboard() }
  );
});

bot.command("find", async (ctx) => {
  if (!adminOnly(ctx)) return;
  const city = String(ctx.match || "").trim();
  if (city.length < 2) return ctx.reply("Укажите город: /find Казань. Поиск по открытым данным OpenStreetMap в радиусе около 7 км от центра.");
  await ctx.reply("Ищу организации в «" + city + "» по OpenStreetMap. Подождите...");
  try {
    const result = await findOpenStreetMapLeads(city);
    if (!result.found.length) return ctx.reply(result.message || "Новых организаций не найдено. Объектов в выдаче: " + (result.total || 0) + ". Возможно, они уже сохранены.");
    const lines = result.found.slice(0,25).map(x => "#" + x.id + " · " + x.name + " — " + x.kind).join("\n");
    await ctx.reply("Добавлено новых организаций: " + result.found.length + "\nИсточник: OpenStreetMap\n\n" + lines + "\n\nПроверьте карточки через /lead ID: данные могут быть неполными или устаревшими.");
  } catch (e) { console.error("Lead discovery failed:", e?.stack || e); await ctx.reply("Поиск не завершился: " + String(e?.message || "неизвестная ошибка").slice(0, 300) + "\\nПопробуйте ещё раз немного позже."); }
});
bot.command("id", async (ctx) => {
  await ctx.reply(`Ваш Telegram ID: ${ctx.from.id}`);
});
bot.command("help", async (ctx) => {
  if (!adminOnly(ctx)) return;
  await ctx.reply(
    "Команды CRM:\n/add — добавить компанию\n/find ГОРОД — поиск организаций\n/leads — последние клиенты\n/lead ID — карточка клиента\n/draft ID — подготовить сообщение\n/status ID STATUS — изменить статус\n/stats — статистика\n/id — показать ваш Telegram ID\n/cancel — отменить ввод\n\nСтатусы: new, prepared, contacted, replied, negotiating, won, lost",
    { reply_markup: mainKeyboard() }
  );
});
bot.command("cancel", async (ctx) => {
  drafts.delete(String(ctx.from.id));
  await ctx.reply("Ввод отменён.", { reply_markup: mainKeyboard() });
});
bot.command("add", async (ctx) => {
  if (!adminOnly(ctx)) return;
  drafts.set(String(ctx.from.id), { step: 0, data: {} });
  await ctx.reply("Добавляем потенциального клиента.\n\n" + addSteps[0][1], {
    reply_markup: new Keyboard().text("❌ Отмена").resized()
  });
});
bot.hears("➕ Добавить клиента", async (ctx) => {
  if (!adminOnly(ctx)) return;
  drafts.set(String(ctx.from.id), { step: 0, data: {} });
  await ctx.reply(addSteps[0][1], { reply_markup: new Keyboard().text("❌ Отмена").resized() });
});
bot.command("leads", async (ctx) => {
  if (!adminOnly(ctx)) return;
  const result = await pool.query("SELECT * FROM crm_leads ORDER BY created_at DESC LIMIT 15");
  if (!result.rowCount) return ctx.reply("Пока клиентов нет. Добавьте первого: /add");
  for (const row of result.rows) {
    await ctx.reply(`#${row.id} · ${row.company}\n${row.city} · ${statusName(row.status)}\n/draft ${row.id} — подготовить предложение`);
  }
});
bot.hears("📋 Клиенты", async (ctx) => {
  if (!adminOnly(ctx)) return;
  const result = await pool.query("SELECT * FROM crm_leads ORDER BY created_at DESC LIMIT 15");
  if (!result.rowCount) return ctx.reply("Пока клиентов нет. Добавьте первого: /add");
  for (const row of result.rows) await ctx.reply(`#${row.id} · ${row.company}\n${row.city} · ${statusName(row.status)}`);
});
bot.command("lead", async (ctx) => {
  if (!adminOnly(ctx)) return;
  const id = Number(ctx.match);
  if (!Number.isInteger(id) || id < 1) return ctx.reply("Использование: /lead 12");
  const result = await pool.query("SELECT * FROM crm_leads WHERE id=$1", [id]);
  if (!result.rowCount) return ctx.reply("Клиент не найден.");
  await ctx.reply(leadCard(result.rows[0]));
});
bot.command("draft", async (ctx) => {
  if (!adminOnly(ctx)) return;
  const id = Number(ctx.match);
  if (!Number.isInteger(id) || id < 1) return ctx.reply("Использование: /draft 12");
  const result = await pool.query("SELECT * FROM crm_leads WHERE id=$1", [id]);
  if (!result.rowCount) return ctx.reply("Клиент не найден.");
  await pool.query("UPDATE crm_leads SET status='prepared', updated_at=NOW() WHERE id=$1 AND status='new'", [id]);
  await ctx.reply("Черновик сообщения (проверьте факты и персонализируйте перед отправкой):\n\n" + draftMessage(result.rows[0]));
});
bot.command("status", async (ctx) => {
  if (!adminOnly(ctx)) return;
  const parts = String(ctx.match || "").trim().split(/\s+/);
  const id = Number(parts[0]);
  const status = parts[1];
  if (!Number.isInteger(id) || !statuses[status]) {
    return ctx.reply("Использование: /status ID STATUS\nСтатусы: " + Object.keys(statuses).join(", "));
  }
  const result = await pool.query("UPDATE crm_leads SET status=$1, updated_at=NOW() WHERE id=$2 RETURNING company", [status, id]);
  if (!result.rowCount) return ctx.reply("Клиент не найден.");
  await ctx.reply(`Статус «${result.rows[0].company}» изменён: ${statusName(status)}`);
});
bot.command("stats", async (ctx) => {
  if (!adminOnly(ctx)) return;
  const result = await pool.query("SELECT status, COUNT(*)::int AS count FROM crm_leads GROUP BY status");
  const counts = Object.fromEntries(result.rows.map((r) => [r.status, r.count]));
  const total = result.rows.reduce((sum, r) => sum + r.count, 0);
  await ctx.reply(
    `Статистика BOT STUDIO CRM\nВсего клиентов: ${total}\n` +
    Object.entries(statuses).map(([key, label]) => `${label}: ${counts[key] || 0}`).join("\n")
  );
});
bot.hears("📊 Статистика", async (ctx) => {
  if (!adminOnly(ctx)) return;
  const result = await pool.query("SELECT status, COUNT(*)::int AS count FROM crm_leads GROUP BY status");
  const counts = Object.fromEntries(result.rows.map((r) => [r.status, r.count]));
  const total = result.rows.reduce((sum, r) => sum + r.count, 0);
  await ctx.reply(`Всего клиентов: ${total}\n` + Object.entries(statuses).map(([k,v]) => `${v}: ${counts[k] || 0}`).join("\n"));
});
bot.hears("❓ Помощь", async (ctx) => {
  if (!adminOnly(ctx)) return;
  await ctx.reply("Используйте /help — там список команд.");
});
bot.hears("❌ Отмена", async (ctx) => {
  drafts.delete(String(ctx.from.id));
  await ctx.reply("Ввод отменён.", { reply_markup: mainKeyboard() });
});

bot.on("message:text", async (ctx) => {
  if (!adminOnly(ctx)) return;
  const state = drafts.get(String(ctx.from.id));
  if (!state) return;
  const value = ctx.message.text.trim();
  if (!value) return ctx.reply("Введите текст или /cancel.");
  const [key] = addSteps[state.step];
  state.data[key] = value === "нет" ? "" : value;
  state.step += 1;
  if (state.step < addSteps.length) return ctx.reply(addSteps[state.step][1]);
  try {
    const d = state.data;
    const result = await pool.query(
      `INSERT INTO crm_leads (company,niche,city,contact,need,service,status,created_by)
       VALUES ($1,$2,$3,$4,$5,$6,'new',$7) RETURNING id`,
      [d.company,d.niche,d.city,d.contact,d.need,d.service,String(ctx.from.id)]
    );
    drafts.delete(String(ctx.from.id));
    await ctx.reply(`Клиент добавлен! Номер #${result.rows[0].id}.\nКарточка: /lead ${result.rows[0].id}\nЧерновик: /draft ${result.rows[0].id}`, { reply_markup: mainKeyboard() });
  } catch (error) {
    console.error("CRM save error:", error);
    drafts.delete(String(ctx.from.id));
    await ctx.reply("Не удалось сохранить клиента. Проверьте подключение базы данных.");
  }
});

bot.catch((err) => console.error("CRM bot error:", err));
async function start() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_leads (
      id BIGSERIAL PRIMARY KEY,
      company TEXT NOT NULL,
      niche TEXT NOT NULL,
      city TEXT NOT NULL,
      contact TEXT,
      need TEXT NOT NULL,
      service TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new',
      created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      source_ref TEXT
    )
  `);
  await pool.query("ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS source_ref TEXT");
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS crm_leads_source_ref_unique ON crm_leads(source_ref)");
  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true, service: "bot-studio-crm" }));
    }
    res.writeHead(404);
    res.end("Not found");
  });
  const port = Number(process.env.PORT || 10000);
  server.listen(port, "0.0.0.0", () => console.log(`CRM health server listening on ${port}`));
  await bot.start({ onStart: (info) => console.log(`CRM bot @${info.username} started`) });
}
start().catch((error) => {
  console.error("CRM startup failed:", error);
  process.exit(1);
});
async function shutdown() {
  try { await bot.stop(); } catch {}
  try { await pool.end(); } catch {}
  process.exit(0);
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
