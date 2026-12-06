// Planner backend (shared by Neon Functions and Vercel): serves the page, handles login/password auth, stores each user's planner in Postgres.
import pg from 'pg';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { tgWebhook, tgApi } from './tg.mjs';

let PAGE = '';
const scrypt = promisify(crypto.scrypt);
// Accept the URL even if it was pasted as a whole snippet (e.g. psql 'postgresql://…').
const DB_URL = ((process.env.DATABASE_URL || '').match(/postgres(?:ql)?:\/\/[^\s'"]+/) || [process.env.DATABASE_URL])[0];
const pool = new pg.Pool({ connectionString: DB_URL, max: 5 });
pool.on('error', () => {}); // idle disconnects (scale-to-zero) are expected; the pool reconnects on next query

const SESSION_DAYS = 30;
const MAX_STATE_BYTES = 1_000_000;

let ready;
function migrate() {
  ready ??= pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id bigserial PRIMARY KEY,
      username text NOT NULL UNIQUE,
      pass_hash text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash text PRIMARY KEY,
      user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL);
    CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS planner (
      user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      data jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now());
    ALTER TABLE planner ADD COLUMN IF NOT EXISTS ver bigint NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS settings (key text PRIMARY KEY, value jsonb NOT NULL);
    CREATE TABLE IF NOT EXISTS tg_links (
      chat_id bigint PRIMARY KEY,
      user_id bigint NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS tg_codes (
      code text PRIMARY KEY,
      user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL);
    CREATE TABLE IF NOT EXISTS tg_pending (
      id bigserial PRIMARY KEY,
      chat_id bigint NOT NULL,
      text text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now());
    ALTER TABLE tg_pending ADD COLUMN IF NOT EXISTS cat text NOT NULL DEFAULT 'personal';
    ALTER TABLE tg_pending ADD COLUMN IF NOT EXISTS day text;
    ALTER TABLE tg_links ADD COLUMN IF NOT EXISTS kb int NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS tg_ai (
      chat_id bigint NOT NULL,
      day text NOT NULL,
      n int NOT NULL,
      PRIMARY KEY (chat_id, day));
    CREATE TABLE IF NOT EXISTS pw_resets (
      token_hash text PRIMARY KEY,
      user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL);
  `).catch(e => { ready = null; throw e; });
  return ready;
}

/* ---------- helpers ---------- */
const SEC = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
};
const json = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SEC, ...extra } });
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
async function checkPassword(pw, stored) {
  const [, s, k] = stored.split('$');
  const key = await scrypt(pw, Buffer.from(s, 'base64'), 64, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(k, 'base64');
  return want.length === key.length && crypto.timingSafeEqual(want, key);
}
const DUMMY_HASH = await hashPassword('timing-equaliser');

function cookies(req) {
  const out = {};
  for (const part of (req.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const sessionCookie = (token, maxAge) =>
  `sid=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

async function newSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await pool.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))`,
    [sha256(token), userId, SESSION_DAYS]);
  pool.query(`DELETE FROM sessions WHERE expires_at < now()`).catch(() => {});
  return sessionCookie(token, SESSION_DAYS * 86400);
}
async function currentUser(req) {
  const sid = cookies(req).sid;
  if (!sid) return null;
  const { rows } = await pool.query(
    `SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`, [sha256(sid)]);
  return rows[0] || null;
}

// Brute-force brake: at most 10 failed attempts per IP and per username in 15 minutes.
const fails = new Map();
const WINDOW = 15 * 60 * 1000, LIMIT = 10;
function limited(...keys) {
  const now = Date.now();
  return keys.some(k => { const f = fails.get(k); return f && now - f.t < WINDOW && f.n >= LIMIT; });
}
function fail(...keys) {
  const now = Date.now();
  for (const k of keys) {
    const f = fails.get(k);
    if (!f || now - f.t >= WINDOW) fails.set(k, { n: 1, t: now }); else f.n++;
  }
  if (fails.size > 5000) for (const [k, f] of fails) if (now - f.t >= WINDOW) fails.delete(k);
}

const USER_RE = /^[a-z0-9_.-]{3,32}$/;
async function readBody(req, max = 10_000) {
  const text = await req.text();
  if (text.length > max) throw Object.assign(new Error('too_large'), { status: 413 });
  try { return JSON.parse(text || '{}'); } catch { throw Object.assign(new Error('bad_json'), { status: 400 }); }
}

/* ---------- handler ---------- */
async function handle(req) {
  const url = new URL(req.url);
  const path = url.pathname;

  if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
    return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...SEC } });
  }
  if (path === '/tg/hook' && req.method === 'POST') { await migrate(); return tgWebhook(req, ctx); }
  if (!path.startsWith('/api/')) return new Response('Not found', { status: 404, headers: SEC });

  // Writes must come from this page: same-origin fetch with a JSON body.
  if (req.method !== 'GET') {
    const origin = req.headers.get('origin');
    if (origin && origin !== url.origin) return json({ error: 'Запрос с чужого сайта отклонён' }, 403);
    if (!(req.headers.get('content-type') || '').includes('application/json')) return json({ error: 'Нужен JSON' }, 415);
  }

  await migrate();
  const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';

  if (path === '/api/register' && req.method === 'POST') {
    const { username = '', password = '' } = await readBody(req);
    const name = String(username).trim().toLowerCase();
    if (!USER_RE.test(name)) return json({ error: 'Логин: от 3 до 32 символов, латинские буквы, цифры, точка, дефис или подчёркивание' }, 400);
    if (String(password).length < 8) return json({ error: 'Пароль должен быть не короче 8 символов' }, 400);
    if (String(password).length > 200) return json({ error: 'Пароль слишком длинный' }, 400);
    if (limited('ip:' + ip)) return json({ error: 'Слишком много попыток. Подождите 15 минут' }, 429);
    const hash = await hashPassword(String(password));
    const { rows } = await pool.query(
      `INSERT INTO users (username, pass_hash) VALUES ($1, $2) ON CONFLICT (username) DO NOTHING RETURNING id`, [name, hash]);
    if (!rows[0]) { fail('ip:' + ip); return json({ error: 'Такой логин уже занят' }, 409); }
    return json({ username: name }, 201, { 'set-cookie': await newSession(rows[0].id) });
  }

  if (path === '/api/login' && req.method === 'POST') {
    const { username = '', password = '' } = await readBody(req);
    const name = String(username).trim().toLowerCase();
    if (limited('ip:' + ip, 'u:' + name)) return json({ error: 'Слишком много попыток. Подождите 15 минут' }, 429);
    const { rows } = await pool.query(`SELECT id, pass_hash FROM users WHERE username = $1`, [name]);
    const ok = await checkPassword(String(password).slice(0, 200), rows[0]?.pass_hash || DUMMY_HASH);
    if (!rows[0] || !ok) { fail('ip:' + ip, 'u:' + name); return json({ error: 'Неверный логин или пароль' }, 401); }
    return json({ username: name }, 200, { 'set-cookie': await newSession(rows[0].id) });
  }

  // One-time password reset link (…/#reset=TOKEN). Tokens are issued by the site owner; only their sha256 is stored.
  if (path === '/api/reset' && req.method === 'POST') {
    const { token = '', password = '' } = await readBody(req);
    if (limited('ip:' + ip)) return json({ error: 'Слишком много попыток. Подождите 15 минут' }, 429);
    if (String(password).length < 8) return json({ error: 'Пароль должен быть не короче 8 символов' }, 400);
    if (String(password).length > 200) return json({ error: 'Пароль слишком длинный' }, 400);
    const { rows } = await pool.query(
      `DELETE FROM pw_resets WHERE token_hash = $1 RETURNING user_id, expires_at > now() AS fresh`, [sha256(String(token))]);
    if (!rows[0] || !rows[0].fresh) { fail('ip:' + ip); return json({ error: 'Ссылка недействительна или устарела. Попросите новую' }, 400); }
    const userId = rows[0].user_id;
    await pool.query(`UPDATE users SET pass_hash = $2 WHERE id = $1`, [userId, await hashPassword(String(password))]);
    await pool.query(`DELETE FROM sessions WHERE user_id = $1`, [userId]); // log out everywhere
    const { rows: u } = await pool.query(`SELECT username FROM users WHERE id = $1`, [userId]);
    return json({ username: u[0].username }, 200, { 'set-cookie': await newSession(userId) });
  }

  if (path === '/api/logout' && req.method === 'POST') {
    const sid = cookies(req).sid;
    if (sid) await pool.query(`DELETE FROM sessions WHERE token_hash = $1`, [sha256(sid)]);
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });
  }

  const user = await currentUser(req);
  if (!user) return json({ error: 'Нужно войти' }, 401);

  if (path === '/api/me' && req.method === 'GET') return json({ username: user.username });

  if (path === '/api/state' && req.method === 'GET') {
    const { rows } = await pool.query(`SELECT data, ver FROM planner WHERE user_id = $1`, [user.id]);
    return json({ data: rows[0]?.data ?? null, ver: Number(rows[0]?.ver ?? 0) });
  }
  if (path === '/api/state' && req.method === 'PUT') {
    const { data, ver } = await readBody(req, MAX_STATE_BYTES);
    if (!data || typeof data !== 'object' || !Array.isArray(data.items) || !Array.isArray(data.goals))
      return json({ error: 'Неверный формат данных' }, 400);
    if (!Number.isSafeInteger(ver)) { // older open tabs: unconditional save
      const { rows } = await pool.query(
        `INSERT INTO planner (user_id, data, updated_at, ver) VALUES ($1, $2, now(), 1)
         ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, updated_at = now(), ver = planner.ver + 1 RETURNING ver`, [user.id, data]);
      return json({ ok: true, ver: Number(rows[0].ver) });
    }
    // Save only if nobody (e.g. the Telegram bot) changed the planner since this tab loaded it.
    let r = await pool.query(
      `UPDATE planner SET data = $2, ver = ver + 1, updated_at = now() WHERE user_id = $1 AND ver = $3 RETURNING ver`, [user.id, data, ver]);
    if (!r.rows[0] && ver === 0)
      r = await pool.query(`INSERT INTO planner (user_id, data, ver) VALUES ($1, $2, 1) ON CONFLICT (user_id) DO NOTHING RETURNING ver`, [user.id, data]);
    if (r.rows[0]) return json({ ok: true, ver: Number(r.rows[0].ver) });
    const cur = await pool.query(`SELECT data, ver FROM planner WHERE user_id = $1`, [user.id]);
    return json({ conflict: true, data: cur.rows[0]?.data ?? null, ver: Number(cur.rows[0]?.ver ?? 0) }, 409);
  }

  if (path.startsWith('/api/tg')) return tgApi(req, path, user, url, ctx);

  return json({ error: 'Не найдено' }, 404);
}
const ctx = { pool, json, readBody, sha256 };

// page: the contents of page.html (bundled as text on Neon, read from disk on Vercel)
export function makeHandler(page) {
  PAGE = page;
  return handler;
}
const handler = {
  async fetch(req) {
    try { return await handle(req); }
    catch (e) {
      if (e.status) return json({ error: e.status === 413 ? 'Слишком много данных' : 'Неверный запрос' }, e.status);
      console.error(e);
      return json({ error: 'Ошибка сервера, попробуйте ещё раз' }, 500);
    }
  },
};
