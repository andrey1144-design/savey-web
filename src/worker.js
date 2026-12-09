// Сейви: бот-передатчик и API. Хранилище постов: Cloudflare KV (привязка POSTS).
// Секреты (задаются в панели Cloudflare): BOT_TOKEN, OWNER_ID, WEBHOOK_SECRET, ACCESS_KEY.

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const authed = (req, url, env) => same(url.searchParams.get('k') || req.headers.get('x-key') || '', env.ACCESS_KEY || '');

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return r.json();
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (url.pathname === '/webhook' && req.method === 'POST') return await webhook(req, env, ctx);
      if (url.pathname.startsWith('/api/')) {
        if (!authed(req, url, env)) return json({ error: 'forbidden' }, 403);
        if (url.pathname === '/api/setup') return await setup(url, env);
        if (url.pathname === '/api/posts') return await listPosts(url, env);
        if (url.pathname === '/api/emoji') return await emoji(url, env);
        if (url.pathname === '/api/delete' && req.method === 'POST') return await del(req, env);
        if (url.pathname === '/api/like' && req.method === 'POST') return await like(req, env);
        if (url.pathname === '/api/own' && req.method === 'POST') return await own(req, env);
        if (url.pathname.startsWith('/api/file/')) return await file(url, env);
        return json({ error: 'not found' }, 404);
      }
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 500);
    }
    return env.ASSETS.fetch(req);
  },
};

// Регистрирует веб-хук бота (открывается один раз в браузере).
async function setup(url, env) {
  const hook = `${url.origin}/webhook`;
  const res = await tg(env, 'setWebhook', {
    url: hook,
    secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ['message'],
    drop_pending_updates: true,
  });
  const me = await tg(env, 'getMe');
  return json({ webhook: hook, setWebhook: res, bot: me.ok ? me.result.username : me });
}

function sourceOf(m) {
  const fo = m.forward_origin;
  if (!fo) return null;
  if (fo.chat && fo.chat.title) return fo.chat.title;
  if (fo.sender_chat && fo.sender_chat.title) return fo.sender_chat.title;
  if (fo.sender_user) return [fo.sender_user.first_name, fo.sender_user.last_name].filter(Boolean).join(' ') || null;
  return fo.sender_user_name || null;
}

function toPost(m) {
  const text = m.text ?? m.caption ?? '';
  const entities = (m.entities ?? m.caption_entities ?? []).map((e) => ({
    type: e.type,
    offset: e.offset,
    length: e.length,
    url: e.url || null,
    emojiId: e.custom_emoji_id || null,
  }));
  const media = [];
  if (m.photo && m.photo.length) {
    const p = m.photo[m.photo.length - 1];
    media.push({ kind: 'photo', fileId: p.file_id, w: p.width, h: p.height });
  }
  if (m.sticker) {
    const s = m.sticker;
    media.push({ kind: 'sticker', fileId: s.file_id, w: s.width, h: s.height, animated: !!s.is_animated, video: !!s.is_video, emoji: s.emoji || '' });
  }
  if (m.video) media.push({ kind: 'video', fileId: m.video.file_id, w: m.video.width, h: m.video.height });
  if (m.animation) media.push({ kind: 'animation', fileId: m.animation.file_id, w: m.animation.width, h: m.animation.height });
  if (m.document) media.push({ kind: 'document', fileId: m.document.file_id, name: m.document.file_name || 'file' });
  return {
    date: m.date * 1000,
    source: sourceOf(m),
    text,
    entities,
    media,
    group: m.media_group_id || null,
    liked: false,
    own: false,
  };
}

async function webhook(req, env, ctx) {
  if (!same(req.headers.get('x-telegram-bot-api-secret-token') || '', env.WEBHOOK_SECRET || '')) {
    return new Response('forbidden', { status: 403 });
  }
  const upd = await req.json();
  const m = upd.message;
  if (!m || !m.from || String(m.from.id) !== String(env.OWNER_ID)) return new Response('ok');

  if (m.text && m.text.startsWith('/start')) {
    ctx.waitUntil(tg(env, 'sendMessage', { chat_id: m.chat.id, text: 'Пересылайте сюда посты, картинки, стикеры и текст. Я сохраню их в Сейви. На сохранённое поставлю 👍.' }));
    return new Response('ok');
  }

  const post = toPost(m);
  const rev = String(9999999999 - m.date).padStart(10, '0');
  const id = `${rev}-${String(m.message_id).padStart(10, '0')}`;
  post.id = id;
  await env.POSTS.put('p:' + id, JSON.stringify(post));
  ctx.waitUntil(tg(env, 'setMessageReaction', { chat_id: m.chat.id, message_id: m.message_id, reaction: [{ type: 'emoji', emoji: '👍' }] }));
  return new Response('ok');
}

// Посты, новые первыми. Страница по 25 штук (запас по лимиту обращений на бесплатном тарифе).
async function listPosts(url, env) {
  const cursor = url.searchParams.get('cursor') || undefined;
  const list = await env.POSTS.list({ prefix: 'p:', limit: 25, cursor });
  const items = await Promise.all(list.keys.map((k) => env.POSTS.get(k.name, 'json')));
  return json({ posts: items.filter(Boolean), cursor: list.list_complete ? null : list.cursor });
}

async function del(req, env) {
  const { id } = await req.json();
  if (!/^\d{10}-\d{10}$/.test(String(id))) return json({ error: 'bad id' }, 400);
  await env.POSTS.delete('p:' + id);
  return json({ ok: true });
}

// Меняет сохранённые посты по списку id (альбом = несколько id).
async function patchPosts(req, env, change) {
  const body = await req.json();
  const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).filter((id) => /^\d{10}-\d{10}$/.test(id)).slice(0, 20);
  if (!ids.length) return { error: 'bad ids' };
  for (const id of ids) {
    const post = await env.POSTS.get('p:' + id, 'json');
    if (!post) continue;
    change(post, body);
    await env.POSTS.put('p:' + id, JSON.stringify(post));
  }
  return { ok: true };
}

// Лайк сейва (сердечко): хранится в самом посте, поэтому одинаков в вебе и в нативном приложении.
async function like(req, env) {
  const r = await patchPosts(req, env, (post, body) => { post.liked = !!body.liked; });
  return json(r, r.error ? 400 : 200);
}

// «Сейвить»: убирает пометку «переслано», пост становится своим.
async function own(req, env) {
  const r = await patchPosts(req, env, (post) => { post.source = null; post.own = true; });
  return json(r, r.error ? 400 : 200);
}

// Сведения о премиум-эмодзи: какой файл и в каком формате.
async function emoji(url, env) {
  const ids = (url.searchParams.get('ids') || '').split(',').filter((s) => /^\d+$/.test(s)).slice(0, 100);
  if (!ids.length) return json({});
  const res = await tg(env, 'getCustomEmojiStickers', { custom_emoji_ids: ids });
  const out = {};
  if (res.ok) {
    for (const s of res.result) {
      out[s.custom_emoji_id] = {
        fileId: s.file_id,
        kind: s.is_animated ? 'animated' : s.is_video ? 'video' : 'static',
        emoji: s.emoji || '',
      };
    }
  }
  return json(out);
}

const TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4', webm: 'video/webm', pdf: 'application/pdf' };

// Отдаёт файл из Telegram, не раскрывая токен бота.
async function file(url, env) {
  const fileId = decodeURIComponent(url.pathname.slice('/api/file/'.length));
  const info = await tg(env, 'getFile', { file_id: fileId });
  if (!info.ok) return json({ error: info.description || 'getFile' }, 404);
  const path = info.result.file_path;
  const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${path}`);
  if (!r.ok) return json({ error: 'file fetch failed' }, 502);
  const ext = path.split('.').pop().toLowerCase();
  const h = new Headers({ 'content-type': TYPES[ext] || 'application/octet-stream', 'cache-control': 'private, max-age=31536000' });
  const dl = url.searchParams.get('dl');
  if (dl) h.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(url.searchParams.get('name') || 'file')}`);
  return new Response(r.body, { headers: h });
}
