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
        if (url.pathname === '/api/pack') return await pack(url, env);
        if (url.pathname === '/api/upload' && req.method === 'POST') return await upload(req, env);
        if (url.pathname.startsWith('/api/media/')) return await media(url, env);
        if (url.pathname === '/api/save' && req.method === 'POST') return await savePost(req, env);
        if (url.pathname === '/api/send' && req.method === 'POST') return await sendPost(req, env);
        if (url.pathname === '/api/stats') return await stats(url, env);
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

function originOf(m) {
  const fo = m.forward_origin;
  if (fo && fo.type === 'channel' && fo.chat && fo.chat.username && fo.message_id) {
    return { username: fo.chat.username, messageId: fo.message_id };
  }
  return null;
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
    origin: originOf(m),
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


// ---------- редактор: наборы стикеров и эмодзи, загрузка картинок, сохранение ----------

// Набор стикеров или премиум-эмодзи по имени из ссылки t.me/addemoji/Имя или t.me/addstickers/Имя.
async function pack(url, env) {
  const name = url.searchParams.get('name') || '';
  if (!/^[A-Za-z0-9_]{1,64}$/.test(name)) return json({ error: 'bad name' }, 400);
  const res = await tg(env, 'getStickerSet', { name });
  if (!res.ok) return json({ error: res.description || 'not found' }, 404);
  const set = res.result;
  return json({
    title: set.title,
    type: set.sticker_type,
    items: set.stickers.slice(0, 200).map((st) => ({
      fileId: st.file_id,
      thumbFileId: st.thumbnail ? st.thumbnail.file_id : null,
      emoji: st.emoji || '',
      customEmojiId: st.custom_emoji_id || null,
      animated: !!st.is_animated,
      video: !!st.is_video,
    })),
  });
}

const IMG_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const MAX_UPLOAD = 15 * 1024 * 1024;

// Картинка из телефона: кладётся в KV, в посте хранится только её номер.
async function upload(req, env) {
  const type = (req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!IMG_TYPES.includes(type)) return json({ error: 'only jpeg, png, webp, gif' }, 415);
  const bytes = await req.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > MAX_UPLOAD) return json({ error: 'file too large (max 15 MB)' }, 413);
  const mediaId = crypto.randomUUID().replace(/-/g, '');
  await env.POSTS.put('m:' + mediaId, bytes, { metadata: { type } });
  return json({ mediaId });
}

async function media(url, env) {
  const id = url.pathname.slice('/api/media/'.length);
  if (!/^[a-f0-9]{32}$/.test(id)) return json({ error: 'bad id' }, 400);
  const { value, metadata } = await env.POSTS.getWithMetadata('m:' + id, 'arrayBuffer');
  if (!value) return json({ error: 'not found' }, 404);
  return new Response(value, { headers: { 'content-type': (metadata && metadata.type) || 'image/jpeg', 'cache-control': 'private, max-age=31536000' } });
}

const SAVE_ENTITIES = new Set(['bold', 'italic', 'underline', 'strikethrough', 'code', 'pre', 'spoiler', 'blockquote', 'expandable_blockquote', 'text_link', 'custom_emoji']);

function cleanEntities(list, len) {
  const out = [];
  for (const e of Array.isArray(list) ? list : []) {
    if (!e || !SAVE_ENTITIES.has(e.type)) continue;
    const offset = Number(e.offset), length = Number(e.length);
    if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 1 || offset + length > len) continue;
    const o = { type: e.type, offset, length, url: null, emojiId: null };
    if (e.type === 'text_link') {
      if (typeof e.url !== 'string' || !/^(https?:\/\/|tg:\/\/)/i.test(e.url) || e.url.length > 2048) continue;
      o.url = e.url;
    }
    if (e.type === 'custom_emoji') {
      if (!/^\d{5,30}$/.test(String(e.emojiId))) continue;
      o.emojiId = String(e.emojiId);
    }
    out.push(o);
  }
  return out.sort((a, b) => a.offset - b.offset).slice(0, 500);
}

function cleanMedia(list) {
  const out = [];
  for (const m of Array.isArray(list) ? list : []) {
    if (!m || !['photo', 'sticker', 'video', 'animation', 'document'].includes(m.kind)) continue;
    const o = { kind: m.kind };
    if (typeof m.fileId === 'string' && /^[\w-]{5,300}$/.test(m.fileId)) o.fileId = m.fileId;
    else if (typeof m.mediaId === 'string' && /^[a-f0-9]{32}$/.test(m.mediaId)) o.mediaId = m.mediaId;
    else continue;
    if (Number.isFinite(m.w)) o.w = m.w;
    if (Number.isFinite(m.h)) o.h = m.h;
    if (m.kind === 'sticker') { o.animated = !!m.animated; o.video = !!m.video; o.emoji = String(m.emoji || '').slice(0, 16); }
    if (m.kind === 'document') o.name = String(m.name || 'file').slice(0, 200);
    out.push(o);
    if (out.length >= 20) break;
  }
  return out;
}

const validIds = (ids) => (Array.isArray(ids) ? ids : []).map(String).filter((id) => /^\d{10}-\d{10}$/.test(id)).slice(0, 20);

// Сохраняет правки. Альбом из нескольких записей схлопывается в одну.
async function savePost(req, env) {
  const b = await req.json();
  const ids = validIds(b.ids);
  if (!ids.length) return json({ error: 'bad ids' }, 400);
  const old = await env.POSTS.get('p:' + ids[0], 'json');
  if (!old) return json({ error: 'not found' }, 404);
  const text = String(b.text || '').slice(0, 8000);
  const post = {
    ...old,
    text,
    entities: cleanEntities(b.entities, text.length),
    media: cleanMedia(b.media),
    layout: ['stack', 'collage', 'carousel'].includes(b.layout) ? b.layout : 'stack',
    group: null,
    edited: true,
  };
  await env.POSTS.put('p:' + ids[0], JSON.stringify(post));
  for (const id of ids.slice(1)) await env.POSTS.delete('p:' + id);
  return json({ ok: true, post });
}

// ---------- отправка в Telegram (копией, без пометки «переслано») ----------

const TG_ENTITIES = new Set(['bold', 'italic', 'underline', 'strikethrough', 'code', 'pre', 'spoiler', 'blockquote', 'expandable_blockquote', 'text_link', 'custom_emoji']);

function tgEntities(entities, dropEmoji) {
  return (entities || [])
    .filter((e) => TG_ENTITIES.has(e.type) && !(e.type === 'custom_emoji' && (dropEmoji || !e.emojiId)))
    .map((e) => {
      const o = { type: e.type, offset: e.offset, length: e.length };
      if (e.type === 'text_link') o.url = e.url;
      if (e.type === 'custom_emoji') o.custom_emoji_id = e.emojiId;
      return o;
    });
}

async function tgForm(env, method, fields, files) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  for (const [k, f] of Object.entries(files || {})) fd.append(k, new Blob([f.bytes], { type: f.type }), f.filename);
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', body: fd });
  return r.json();
}

async function loadMedia(env, m) {
  if (!m.mediaId) return null;
  const { value, metadata } = await env.POSTS.getWithMetadata('m:' + m.mediaId, 'arrayBuffer');
  if (!value) throw new Error('uploaded image is missing');
  const type = (metadata && metadata.type) || 'image/jpeg';
  return { bytes: value, type, filename: 'image.' + (type.split('/')[1] || 'jpg') };
}

const METHOD = { photo: ['sendPhoto', 'photo'], video: ['sendVideo', 'video'], animation: ['sendAnimation', 'animation'], document: ['sendDocument', 'document'], sticker: ['sendSticker', 'sticker'] };

async function sendOne(env, chat, m, caption, ents) {
  const [method, field] = METHOD[m.kind];
  const fields = { chat_id: chat };
  if (caption && m.kind !== 'sticker') { fields.caption = caption; if (ents.length) fields.caption_entities = ents; }
  const file = await loadMedia(env, m);
  if (file) return tgForm(env, method, fields, { [field]: file });
  fields[field] = m.fileId;
  return tg(env, method, fields);
}

async function sendAlbum(env, chat, items, caption, ents) {
  const files = {};
  const media = [];
  for (let i = 0; i < items.length; i++) {
    const m = items[i];
    const entry = { type: m.kind === 'video' ? 'video' : 'photo' };
    const file = await loadMedia(env, m);
    if (file) { files['f' + i] = file; entry.media = 'attach://f' + i; } else entry.media = m.fileId;
    if (i === 0 && caption) { entry.caption = caption; if (ents.length) entry.caption_entities = ents; }
    media.push(entry);
  }
  return tgForm(env, 'sendMediaGroup', { chat_id: chat, media }, files);
}

async function deliver(env, chat, post, dropEmoji) {
  const ents = tgEntities(post.entities, dropEmoji);
  const items = post.media || [];
  const text = post.text || '';
  const groupable = items.filter((m) => m.kind === 'photo' || m.kind === 'video');
  const rest = items.filter((m) => m.kind !== 'photo' && m.kind !== 'video');
  const album = (post.layout === 'collage' || post.layout === 'carousel') && groupable.length >= 2;
  const captionFits = text.length > 0 && text.length <= 1024 && (groupable.length > 0 || rest.length === 1 && rest[0].kind !== 'sticker');
  let captionUsed = false;
  const results = [];
  const check = (r) => { results.push(r); if (!r.ok) throw new Error(r.description || 'telegram error'); };

  if (album) {
    for (let i = 0; i < groupable.length; i += 10) {
      const part = groupable.slice(i, i + 10);
      if (part.length === 1) check(await sendOne(env, chat, part[0], i === 0 && captionFits ? text : '', ents));
      else check(await sendAlbum(env, chat, part, i === 0 && captionFits ? text : '', ents));
      if (i === 0 && captionFits) captionUsed = true;
    }
  } else {
    for (const m of groupable) {
      const useCap = captionFits && !captionUsed;
      check(await sendOne(env, chat, m, useCap ? text : '', ents));
      if (useCap) captionUsed = true;
    }
  }
  for (const m of rest) {
    const useCap = captionFits && !captionUsed && m.kind !== 'sticker';
    check(await sendOne(env, chat, m, useCap ? text : '', ents));
    if (useCap) captionUsed = true;
  }
  if (text && !captionUsed) {
    const body = { chat_id: chat, text };
    if (ents.length) body.entities = ents;
    check(await tg(env, 'sendMessage', body));
  }
  return results.length;
}

async function sendPost(req, env) {
  const { id } = await req.json();
  if (!/^\d{10}-\d{10}$/.test(String(id))) return json({ error: 'bad id' }, 400);
  const post = await env.POSTS.get('p:' + id, 'json');
  if (!post) return json({ error: 'not found' }, 404);
  if (!(post.text || '').length && !(post.media || []).length) return json({ error: 'empty post' }, 400);
  const chat = env.TARGET_CHAT || env.OWNER_ID;
  const hasEmoji = (post.entities || []).some((e) => e.type === 'custom_emoji');
  try {
    const n = await deliver(env, chat, post, false);
    return json({ ok: true, messages: n, degraded: false });
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (hasEmoji && /emoji|entit/i.test(msg)) {
      try {
        const n = await deliver(env, chat, post, true);
        return json({ ok: true, messages: n, degraded: true, reason: msg });
      } catch (e2) {
        return json({ error: String((e2 && e2.message) || e2) }, 502);
      }
    }
    return json({ error: msg }, 502);
  }
}

// ---------- статистика исходного поста публичного канала (публичная страница t.me) ----------
async function stats(url, env) {
  const id = url.searchParams.get('id') || '';
  if (!/^\d{10}-\d{10}$/.test(id)) return json({ error: 'bad id' }, 400);
  const post = await env.POSTS.get('p:' + id, 'json');
  if (!post) return json({ error: 'not found' }, 404);
  if (!post.origin) {
    return json({ available: false, reason: 'Нет данных об исходном посте. Статистика доступна для постов из публичных каналов, пересланных боту после этого обновления.' });
  }
  const page = `https://t.me/${post.origin.username}/${post.origin.messageId}?embed=1&mode=tme`;
  const r = await fetch(page, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; SaveyBot/1.0)' } });
  if (!r.ok) return json({ available: false, reason: 'Страница поста недоступна (код ' + r.status + ').' });
  const html = await r.text();
  const views = (html.match(/tgme_widget_message_views">([^<]+)</) || [])[1] || null;
  const reactions = [];
  for (const m of html.matchAll(/<span class="tgme_reaction[^"]*">([\s\S]*?)<\/span>/g)) {
    const plain = m[1].replace(/<[^>]+>/g, '').trim();
    const count = (plain.match(/([\d.,]+[KMКМ]?)\s*$/) || [])[1];
    if (!count) continue;
    reactions.push({ emoji: plain.slice(0, plain.length - count.length).trim() || '•', count });
  }
  const cm = html.match(/tgme_widget_message_replies[\s\S]{0,400}?(\d[\d.,]*[KM]?)\s*(?:comment|комментар)/i);
  const comments = cm ? cm[1] : null;
  if (!views && !reactions.length && !comments) {
    return json({ available: false, reason: 'Не удалось прочитать страницу поста (канал закрыт или Telegram изменил её вид).' });
  }
  return json({ available: true, views, reactions, comments, link: `https://t.me/${post.origin.username}/${post.origin.messageId}` });
}
