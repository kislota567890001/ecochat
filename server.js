'use strict';
/*
 * Эко Чат — сервер.
 * Один процесс: отдаёт веб-приложение, принимает регистрацию и вход,
 * держит WebSocket для сообщений в реальном времени и хранит медиа.
 *
 * Хранилище:
 *   - есть переменная DATABASE_URL  -> PostgreSQL (Neon, Supabase, свой);
 *   - нет                           -> файлы в папке ./data (или DATA_DIR).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const MAX_UPLOAD = (+process.env.MAX_UPLOAD_MB || 25) * 1024 * 1024;
const HISTORY = 200;

/* ================= storage ================= */
function fileStore(dir) {
  const mediaDir = path.join(dir, 'media');
  fs.mkdirSync(mediaDir, { recursive: true });
  const log = path.join(dir, 'db.jsonl');
  let fd = null;
  return {
    name: 'файлы в ' + dir,
    async load() {
      const db = {};
      if (fs.existsSync(log)) {
        for (const line of fs.readFileSync(log, 'utf8').split('\n')) {
          if (!line) continue;
          let r; try { r = JSON.parse(line); } catch { continue; }
          const m = db[r.c] || (db[r.c] = new Map());
          if (r.d) m.delete(r.id); else m.set(r.id, r.v);
        }
      }
      const out = [];
      for (const [c, m] of Object.entries(db)) for (const [id, v] of m) out.push(JSON.stringify({ c, id, v }));
      fs.writeFileSync(log + '.tmp', out.length ? out.join('\n') + '\n' : '');
      fs.renameSync(log + '.tmp', log);
      fd = fs.openSync(log, 'a');
      return db;
    },
    put(c, id, v) { fs.writeSync(fd, JSON.stringify({ c, id, v }) + '\n'); },
    del(c, id) { fs.writeSync(fd, JSON.stringify({ c, id, d: 1 }) + '\n'); },
    putBlob: (id, buf) => fs.promises.writeFile(path.join(mediaDir, id), buf),
    getBlob: id => fs.promises.readFile(path.join(mediaDir, id)).catch(() => null),
    delBlob: id => fs.promises.unlink(path.join(mediaDir, id)).catch(() => {}),
  };
}

function pgStore(url) {
  const { Pool } = require('pg');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url) || /sslmode=disable/.test(url);
  const pool = new Pool({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false }, max: 5 });
  pool.on('error', e => console.error('postgres:', e.message));
  let chain = Promise.resolve();
  const run = (sql, args) => (chain = chain.then(() => pool.query(sql, args)).catch(e => console.error('postgres write:', e.message)));
  return {
    name: 'PostgreSQL',
    async load() {
      await pool.query('create table if not exists eco_docs (c text not null, id text not null, v jsonb not null, primary key (c, id))');
      await pool.query('create table if not exists eco_blobs (id text primary key, data bytea not null)');
      const db = {};
      for (const r of (await pool.query('select c, id, v from eco_docs')).rows) (db[r.c] || (db[r.c] = new Map())).set(r.id, r.v);
      return db;
    },
    put(c, id, v) { run('insert into eco_docs (c, id, v) values ($1, $2, $3) on conflict (c, id) do update set v = excluded.v', [c, id, JSON.stringify(v)]); },
    del(c, id) { run('delete from eco_docs where c = $1 and id = $2', [c, id]); },
    async putBlob(id, buf) { await pool.query('insert into eco_blobs (id, data) values ($1, $2) on conflict (id) do nothing', [id, buf]); },
    async getBlob(id) { const r = await pool.query('select data from eco_blobs where id = $1', [id]); return r.rows[0] ? r.rows[0].data : null; },
    delBlob: id => run('delete from eco_blobs where id = $1', [id]),
    flush: () => chain,
  };
}

const store = process.env.DATABASE_URL ? pgStore(process.env.DATABASE_URL) : fileStore(DATA_DIR);

/* in-memory state, persisted on every change */
const T = { users: new Map(), sessions: new Map(), chats: new Map(), msgs: new Map(), reads: new Map(), media: new Map() };
const byLogin = new Map();   // login -> user id
const byChat = new Map();    // chat id -> [msg] sorted by ts
const save = (c, v) => { T[c].set(v.id, v); store.put(c, v.id, v); };
const drop = (c, id) => { T[c].delete(id); store.del(c, id); };

async function loadAll() {
  const db = await store.load();
  for (const c of Object.keys(T)) if (db[c]) T[c] = db[c];
  for (const u of T.users.values()) byLogin.set(u.login, u.id);
  for (const m of T.msgs.values()) (byChat.get(m.chat) || byChat.set(m.chat, []).get(m.chat)).push(m);
  for (const l of byChat.values()) l.sort((a, b) => a.ts - b.ts);
}

/* blob cache so popular media are not re-read from the database every time */
const cache = new Map(); let cacheBytes = 0; const CACHE_MAX = 64 * 1024 * 1024;
async function blob(id) {
  if (cache.has(id)) { const b = cache.get(id); cache.delete(id); cache.set(id, b); return b; }
  const b = await store.getBlob(id); if (!b) return null;
  cache.set(id, b); cacheBytes += b.length;
  for (const [k, v] of cache) { if (cacheBytes <= CACHE_MAX) break; cache.delete(k); cacheBytes -= v.length; }
  return b;
}

/* ================= helpers ================= */
const rid = (n = 12) => crypto.randomBytes(n).toString('hex');
const now = () => Date.now();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const COLOR = /^#[0-9a-fA-F]{6}$/;
const LOGIN = /^[a-z0-9_]{3,20}$/;
const str = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';
const STICKERS = new Set(['leaf', 'sun', 'drop', 'earth', 'shroom', 'cactus', 'acorn', 'cloud', 'sprout', 'flower', 'pine', 'apple']);
const TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/webm', 'video/quicktime', 'audio/mp4', 'audio/webm', 'audio/mpeg', 'audio/ogg', 'audio/aac', 'audio/x-m4a', 'audio/wav', 'audio/x-wav']);

function hashPw(pw, salt) {
  return new Promise((res, rej) => crypto.scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => e ? rej(e) : res(k.toString('hex'))));
}
const pub = u => ({ id: u.id, login: u.login, name: u.name, bio: u.bio || '', color: u.color, ts: u.ts });
const canView = (c, uid) => c && (c.type === 'channel' || c.members.includes(uid));
const canPost = (c, uid) => c && (c.type === 'channel' ? c.owner === uid : c.members.includes(uid));

/* simple per-IP limiter for login and registration */
const hits = new Map();
function limited(ip, max = 20, win = 10 * 60e3) {
  const t = now(), h = (hits.get(ip) || []).filter(x => t - x < win); h.push(t); hits.set(ip, h); return h.length > max;
}
setInterval(() => { const t = now(); for (const [k, v] of hits) if (!v.some(x => t - x < 10 * 60e3)) hits.delete(k); }, 60e3).unref();

/* ================= realtime ================= */
const sockets = new Map(); // user id -> Set<ws>
const send = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
const toUser = (uid, o) => { for (const ws of sockets.get(uid) || []) send(ws, o); };
const toAll = o => { for (const set of sockets.values()) for (const ws of set) send(ws, o); };
function toChat(c, o) {
  if (c.type === 'channel') {
    for (const set of sockets.values()) for (const ws of set) if (c.members.includes(ws.uid) || ws.open === c.id) send(ws, o);
  } else for (const uid of c.members) toUser(uid, o);
}
const chatOut = c => c.type === 'channel' ? toAll({ t: 'chat', chat: c }) : c.members.forEach(u => toUser(u, { t: 'chat', chat: c }));
const onlineIds = () => [...sockets.keys()];
let onlineT = null;
const pushOnline = () => { clearTimeout(onlineT); onlineT = setTimeout(() => toAll({ t: 'online', ids: onlineIds() }), 300); };

function lastOf(chatId) {
  const l = byChat.get(chatId) || []; const m = l[l.length - 1];
  return m ? { from: m.from, ts: m.ts, kind: m.kind, text: (m.text || '').slice(0, 120) } : null;
}
function removeMedia(id) { if (!id || !T.media.has(id)) return; drop('media', id); cache.delete(id); store.delBlob(id); }
function deleteChat(c) {
  for (const m of byChat.get(c.id) || []) { drop('msgs', m.id); removeMedia(m.media); }
  byChat.delete(c.id);
  if (c.handle) handles.delete(c.handle);
  drop('chats', c.id);
}
const handles = new Map(); // channel handle -> chat id

/* every client request: { id, t, ...args } -> { re: id, ok, data | error } */
const actions = {
  open({ chat }, uid, ws) {
    const c = T.chats.get(chat); if (!canView(c, uid)) throw 'Чат не найден';
    ws.open = c.id;
    return { msgs: (byChat.get(c.id) || []).slice(-HISTORY) };
  },
  close(_, uid, ws) { ws.open = null; return {}; },
  send(a, uid) {
    const c = T.chats.get(a.chat); if (!canPost(c, uid)) throw 'Сюда писать нельзя';
    const m = { id: rid(), chat: c.id, from: uid, ts: now(), kind: a.kind };
    if (a.kind === 'text') { m.text = str(a.text, 4000); if (!m.text) throw 'Пустое сообщение'; }
    else if (a.kind === 'sticker') { if (!STICKERS.has(a.sticker)) throw 'Нет такого стикера'; m.sticker = a.sticker; }
    else if (['photo', 'circle', 'voice'].includes(a.kind)) {
      const md = T.media.get(a.media); if (!md || md.owner !== uid) throw 'Файл не найден';
      m.media = a.media; m.type = md.type;
      if (a.dur > 0) m.dur = Math.min(3600, Math.round(+a.dur * 10) / 10);
      if (Array.isArray(a.wave)) m.wave = a.wave.slice(0, 64).map(v => Math.round(Math.min(1, Math.max(0, +v || 0)) * 100) / 100);
      if (a.w > 0 && a.h > 0) { m.w = Math.min(8000, a.w | 0); m.h = Math.min(8000, a.h | 0); }
    } else throw 'Неизвестный тип сообщения';
    save('msgs', m);
    (byChat.get(c.id) || byChat.set(c.id, []).get(c.id)).push(m);
    c.last = lastOf(c.id); save('chats', c);
    toChat(c, { t: 'msg', msg: m });
    return { msg: m };
  },
  del({ msg }, uid) {
    const m = T.msgs.get(msg); if (!m) return {};
    const c = T.chats.get(m.chat);
    if (m.from !== uid && !(c && c.owner === uid)) throw 'Нельзя удалить чужое сообщение';
    drop('msgs', m.id); removeMedia(m.media);
    const l = byChat.get(m.chat) || []; const i = l.indexOf(m); if (i >= 0) l.splice(i, 1);
    if (c) { c.last = lastOf(c.id); save('chats', c); toChat(c, { t: 'msgdel', id: m.id, chat: c.id, last: c.last }); }
    return {};
  },
  dm({ user }, uid) {
    if (!T.users.has(user) || user === uid) throw 'Пользователь не найден';
    const id = 'dm_' + [uid, user].sort().join('_');
    let c = T.chats.get(id);
    if (!c) { c = { id, type: 'dm', members: [uid, user].sort(), ts: now(), last: null }; save('chats', c); chatOut(c); }
    return { chat: c };
  },
  group(a, uid) {
    const title = str(a.title, 50); if (!title) throw 'Введите название';
    const mem = [...new Set([uid, ...(Array.isArray(a.members) ? a.members : [])])].filter(u => T.users.has(u)).slice(0, 500);
    const c = { id: 'g_' + rid(8), type: 'group', title, color: COLOR.test(a.color) ? a.color : '#1f8a4c', owner: uid, members: mem, ts: now(), last: null };
    save('chats', c); chatOut(c); return { chat: c };
  },
  channel(a, uid) {
    const title = str(a.title, 50); if (!title) throw 'Введите название';
    const handle = str(a.handle, 24).toLowerCase();
    if (handle && !/^[a-z0-9_]{3,24}$/.test(handle)) throw 'Адрес: 3–24 символа, латиница, цифры и _';
    if (handle && handles.has(handle)) throw 'Адрес @' + handle + ' уже занят';
    const c = { id: 'c_' + rid(8), type: 'channel', title, handle, desc: str(a.desc, 140), color: COLOR.test(a.color) ? a.color : '#1f8a4c', owner: uid, members: [uid], ts: now(), last: null };
    if (handle) handles.set(handle, c.id);
    save('chats', c); chatOut(c); return { chat: c };
  },
  sub({ chat, on }, uid) {
    const c = T.chats.get(chat); if (!c || c.type !== 'channel') throw 'Канал не найден';
    if (c.owner === uid) return { chat: c };
    c.members = on ? [...new Set([...c.members, uid])] : c.members.filter(u => u !== uid);
    save('chats', c); chatOut(c); return { chat: c };
  },
  add({ chat, users }, uid) {
    const c = T.chats.get(chat); if (!c || c.type !== 'group' || c.owner !== uid) throw 'Добавлять может только админ';
    c.members = [...new Set([...c.members, ...(Array.isArray(users) ? users : []).filter(u => T.users.has(u))])].slice(0, 500);
    save('chats', c); chatOut(c); return { chat: c };
  },
  leave({ chat }, uid) {
    const c = T.chats.get(chat); if (!c || c.type !== 'group' || !c.members.includes(uid)) throw 'Группа не найдена';
    c.members = c.members.filter(u => u !== uid);
    toUser(uid, { t: 'chatdel', id: c.id });
    if (!c.members.length) deleteChat(c);
    else { if (c.owner === uid) c.owner = c.members[0]; save('chats', c); chatOut(c); }
    return {};
  },
  delchat({ chat }, uid) {
    const c = T.chats.get(chat); if (!c || c.type === 'dm' || c.owner !== uid) throw 'Удалить может только создатель';
    const was = c.type === 'channel' ? null : [...c.members];
    deleteChat(c);
    if (was) was.forEach(u => toUser(u, { t: 'chatdel', id: c.id })); else toAll({ t: 'chatdel', id: c.id });
    return {};
  },
  profile(a, uid) {
    const u = T.users.get(uid);
    const name = str(a.name, 40), login = str(a.login, 20).toLowerCase();
    if (!name) throw 'Введите имя';
    if (!LOGIN.test(login)) throw 'Ник: 3–20 символов, латиница, цифры и _';
    if (login !== u.login) { if (byLogin.has(login)) throw 'Ник @' + login + ' уже занят'; byLogin.delete(u.login); byLogin.set(login, uid); u.login = login; }
    u.name = name; u.bio = str(a.bio, 80); if (COLOR.test(a.color)) u.color = a.color;
    save('users', u); toAll({ t: 'user', user: pub(u) }); return { user: pub(u) };
  },
  read({ chat, ts }, uid) {
    if (!T.chats.has(chat) || !(ts > 0)) return {};
    const r = T.reads.get(uid) || { id: uid, r: {} };
    if ((r.r[chat] || 0) < ts) { r.r[chat] = ts; save('reads', r); }
    return {};
  },
  typing({ chat }, uid, ws) {
    const c = T.chats.get(chat); if (!c || c.type === 'channel' || !c.members.includes(uid)) return {};
    const t = now(); if (ws.lastTyping && t - ws.lastTyping < 1500) return {}; ws.lastTyping = t;
    for (const u of c.members) if (u !== uid) toUser(u, { t: 'typing', chat: c.id, user: uid });
    return {};
  },
};

function hello(ws, uid) {
  const chats = [...T.chats.values()].filter(c => canView(c, uid));
  send(ws, { t: 'hello', me: pub(T.users.get(uid)), users: [...T.users.values()].map(pub), chats, reads: (T.reads.get(uid) || {}).r || {}, online: onlineIds() });
}

function attachWs(server) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
  wss.on('connection', ws => {
    ws.alive = true; ws.on('pong', () => { ws.alive = true; });
    const authT = setTimeout(() => ws.close(4001, 'auth'), 10e3);
    ws.on('message', raw => {
      let q; try { q = JSON.parse(raw); } catch { return; }
      if (!ws.uid) {
        clearTimeout(authT);
        const s = q.t === 'auth' && typeof q.token === 'string' && T.sessions.get(sha(q.token));
        if (!s || !T.users.has(s.user)) return ws.close(4001, 'auth');
        ws.uid = s.user;
        (sockets.get(ws.uid) || sockets.set(ws.uid, new Set()).get(ws.uid)).add(ws);
        hello(ws, ws.uid); pushOnline(); return;
      }
      const fn = Object.prototype.hasOwnProperty.call(actions, q.t) && actions[q.t];
      let res;
      try { if (!fn) throw 'Неизвестная команда'; res = { re: q.id, ok: true, data: fn(q, ws.uid, ws) }; }
      catch (e) { res = { re: q.id, ok: false, error: typeof e === 'string' ? e : 'Ошибка сервера' }; if (typeof e !== 'string') console.error(e); }
      if (q.id) send(ws, res);
    });
    ws.on('close', () => {
      clearTimeout(authT);
      const set = sockets.get(ws.uid); if (!set) return;
      set.delete(ws); if (!set.size) sockets.delete(ws.uid); pushOnline();
    });
  });
  setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); } }, 30e3).unref();
}

/* ================= http ================= */
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'],
};
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'";

function json(res, code, o) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); }
function body(req, max) {
  return new Promise((ok, no) => {
    const parts = []; let n = 0;
    req.on('data', d => { n += d.length; if (n > max) { no(Object.assign(new Error('big'), { code: 413 })); req.destroy(); } else parts.push(d); });
    req.on('end', () => ok(Buffer.concat(parts))); req.on('error', no);
  });
}
function authUser(req) {
  const h = req.headers.authorization || ''; const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  const s = t && T.sessions.get(sha(t)); return s && T.users.get(s.user);
}
async function newSession(uid) {
  const token = rid(24); const id = sha(token);
  save('sessions', { id, user: uid, ts: now() });
  return token;
}

async function api(req, res, p, ip) {
  if (p === '/api/health') return json(res, 200, { ok: true, users: T.users.size, store: store.name });
  if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
  if (p === '/api/register' || p === '/api/login') {
    if (limited(ip)) return json(res, 429, { error: 'Слишком много попыток — подождите 10 минут' });
    let a; try { a = JSON.parse((await body(req, 8192)).toString() || '{}'); } catch { return json(res, 400, { error: 'Плохой запрос' }); }
    const login = str(a.login, 20).toLowerCase().replace(/^@/, ''), pw = typeof a.password === 'string' ? a.password : '';
    if (p === '/api/register') {
      const name = str(a.name, 40);
      if (!name) return json(res, 400, { error: 'Введите имя' });
      if (!LOGIN.test(login)) return json(res, 400, { error: 'Ник: 3–20 символов, латиница, цифры и _' });
      if (pw.length < 6 || pw.length > 200) return json(res, 400, { error: 'Пароль — минимум 6 символов' });
      if (byLogin.has(login)) return json(res, 409, { error: 'Ник @' + login + ' уже занят' });
      const salt = rid(16), u = { id: 'u_' + rid(8), login, name, bio: str(a.bio, 80), color: COLOR.test(a.color) ? a.color : '#1f8a4c', salt, hash: await hashPw(pw, salt), ts: now() };
      if (byLogin.has(login)) return json(res, 409, { error: 'Ник @' + login + ' уже занят' });
      byLogin.set(login, u.id); save('users', u); toAll({ t: 'user', user: pub(u) });
      autoSubscribe(u.id);
      return json(res, 200, { token: await newSession(u.id), user: pub(u) });
    }
    const u = T.users.get(byLogin.get(login));
    const h = await hashPw(pw, u ? u.salt : 'x'.repeat(32));
    if (!u || !crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(u.hash, 'hex'))) return json(res, 401, { error: 'Неверный ник или пароль' });
    return json(res, 200, { token: await newSession(u.id), user: pub(u) });
  }
  if (p === '/api/logout') {
    const h = req.headers.authorization || ''; if (h.startsWith('Bearer ')) drop('sessions', sha(h.slice(7)));
    return json(res, 200, { ok: true });
  }
  if (p === '/api/upload') {
    const u = authUser(req); if (!u) return json(res, 401, { error: 'Войдите заново' });
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!TYPES.has(type)) return json(res, 415, { error: 'Этот формат файла не поддерживается' });
    let buf; try { buf = await body(req, MAX_UPLOAD); } catch (e) { return json(res, e.code === 413 ? 413 : 400, { error: 'Файл больше ' + (MAX_UPLOAD >> 20) + ' МБ' }); }
    if (!buf.length) return json(res, 400, { error: 'Пустой файл' });
    const id = rid(16);
    await store.putBlob(id, buf);
    save('media', { id, type, size: buf.length, owner: u.id, ts: now() });
    return json(res, 200, { id });
  }
  json(res, 404, { error: 'Нет такого адреса' });
}

async function media(req, res, id) {
  const md = /^[a-f0-9]{32}$/.test(id) && T.media.get(id);
  const b = md && await blob(id);
  if (!b) { res.writeHead(404); return res.end(); }
  const head = { 'Content-Type': md.type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" };
  const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (r && (r[1] || r[2])) {
    let s = r[1] ? +r[1] : b.length - +r[2], e = r[1] && r[2] ? Math.min(+r[2], b.length - 1) : b.length - 1;
    if (s < 0) s = 0;
    if (s > e || s >= b.length) { res.writeHead(416, { 'Content-Range': `bytes */${b.length}` }); return res.end(); }
    res.writeHead(206, { ...head, 'Content-Range': `bytes ${s}-${e}/${b.length}`, 'Content-Length': e - s + 1 });
    return res.end(req.method === 'HEAD' ? undefined : b.subarray(s, e + 1));
  }
  res.writeHead(200, { ...head, 'Content-Length': b.length });
  res.end(req.method === 'HEAD' ? undefined : b);
}

function serveStatic(req, res, p) {
  const f = STATIC[p];
  if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Не найдено'); }
  fs.readFile(path.join(__dirname, f[0]), (e, data) => {
    if (e) { res.writeHead(404); return res.end(); }
    const h = { 'Content-Type': f[1], 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Cache-Control': f[1].startsWith('image') ? 'public, max-age=86400' : 'no-cache' };
    if (f[0] === 'index.html') Object.assign(h, { 'Content-Security-Policy': CSP, 'Permissions-Policy': 'camera=(self), microphone=(self)' });
    res.writeHead(200, h); res.end(data);
  });
}

/* the official news channel, created once on an empty server */
function ensureNews() {
  if (T.users.size || T.chats.has('news')) return;
  let bot = T.users.get('u_ecobot');
  if (!bot) { bot = { id: 'u_ecobot', login: 'ecochat', name: 'Эко Чат', bio: 'Официальный канал', color: '#1f8a4c', salt: rid(16), hash: rid(64), ts: now() }; save('users', bot); byLogin.set(bot.login, bot.id); }
  const c = { id: 'news', type: 'channel', title: 'Эко Чат · Новости', handle: 'ecochat', desc: 'Новости приложения', color: '#1f8a4c', owner: bot.id, members: [bot.id], ts: now(), last: null };
  save('chats', c);
  const m = { id: rid(), chat: 'news', from: bot.id, ts: now(), kind: 'text', text: 'Добро пожаловать в Эко Чат!\n\nЗдесь есть личные чаты, группы и каналы, стикеры, фото, голосовые и кружки.\n\nПервый зарегистрированный пользователь становится автором этого канала.' };
  save('msgs', m); byChat.set('news', [m]); c.last = lastOf('news'); save('chats', c);
}
function autoSubscribe(uid) {
  const c = T.chats.get('news'); if (!c) return;
  if (c.owner === 'u_ecobot') c.owner = uid;   // first user runs the news channel
  if (!c.members.includes(uid)) c.members.push(uid);
  save('chats', c); chatOut(c);
}

(async () => {
  await loadAll();
  for (const c of T.chats.values()) if (c.handle) handles.set(c.handle, c.id);
  ensureNews();
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const go = p.startsWith('/api/') ? api(req, res, p, ip) : p.startsWith('/media/') ? media(req, res, p.slice(7)) : Promise.resolve(serveStatic(req, res, p));
    go.catch(e => { console.error(e); if (!res.headersSent) json(res, 500, { error: 'Ошибка сервера' }); else res.end(); });
  });
  attachWs(server);
  server.listen(PORT, () => console.log(`Эко Чат работает: http://localhost:${PORT}  (хранилище: ${store.name})`));
  const stop = async () => { server.close(); if (store.flush) await store.flush(); process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
})().catch(e => { console.error('Не удалось запустить сервер:', e); process.exit(1); });
