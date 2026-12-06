// Telegram bot for the planner: add tasks for any day (or the week) and tick them off from a chat.
import crypto from 'node:crypto';
import { askClaude, aiConfigured, describeError, DAILY_LIMIT } from './ai.mjs';

const TZ = 'Europe/Berlin';
const KBV = 3; // bump when the reply keyboard changes, so linked chats get the new one
const BTN = { today: '📅 Сегодня', tomorrow: '➡️ Завтра', week: '🗓 Неделя', cal: '📆 Календарь', help: '❓ Помощь' };
const KEYBOARD = {
  keyboard: [[{ text: BTN.today }, { text: BTN.tomorrow }], [{ text: BTN.week }, { text: BTN.cal }], [{ text: BTN.help }]],
  resize_keyboard: true, is_persistent: true,
};
const COMMANDS = [
  { command: 'today', description: 'Задачи на сегодня' },
  { command: 'tomorrow', description: 'Задачи на завтра' },
  { command: 'week', description: 'Задачи на неделю' },
  { command: 'cal', description: 'Календарь' },
  { command: 'ask', description: 'Спросить ИИ' },
  { command: 'help', description: 'Как пользоваться' }];
const HELP = [
  'Как пользоваться:',
  '',
  '➕ Напишите задачу, например «завтра поехать на фломаркт» или «12 декабря термин у врача». Если в тексте есть дата (сегодня, завтра, послезавтра, в пятницу, 12.12, 12 декабря), она распознается автоматически. Иначе выберите кнопку: Сегодня, Завтра, Послезавтра, На эту неделю или «📆 Другой день».',
  '👤/💼 Сверху можно переключить: личное или работа.',
  'Несколько задач сразу — каждую с новой строки.',
  '',
  `✅ «${BTN.today}», «${BTN.tomorrow}», «${BTN.week}» показывают список. Нажмите на задачу, чтобы отметить её выполненной.`,
  `📆 «${BTN.cal}» — посмотреть задачи на любой день.`,
  '',
  '🤖 /ask и вопрос — спросить ИИ. Например: /ask что мне сделать сначала сегодня? Он видит ваши задачи на сегодня, завтра и неделю.',
  '',
  'Всё сразу появляется в планере на сайте.',
].join('\n');

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const addDays = (dk, n) => { const d = new Date(dk + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dow = dk => (new Date(dk + 'T12:00:00Z').getUTCDay() + 6) % 7; // 0 = Monday
const weekOf = dk => addDays(dk, -dow(dk));
const fmtD = (dk, o) => new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', ...o }).format(new Date(dk + 'T12:00:00Z'));
const short = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const compact = dk => dk.replace(/-/g, '');
const expand = s => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
const validDk = dk => /^\d{4}-\d{2}-\d{2}$/.test(dk) && new Date(dk + 'T12:00:00Z').toISOString().slice(0, 10) === dk;
function dayName(dk) {
  const t = today();
  const rel = dk === t ? 'Сегодня' : dk === addDays(t, 1) ? 'Завтра' : dk === addDays(t, 2) ? 'Послезавтра' : '';
  const s = fmtD(dk, { weekday: 'short', day: 'numeric', month: 'short' }).replace('.', '');
  return rel ? `${rel}, ${s}` : cap(s);
}
const weekName = wk => `неделя ${fmtD(wk, { day: 'numeric', month: 'short' })} – ${fmtD(addDays(wk, 6), { day: 'numeric', month: 'short' })}`.replace(/\./g, '');

/* ---------- dates written in the task text ---------- */
const MONTHS = ['янв', 'фев', 'мар', 'апр', 'ма', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const WD = [/^понедельник/, /^вторник/, /^сред/, /^четверг/, /^пятниц/, /^суббот/, /^воскресень/];
const NB = '(?<![\\p{L}\\d])', NA = '(?![\\p{L}\\d])';
const PRE = '(?:(?:на|в|во|к)\\s+)?';
const RX = [
  { re: new RegExp(`${NB}${PRE}послезавтра${NA}`, 'iu'), f: t => addDays(t, 2) },
  { re: new RegExp(`${NB}${PRE}завтра${NA}`, 'iu'), f: t => addDays(t, 1) },
  { re: new RegExp(`${NB}${PRE}сегодня${NA}`, 'iu'), f: t => t },
  { re: new RegExp(`${NB}${PRE}(понедельник|вторник|среду|среда|четверг|пятницу|пятница|субботу|суббота|воскресенье)${NA}`, 'iu'),
    f: (t, m) => { const w = WD.findIndex(r => r.test(m[1].toLowerCase())); let n = (w - dow(t) + 7) % 7; if (!n) n = 7; return addDays(t, n); } },
  { re: new RegExp(`${NB}${PRE}(\\d{1,2})\\.(\\d{1,2})(?:\\.(\\d{2,4}))?${NA}`, 'iu'), f: (t, m) => mkDate(t, +m[1], +m[2], m[3]) },
  { re: new RegExp(`${NB}${PRE}(\\d{1,2})(?:-?го)?\\s+(январ\\p{L}*|феврал\\p{L}*|март\\p{L}*|апрел\\p{L}*|ма[яй]|июн\\p{L}*|июл\\p{L}*|август\\p{L}*|сентябр\\p{L}*|октябр\\p{L}*|ноябр\\p{L}*|декабр\\p{L}*|янв|фев|мар|апр|авг|сен|окт|ноя|дек)\\.?${NA}`, 'iu'),
    f: (t, m) => { const s = m[2].toLowerCase(); const mo = MONTHS.findIndex(p => s.startsWith(p)) + 1; return mkDate(t, +m[1], mo, null); } },
];
function mkDate(t, d, m, y) {
  if (!m || m > 12 || d < 1 || d > 31) return null;
  let yy = y ? (+y < 100 ? 2000 + +y : +y) : +t.slice(0, 4);
  let dk = `${yy}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  if (!validDk(dk)) return null;
  if (!y && dk < t) { dk = `${yy + 1}${dk.slice(4)}`; if (!validDk(dk)) return null; }
  return dk;
}
// "завтра поехать на фломаркт" → { day: tomorrow, title: "Поехать на фломаркт" }
export function parseDay(text, t = today()) {
  for (const { re, f } of RX) {
    const m = text.match(re);
    if (!m) continue;
    const day = f(t, m);
    if (!day) continue;
    const title = (text.slice(0, m.index) + ' ' + text.slice(m.index + m[0].length))
      .replace(/\s+([,.!?])/g, '$1').replace(/\s{2,}/g, ' ').replace(/^[\s,.:;–-]+|[\s,:;–-]+$/g, '').trim();
    return { day, title: title ? cap(title) : text };
  }
  return { day: null, title: text };
}

async function getTg(pool) {
  const { rows } = await pool.query(`SELECT value FROM settings WHERE key = 'tg'`);
  return rows[0]?.value || null;
}
export async function call(token, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw Object.assign(new Error(j.description || 'telegram error'), { tg: true, code: j.error_code });
  return j.result;
}

// Change one user's planner atomically; bumps ver so open browser tabs merge instead of overwriting.
async function mutate(pool, userId, fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows } = await c.query(`SELECT data FROM planner WHERE user_id = $1 FOR UPDATE`, [userId]);
    const data = rows[0]?.data && Array.isArray(rows[0].data.items) ? rows[0].data : { v: 1, items: [], goals: [] };
    const res = fn(data);
    if (res !== undefined && res !== false) {
      data.updated = Date.now();
      await c.query(
        `INSERT INTO planner (user_id, data, ver, updated_at) VALUES ($1, $2, 1, now())
         ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, ver = planner.ver + 1, updated_at = now()`, [userId, data]);
    }
    await c.query('COMMIT');
    return res;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}
async function loadData(pool, userId) {
  const { rows } = await pool.query(`SELECT data FROM planner WHERE user_id = $1`, [userId]);
  return rows[0]?.data && Array.isArray(rows[0].data.items) ? rows[0].data : { items: [] };
}

/* ---------- views ---------- */
// spec: "D20261205" = that day, "W20261130" = week starting that Monday
function normSpec(s) {
  if (s === 'd') return 'D' + compact(today());
  if (s === 'w') return 'W' + compact(weekOf(today()));
  return /^[DW]\d{8}$/.test(s) && validDk(expand(s.slice(1))) ? s : null;
}
function listView(data, spec) {
  const isDay = spec[0] === 'D', key = expand(spec.slice(1));
  const items = data.items.filter(i => i.scope === (isDay ? 'day' : 'week') && i.key === key);
  items.sort((a, b) => (a.cat === b.cat ? 0 : a.cat === 'work' ? -1 : 1));
  const head = isDay ? `📅 ${dayName(key)}` : `🗓 ${cap(weekName(key))}`;
  const done = items.filter(i => i.done).length;
  const text = items.length
    ? `${head}\nВыполнено ${done} из ${items.length}${done === items.length ? ' 🎉' : ''}\n\nНажмите на задачу, чтобы отметить ✅`
    : `${head}\n\nЗадач нет. Напишите мне задачу, и я добавлю её.`;
  const rows = items.slice(0, 90).map(i => [{
    text: `${i.done ? '✅' : '⬜️'} ${i.cat === 'work' ? '💼' : '👤'} ${short(String(i.title), 48)}`,
    callback_data: `t:${spec}:${String(i.id).slice(0, 40)}`,
  }]);
  const step = isDay ? 1 : 7, prev = addDays(key, -step), next = addDays(key, step);
  rows.push([
    { text: '‹', callback_data: `r:${spec[0]}${compact(prev)}` },
    { text: '📆', callback_data: `v:M${key.slice(0, 7).replace('-', '')}` },
    { text: '🔄', callback_data: `r:${spec}` },
    { text: '›', callback_data: `r:${spec[0]}${compact(next)}` },
  ]);
  return { text, reply_markup: { inline_keyboard: rows } };
}

// Month grid. pick: day callback prefix; nav: month callback prefix; marks: Map dayKey → '•'/'✓'; minDay: earlier days are blank
function calRows(ym, pick, nav, { marks, minDay } = {}) {
  const [y, m] = [+ym.slice(0, 4), +ym.slice(4, 6)];
  const first = `${ym.slice(0, 4)}-${ym.slice(4, 6)}-01`;
  const prevYm = m === 1 ? `${y - 1}12` : `${y}${String(m - 1).padStart(2, '0')}`;
  const nextYm = m === 12 ? `${y + 1}01` : `${y}${String(m + 1).padStart(2, '0')}`;
  const title = cap(fmtD(first, { month: 'long', year: 'numeric' }).replace(/\s*г\.?$/, ''));
  const N = { text: ' ', callback_data: 'n' };
  const rows = [
    [{ text: '‹', callback_data: nav + prevYm }, { text: title, callback_data: nav + ym }, { text: '›', callback_data: nav + nextYm }],
    ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map(t => ({ text: t, callback_data: 'n' })),
  ];
  const dim = new Date(Date.UTC(y, m, 0)).getUTCDate(), t = today();
  let row = Array(dow(first)).fill(N);
  for (let d = 1; d <= dim; d++) {
    const dk = `${first.slice(0, 8)}${String(d).padStart(2, '0')}`;
    if (minDay && dk < minDay) row.push(N);
    else row.push({ text: (dk === t ? `[${d}]` : String(d)) + (marks?.get(dk) || ''), callback_data: pick + compact(dk) });
    if (row.length === 7) { rows.push(row); row = []; }
  }
  if (row.length) rows.push([...row, ...Array(7 - row.length).fill(N)]);
  return rows;
}
function calView(data, ym) {
  const marks = new Map();
  for (const i of data.items) if (i.scope === 'day' && i.key?.startsWith(`${ym.slice(0, 4)}-${ym.slice(4, 6)}`)) {
    if (!i.done) marks.set(i.key, '•'); else if (!marks.has(i.key)) marks.set(i.key, '✓');
  }
  return {
    text: '📆 Календарь\n• — есть задачи, ✓ — всё сделано.\nНажмите на день, чтобы увидеть задачи.',
    reply_markup: { inline_keyboard: calRows(ym, 'r:D', 'v:M', { marks }) },
  };
}

// "Where to add?" card for a pending task
function choiceView(p, picking) {
  const lines = p.text.split('\n');
  const where = p.cat === 'work' ? '💼 Работа' : '👤 Личное';
  const body = lines.length > 1 ? `${lines.length} задачи:\n${lines.map(l => '• ' + l).join('\n')}` : `«${p.text}»`;
  const a = act => `a:${p.id}:${act}`;
  const catRow = [
    { text: (p.cat !== 'work' ? '● ' : '') + '👤 Личное', callback_data: a('cp') },
    { text: (p.cat === 'work' ? '● ' : '') + '💼 Работа', callback_data: a('cw') },
  ];
  if (picking) {
    return {
      text: `${body}\n${where}\n\nВыберите день:`,
      reply_markup: { inline_keyboard: [catRow, ...calRows(picking, a('D'), a('M'), { minDay: today() }), [{ text: '← Назад', callback_data: a('b') }]] },
    };
  }
  const t = today(), d1 = addDays(t, 1), d2 = addDays(t, 2);
  const rows = [catRow];
  if (p.day && ![t, d1, d2].includes(p.day)) rows.push([{ text: `⭐ ${dayName(p.day)}`, callback_data: a('D' + compact(p.day)) }]);
  const star = dk => (p.day === dk ? '⭐ ' : '');
  rows.push([
    { text: star(t) + 'Сегодня', callback_data: a('D' + compact(t)) },
    { text: star(d1) + 'Завтра', callback_data: a('D' + compact(d1)) },
    { text: star(d2) + 'Послезавтра', callback_data: a('D' + compact(d2)) },
  ]);
  rows.push([{ text: '🗓 На эту неделю', callback_data: a('W' + compact(weekOf(t))) }, { text: '📆 Другой день', callback_data: a('M' + compact(t).slice(0, 6)) }]);
  rows.push([{ text: '✖️ Отмена', callback_data: a('x') }]);
  const hint = p.day ? `Дата из текста: ${dayName(p.day)}. Нажмите ⭐ или выберите другой день.` : 'Когда?';
  return { text: `${body}\n${where}\n\n${hint}`, reply_markup: { inline_keyboard: rows } };
}

/* ---------- webhook ---------- */
export async function tgWebhook(req, { pool }) {
  const ok = () => new Response('ok');
  const tg = await getTg(pool);
  const got = Buffer.from(req.headers.get('x-telegram-bot-api-secret-token') || '');
  const want = Buffer.from(tg?.secret || '');
  if (!tg || got.length !== want.length || !crypto.timingSafeEqual(got, want)) return new Response('forbidden', { status: 403 });
  let upd;
  try { upd = JSON.parse(await req.text()); } catch { return ok(); }
  const send = (m, b) => call(tg.token, m, b);
  try {
    if (upd.message) await onMessage(pool, send, upd.message);
    else if (upd.callback_query) await onCallback(pool, send, upd.callback_query);
  } catch (e) {
    console.error('tg update failed', e.message);
  }
  return ok(); // always 200 so Telegram doesn't retry the same update forever
}

async function linked(pool, chatId) {
  const { rows } = await pool.query(`SELECT user_id, kb FROM tg_links WHERE chat_id = $1`, [chatId]);
  return rows[0] || null;
}

async function onMessage(pool, send, msg) {
  const chatId = msg.chat?.id;
  if (!chatId || msg.chat.type !== 'private') return;
  const text = String(msg.text || '').trim();
  const reply = (t, extra = {}) => send('sendMessage', { chat_id: chatId, text: t, ...extra });

  const start = text.match(/^\/start(?:@\w+)?(?:\s+([A-Za-z0-9_-]{8,64}))?$/);
  if (start && start[1]) {
    const { rows } = await pool.query(
      `DELETE FROM tg_codes WHERE code = $1 RETURNING user_id, expires_at > now() AS fresh`, [start[1]]);
    if (!rows[0] || !rows[0].fresh) return reply('Ссылка устарела. Откройте планер на сайте → «Бот» → «Подключить мой Телеграм» ещё раз.');
    const userId = rows[0].user_id;
    await pool.query(`DELETE FROM tg_links WHERE chat_id = $1 OR user_id = $2`, [chatId, userId]);
    await pool.query(`INSERT INTO tg_links (chat_id, user_id, kb) VALUES ($1, $2, $3)`, [chatId, userId, KBV]);
    const { rows: u } = await pool.query(`SELECT username FROM users WHERE id = $1`, [userId]);
    return reply(`Готово! Телеграм подключён к планеру (логин ${u[0]?.username}).\n\n${HELP}`, { reply_markup: KEYBOARD });
  }

  const link = await linked(pool, chatId);
  if (!link) return reply('Привет! Чтобы бот видел ваш планер, откройте его на сайте, нажмите «Бот» → «Подключить мой Телеграм» и затем «Старт» здесь.');
  const userId = link.user_id;
  if ((link.kb ?? 0) < KBV) {
    await pool.query(`UPDATE tg_links SET kb = $2 WHERE chat_id = $1`, [chatId, KBV]);
    await send('setMyCommands', { commands: COMMANDS }).catch(() => {});
    await reply('🆕 Обновление: теперь бот умеет ставить задачи на любой день (например «завтра поехать за покупками»), а ещё в нём есть ИИ. Напишите /ask и вопрос, например: /ask что мне сделать сначала сегодня?', { reply_markup: KEYBOARD });
  }

  const show = async spec => send('sendMessage', { chat_id: chatId, ...listView(await loadData(pool, userId), spec) });
  if (/^\/start/.test(text) || /^\/help/.test(text) || text === BTN.help || text === '❓ Помощь') return reply(HELP, { reply_markup: KEYBOARD });
  if (/^\/today/.test(text) || text === BTN.today) return show('D' + compact(today()));
  if (/^\/tomorrow/.test(text) || text === BTN.tomorrow) return show('D' + compact(addDays(today(), 1)));
  if (/^\/week/.test(text) || text === BTN.week) return show('W' + compact(weekOf(today())));
  if (/^\/cal/.test(text) || text === BTN.cal)
    return send('sendMessage', { chat_id: chatId, ...calView(await loadData(pool, userId), compact(today()).slice(0, 6)) });
  const ask = text.match(/^\/ask(?:@\w+)?(?:\s+([\s\S]+))?$/i);
  if (ask) return onAsk(pool, send, chatId, userId, (ask[1] || '').trim());
  if (!text || text.startsWith('/')) return reply('Напишите задачу, например «завтра купить продукты».', { reply_markup: KEYBOARD });

  const lines = text.split('\n').map(s => s.replace(/^[-•*\d.)\s]+(?=\S)/, '').trim()).filter(Boolean).slice(0, 20);
  let day = null, clean;
  if (lines.length === 1) { const r = parseDay(lines[0]); day = r.day; clean = short(r.title, 200); }
  else clean = lines.map(s => short(s, 200)).join('\n');
  await pool.query(`DELETE FROM tg_pending WHERE created_at < now() - interval '2 days'`);
  const { rows } = await pool.query(
    `INSERT INTO tg_pending (chat_id, text, day) VALUES ($1, $2, $3) RETURNING id, text, cat, day`, [chatId, clean, day]);
  return send('sendMessage', { chat_id: chatId, ...choiceView(rows[0]) });
}

// /ask: answer with Claude, using the user's tasks for today, tomorrow and this week as context.
async function onAsk(pool, send, chatId, userId, question) {
  const reply = t => send('sendMessage', { chat_id: chatId, text: t });
  if (!question) return reply('Напишите вопрос после /ask, например:\n/ask что мне сделать сначала сегодня?\n/ask как добавить задачу на пятницу?');
  if (!aiConfigured()) return reply('ИИ пока не подключён: владельцу планера нужно добавить ключ ANTHROPIC_API_KEY в настройках Vercel.');
  const { rows } = await pool.query(
    `INSERT INTO tg_ai (chat_id, day, n) VALUES ($1, $2, 1)
     ON CONFLICT (chat_id, day) DO UPDATE SET n = tg_ai.n + 1 RETURNING n`, [chatId, today()]);
  if (rows[0].n > DAILY_LIMIT) return reply(`На сегодня лимит вопросов к ИИ исчерпан (${DAILY_LIMIT}). Завтра можно снова.`);
  await send('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  let answer;
  try {
    answer = await askClaude(short(question, 2000), aiContext(await loadData(pool, userId)));
  } catch (e) {
    console.error('ai failed', e?.status, e?.message);
    return reply('Не получилось спросить ИИ: ' + describeError(e) + '.');
  }
  return reply(short(answer, 4000)); // Telegram limit is 4096 characters
}

function aiContext(data) {
  const t = today(), d1 = addDays(t, 1), wk = weekOf(t);
  const fmt = list => list.length
    ? list.map(i => `- [${i.done ? 'x' : ' '}] ${i.cat === 'work' ? 'Работа' : 'Личное'}: ${short(String(i.title), 200)}`).join('\n')
    : '(нет задач)';
  const pick = (scope, key) => data.items.filter(i => i.scope === scope && i.key === key).slice(0, 60);
  return [
    `Сегодня ${dayName(t)} (${t}).`,
    `Задачи на сегодня:\n${fmt(pick('day', t))}`,
    `Задачи на завтра (${dayName(d1)}):\n${fmt(pick('day', d1))}`,
    `Задачи на эту неделю (${weekName(wk)}):\n${fmt(pick('week', wk))}`,
  ].join('\n\n');
}

async function onCallback(pool, send, cq) {
  const chatId = cq.message?.chat?.id, msgId = cq.message?.message_id;
  const answer = t => send('answerCallbackQuery', { callback_query_id: cq.id, ...(t ? { text: t } : {}) }).catch(() => {});
  const edit = view => send('editMessageText', { chat_id: chatId, message_id: msgId, ...view }).catch(e => {
    if (!/not modified/.test(e.message)) throw e;
  });
  const data = String(cq.data || '');
  if (data === 'n') return answer();
  const link = chatId && await linked(pool, chatId);
  if (!link) return answer('Сначала подключите Телеграм на сайте планера');
  const userId = link.user_id;
  const [kind, a, b] = data.split(':');

  if (kind === 'a' && /^\d+$/.test(a)) {
    const { rows } = await pool.query(`SELECT id, text, cat, day FROM tg_pending WHERE id = $1 AND chat_id = $2`, [a, chatId]);
    const p = rows[0];
    if (!p) return answer('Уже добавлено');
    if (b === 'x') {
      await pool.query(`DELETE FROM tg_pending WHERE id = $1`, [a]);
      await answer('Отменено');
      return edit({ text: '✖️ Отменено' });
    }
    if (b === 'cp' || b === 'cw') {
      p.cat = b === 'cw' ? 'work' : 'personal';
      await pool.query(`UPDATE tg_pending SET cat = $2 WHERE id = $1`, [a, p.cat]);
      await answer(p.cat === 'work' ? '💼 Работа' : '👤 Личное');
      const picking = cq.message?.text?.endsWith('Выберите день:') ? (cq.message.reply_markup?.inline_keyboard?.[1]?.[1]?.callback_data || '').slice(-6) : null;
      return edit(choiceView(p, /^\d{6}$/.test(picking || '') ? picking : null));
    }
    if (b === 'b') { await answer(); return edit(choiceView(p)); }
    if (/^M\d{6}$/.test(b || '')) { await answer(); return edit(choiceView(p, b.slice(1))); }
    // legacy buttons from the first version
    const legacy = { dp: ['D', 'personal'], dw: ['D', 'work'], wp: ['W', 'personal'], ww: ['W', 'work'] }[b];
    let target = legacy ? (legacy[0] === 'D' ? 'D' + compact(today()) : 'W' + compact(weekOf(today()))) : b;
    if (legacy) p.cat = legacy[1];
    if (!/^[DW]\d{8}$/.test(target || '') || !validDk(expand(target.slice(1)))) return answer();
    const { rows: del } = await pool.query(`DELETE FROM tg_pending WHERE id = $1 RETURNING id`, [a]);
    if (!del[0]) return answer('Уже добавлено');
    const scope = target[0] === 'D' ? 'day' : 'week', key = expand(target.slice(1));
    const titles = p.text.split('\n').filter(Boolean);
    await mutate(pool, userId, d => { for (const title of titles) d.items.push({ id: uid(), scope, key, title, cat: p.cat, done: false }); return true; });
    await answer('Добавлено ✅');
    const where = `${p.cat === 'work' ? '💼 Работа' : '👤 Личное'} · ${scope === 'day' ? dayName(key) : weekName(key)}`;
    return edit({
      text: `✅ Добавлено: ${where}\n\n${titles.map(t => '• ' + t).join('\n')}`,
      reply_markup: { inline_keyboard: [[{ text: scope === 'day' ? '📅 Задачи на этот день' : '🗓 Задачи на неделю', callback_data: `r:${target}` }]] },
    });
  }

  if (kind === 't') {
    const spec = normSpec(a);
    if (!spec || !b) return answer();
    const res = await mutate(pool, userId, d => {
      const it = d.items.find(i => String(i.id).slice(0, 40) === b);
      if (!it) return false;
      it.done = !it.done;
      return it.done ? 'Выполнено ✅' : 'Отметка снята';
    });
    await answer(res || 'Задача не найдена, обновляю список');
    return edit(listView(await loadData(pool, userId), spec));
  }

  if (kind === 'r') {
    const spec = normSpec(a);
    if (!spec) return answer();
    await answer();
    const view = listView(await loadData(pool, userId), spec);
    // From an "added" confirmation keep it and open the list below; otherwise switch this message.
    if (cq.message?.text?.startsWith('✅ Добавлено')) return send('sendMessage', { chat_id: chatId, ...view });
    return edit(view);
  }

  if (kind === 'v' && /^M\d{6}$/.test(a || '')) {
    await answer();
    return edit(calView(await loadData(pool, userId), a.slice(1)));
  }
  return answer();
}

/* ---------- site API: /api/tg/* ---------- */
export async function tgApi(req, path, user, url, { pool, json, readBody }) {
  const tg = await getTg(pool);
  const canSetup = !tg || String(tg.owner) === String(user.id);

  if (path === '/api/tg' && req.method === 'GET') {
    const { rows } = await pool.query(`SELECT 1 FROM tg_links WHERE user_id = $1`, [user.id]);
    return json({ configured: !!tg, bot: tg?.bot || null, canSetup, linked: !!rows[0] });
  }

  if (path === '/api/tg/token' && req.method === 'POST') {
    if (!canSetup) return json({ error: 'Бота настраивает владелец' }, 403);
    const token = String((await readBody(req)).token || '').trim();
    if (!/^\d{5,15}:[A-Za-z0-9_-]{30,60}$/.test(token))
      return json({ error: 'Это не похоже на токен. Он выглядит так: 1234567890:AAH… (цифры, двоеточие, буквы)' }, 400);
    let me;
    try { me = await call(token, 'getMe'); }
    catch (e) { return json({ error: e.tg ? 'Телеграм не принял этот токен. Скопируйте его из @BotFather ещё раз' : 'Не удалось связаться с Телеграмом' }, 400); }
    const secret = crypto.randomBytes(32).toString('hex');
    const origin = url.hostname === 'localhost' ? url.origin : `https://${url.host}`;
    try {
      await call(token, 'setWebhook', { url: `${origin}/tg/hook`, secret_token: secret, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
      await call(token, 'setMyCommands', { commands: COMMANDS });
    } catch (e) { return json({ error: 'Телеграм не дал подключить бота: ' + e.message }, 502); }
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('tg', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [{ token, secret, bot: me.username, owner: user.id }]);
    if (tg && tg.token !== token) await pool.query(`DELETE FROM tg_links`); // a new bot has different chats
    return json({ ok: true, bot: me.username });
  }

  if (path === '/api/tg/link' && req.method === 'POST') {
    if (!tg) return json({ error: 'Бот ещё не настроен' }, 400);
    const code = crypto.randomBytes(12).toString('base64url');
    await pool.query(`DELETE FROM tg_codes WHERE user_id = $1 OR expires_at < now()`, [user.id]);
    await pool.query(`INSERT INTO tg_codes (code, user_id, expires_at) VALUES ($1, $2, now() + interval '15 minutes')`, [code, user.id]);
    return json({ url: `https://t.me/${tg.bot}?start=${code}` });
  }

  if (path === '/api/tg/unlink' && req.method === 'POST') {
    await pool.query(`DELETE FROM tg_links WHERE user_id = $1`, [user.id]);
    return json({ ok: true });
  }

  if (path === '/api/tg/remove' && req.method === 'POST') {
    if (!tg || !canSetup) return json({ error: 'Нет доступа' }, 403);
    await call(tg.token, 'deleteWebhook', {}).catch(() => {});
    await pool.query(`DELETE FROM settings WHERE key = 'tg'; DELETE FROM tg_links; DELETE FROM tg_codes; DELETE FROM tg_pending;`);
    return json({ ok: true });
  }
  return json({ error: 'Не найдено' }, 404);
}
