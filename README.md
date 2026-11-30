# BOT STUDIO

Telegram bot for receiving client requests for custom Telegram bot development.

## Features

- Main menu: order a bot, services, portfolio, contact
- Step-by-step request intake: project type, description, budget, deadline, contact
- Saves requests in PostgreSQL
- Notifies configured administrators about new requests
- Admin command `/requests` shows the latest 10 requests
- Health endpoint: `/health`

## Requirements

- Node.js 20+
- Telegram bot token from [@BotFather](https://t.me/BotFather)
- PostgreSQL database (Neon is supported)

## Run locally

1. Copy `.env.example` to `.env`.
2. Fill in `BOT_TOKEN`, `ADMIN_IDS`, and `DATABASE_URL`.
3. Install dependencies: `npm install`.
4. Start: `npm start`.

Never commit your real `.env` file or share your bot token in chat.

## Deploy to Render

Create a new **Web Service** from this repository. Render can use the included `render.yaml`.

Set these environment variables in Render:

- `BOT_TOKEN`: token for the new BOT STUDIO bot
- `ADMIN_IDS`: your numeric Telegram user ID
- `DATABASE_URL`: PostgreSQL connection string
- `PG_SSL`: `true` for Neon

The service uses long polling and exposes `/health` for health checks.

## Admin

Send `/requests` to the bot from an account whose numeric Telegram ID is listed in `ADMIN_IDS`.

## Privacy

The bot collects only the details needed to respond to a project request. Add a public privacy notice and contact details before opening the bot to the public.