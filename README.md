# Сейви (веб-версия)

Бот-передатчик, сервер и страница в одном Cloudflare Worker.

- src/worker.js: приём постов от бота, API, выдача файлов из Telegram.
- public/index.html: страница-лента (ставится на экран «Домой»).
- wrangler.jsonc: настройки Cloudflare (хранилище KV создаётся при первом деплое).

Секреты (Cloudflare: Settings, Variables and Secrets, тип Secret): BOT_TOKEN, OWNER_ID, WEBHOOK_SECRET, ACCESS_KEY.
