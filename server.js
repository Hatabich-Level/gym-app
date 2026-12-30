// ── Спортзал: сервер (Express + PostgreSQL) ──────────────────────────────────
const express = require('express');
const crypto  = require('crypto');
const fs      = require('fs');
const path    = require('path');
const { Pool } = require('pg');
const ExcelJS = require('exceljs');

const app  = express();
const PORT = process.env.PORT || 3000;

// Express 4 не ловить помилки з async-обробників: відхилений проміс стає
// unhandledRejection і валить увесь процес. Тому обгортаємо кожен обробник —
// помилка йде в next(err) і далі в загальний обробник помилок унизу файлу.
for (const method of ['get', 'post', 'put', 'delete']) {
  const orig = app[method].bind(app);
  app[method] = (routePath, ...handlers) => orig(routePath, ...handlers.map(h => {
    if (typeof h !== 'function' || h.length === 4) return h;
    return (req, res, next) => {
      try {
        const r = h(req, res, next);
        if (r && typeof r.catch === 'function') r.catch(next);
      } catch (e) { next(e); }
    };
  }));
}

// Резервні паролі для самого першого старту (коли таблиця users ще порожня).
// Після першого входу рекомендується створити власні акаунти і змінити ці паролі.
const ADMIN_PASSWORD   = process.env.ADMIN_PASSWORD   || 'admin123';
const TRAINER_PASSWORD = process.env.TRAINER_PASSWORD || 'trener123';
// Без SECRET будь-хто міг би підробити токен власника, знаючи запасне значення
// з коду. Тому, якщо змінну не задано, генеруємо випадковий ключ на час роботи
// процесу: вхід працює, але після кожного перезапуску сервера треба входити знову.
let SECRET = process.env.SECRET;
if (!SECRET) {
  SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('⚠️ Змінну SECRET не задано — використовується тимчасовий ключ. Після перезапуску сервера всім доведеться увійти знову. Додайте SECRET у змінні середовища.');
}

if (!process.env.DATABASE_URL) {
  console.error('❌ Немає DATABASE_URL. Додайте PostgreSQL базу даних.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false }
});

app.use('/api/backups/restore-file', express.json({ limit: '40mb' }));
app.use(express.json({ limit: '5mb' }));

// Версія білда — унікальна щоразу, коли сервер стартує (тобто після кожного
// деплою). Клієнт періодично звіряється з нею і сам перезавантажується,
// коли з'являється новіша версія.
const BUILD_VERSION = String(Date.now());
app.get('/api/version', (req, res) => res.json({ version: BUILD_VERSION }));

// Має бути ДО SPA-fallback нижче, інакше замість "ok" віддавався б index.html
app.get('/healthz', (req, res) => res.send('ok'));

// Статичні файли: хешовані бандли (assets/*) кешуються назавжди (їхня назва
// міняється при кожній зміні вмісту), а index.html — ніколи не кешується,
// щоб пристрій завжди бачив свіжу версію одразу після оновлення сторінки.
app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('index.html') || filePath.endsWith('sw.js') || filePath.endsWith('manifest.json')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    } else if (/\.[0-9a-f]{6,}\.(js|css)$/i.test(filePath) || filePath.includes(path.join('public', 'assets'))) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  }
}));

// SPA fallback — всі не-API маршрути → index.html (теж без кешу)
app.get(/^(?!\/api).*$/, (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── Password hashing (scrypt, вбудований у Node — без зовнішніх залежностей) ──
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return salt + ':' + hash;
}
function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const check = crypto.scryptSync(password, salt, 64).toString('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(check, 'hex'));
  } catch { return false; }
}

// ── Tokens ────────────────────────────────────────────────────────────────────
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig  = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return body + '.' + sig;
}
function verify(token) {
  if (!token) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expect = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (payload.exp < Date.now()) return null;
    return payload;
  } catch { return null; }
}
// Токен живе 30 днів, тому на кожен запит звіряємось з базою: видалений акаунт
// або змінений пароль одразу роблять старий токен недійсним, а роль та імʼя
// беруться актуальні з бази, а не ті, що були на момент входу.
async function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const t = verify(token);
  if (!t || !t.uid) return res.status(401).json({ error: 'unauthorized' });
  const { rows } = await pool.query('SELECT data FROM users WHERE id = $1', [String(t.uid)]);
  const u = rows[0] && rows[0].data;
  if (!u) return res.status(401).json({ error: 'unauthorized' });
  if (u.pwdAt && (t.iat || 0) < u.pwdAt) return res.status(401).json({ error: 'unauthorized' });
  req.user = { uid: u.id, role: u.role, name: u.name || '', readOnly: !!u.readOnly && u.role !== 'owner' };
  // Режим «лише перегляд»: будь-яка зміна даних заборонена на рівні сервера
  if (req.user.readOnly && req.method !== 'GET' && req.originalUrl !== '/api/me/color') {
    return res.status(403).json({ error: 'Ваш акаунт у режимі «лише перегляд» — змінювати дані не можна' });
  }
  next();
}
// Тільки головний адмін (owner)
function ownerOnly(req, res, next) {
  if (req.user.role !== 'owner') return res.status(403).json({ error: 'forbidden' });
  next();
}
// Головний адмін АБО адмін (2) — будь-який тип адміністратора
function anyAdmin(req, res, next) {
  if (req.user.role !== 'owner' && req.user.role !== 'admin') return res.status(403).json({ error: 'forbidden' });
  next();
}

// ── Авторизація NFC-пристроїв (ESP32) ───────────────────────────────────────
// Пристрої — не люди, тож замість логіну/пароля й JWT у них простий
// секретний ключ, зашитий у прошивку і збіжний зі змінною середовища
// DEVICE_KEY на сервері (Render → Environment).
// Запасного значення немає: якщо DEVICE_KEY не задано — маршрути пристроїв
// вимкнені (інакше будь-хто з ключем із коду міг би відмічати відвідування).
const DEVICE_KEY = process.env.DEVICE_KEY || '';
if (!DEVICE_KEY) console.warn('⚠️ Змінну DEVICE_KEY не задано — NFC-пристрої не зможуть підключитись. Додайте DEVICE_KEY у змінні середовища.');
function deviceAuth(req, res, next) {
  const key = String(req.headers['x-device-key'] || '');
  const a = crypto.createHash('sha256').update(key).digest();
  const b = crypto.createHash('sha256').update(DEVICE_KEY).digest();
  if (!DEVICE_KEY || !key || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'invalid device key' });
  next();
}

// ── DB init + seed ────────────────────────────────────────────────────────────
async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS members      (id TEXT PRIMARY KEY, data JSONB NOT NULL);
    CREATE TABLE IF NOT EXISTS abons        (id TEXT PRIMARY KEY, data JSONB NOT NULL);
    CREATE TABLE IF NOT EXISTS payments     (id TEXT PRIMARY KEY, data JSONB NOT NULL);
    CREATE TABLE IF NOT EXISTS manual_debts (id TEXT PRIMARY KEY, data JSONB NOT NULL);
    CREATE TABLE IF NOT EXISTS users         (id TEXT PRIMARY KEY, data JSONB NOT NULL);
    CREATE TABLE IF NOT EXISTS audit_log     (id TEXT PRIMARY KEY, data JSONB NOT NULL);
    CREATE TABLE IF NOT EXISTS shifts        (id TEXT PRIMARY KEY, data JSONB NOT NULL);
    CREATE TABLE IF NOT EXISTS backups       (id TEXT PRIMARY KEY, data JSONB NOT NULL);
  `);

  // Перший старт: якщо в таблиці users ще нікого немає — засіваємо
  // головного адміна (owner) і одного тренера зі старих змінних середовища,
  // щоб вхід працював так само, як і раніше.
  const { rows } = await pool.query('SELECT id FROM users LIMIT 1');
  if (!rows.length) {
    const ownerId   = 'u_owner';
    const trainerId = 'u_trainer1';
    await upsert('users', [
      { id: ownerId,   login: 'admin',   passwordHash: hashPassword(ADMIN_PASSWORD),   role: 'owner',   name: 'Власник',  createdAt: new Date().toISOString() },
      { id: trainerId, login: 'trainer', passwordHash: hashPassword(TRAINER_PASSWORD), role: 'trainer', name: 'Тренер',   createdAt: new Date().toISOString() },
    ]);
    console.log('🌱 Створено стартові акаунти: login "admin" (owner), login "trainer" (trainer). Паролі — як у ADMIN_PASSWORD / TRAINER_PASSWORD. Радимо створити власні акаунти і змінити паролі в Налаштуваннях.');
  }
}

// ── Auth API ──────────────────────────────────────────────────────────────────
app.post('/api/login', async (req, res) => {
  const { login, password } = req.body || {};
  if (!login || !password) return res.status(400).json({ error: 'Введіть логін і пароль' });

  const { rows } = await pool.query(
    "SELECT data FROM users WHERE data->>'login' = $1",
    [String(login).trim().toLowerCase()]
  );
  const user = rows[0] && rows[0].data;
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Невірний логін або пароль' });
  }

  const token = sign({
    uid: user.id, role: user.role, name: user.name || '',
    iat: Date.now(),
    exp: Date.now() + 1000 * 60 * 60 * 24 * 30
  });
  res.json({ token, role: user.role, name: user.name || '', login: user.login, uid: user.id });
});

// Поточний користувач (для перевірки токена після відкриття застосунку)
app.get('/api/me', auth, (req, res) => {
  res.json({ role: req.user.role, name: req.user.name || '', uid: req.user.uid });
});

// ── Audit log ─────────────────────────────────────────────────────────────────
async function logAction(req, action, details) {
  const entry = {
    id: 'log_' + Date.now().toString(36) + Math.random().toString(36).slice(2),
    action, details: details || {},
    by: req.user.name ? req.user.name : req.user.role,
    role: req.user.role,
    at: new Date().toISOString()
  };
  try { await upsert('audit_log', [entry]); } catch (e) { console.error('audit log error:', e); }
}

// Старі записи сплітів зберігали частку залу лише в amount, без hallEarning,
// через що каса залу для них рахувалась як 0. Доповнюємо при читанні.
function normPayment(p) {
  if (p && p.kind === 'session' && p.sessionType === 'split' && p.hallEarning == null) {
    return { ...p, hallEarning: p.amount || 0 };
  }
  return p;
}

// ── PS Клуб: каса залу для спільної каси ─────────────────────────────────────
// GET /api/club/hall?from=YYYY-MM-DD&to=YYYY-MM-DD, заголовок X-Club-Key = CLUB_KEY.
// Віддає лише підтверджені гроші, що реально йдуть у касу залу (та сама логіка, що в експорті «Касса»).
const CLUB_KEY = process.env.CLUB_KEY || '';
function clubAuth(req, res, next) {
  const key = String(req.headers['x-club-key'] || '');
  const a = crypto.createHash('sha256').update(key).digest();
  const b = crypto.createHash('sha256').update(CLUB_KEY).digest();
  if (!CLUB_KEY || !key || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ success: false, message: 'невірний ключ' });
  next();
}
const KIND_UA = { abon: 'Абонемент', session: 'Заняття', trainer_abon: 'Абон. тренера', manual_debt: 'Борг' };
app.get('/api/club/hall', clubAuth, async (req, res) => {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  const from = String(req.query.from || TODAY_STR()), to = String(req.query.to || from);
  if (!re.test(from) || !re.test(to)) return res.status(400).json({ success: false, message: 'дата у форматі YYYY-MM-DD' });
  try {
    const { rows } = await pool.query('SELECT data FROM payments');
    const amountOf = p => p.kind === 'session' ? (Number(p.hallEarning) || 0) : (Number(p.amount) || 0);
    const methodOf = p => p.kind === 'session' ? p.hallMethod : p.method;
    const list = rows.map(r => normPayment(r.data)).filter(p => p && p.date && p.date >= from && p.date <= to && amountOf(p) > 0);
    const items = [], unconf = { count: 0, amount: 0 };
    for (const p of list) {
      const m = methodOf(p);
      if (m == null) { unconf.count++; unconf.amount += amountOf(p); continue; }
      items.push({ date: p.date, time: p.time || '', who: p.memberName || '', what: KIND_UA[p.kind] || p.kind || '', method: m === 'card' ? 'card' : 'cash', amount: amountOf(p) });
    }
    items.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
    const sum = m => items.filter(i => i.method === m).reduce((s, i) => s + i.amount, 0);
    res.json({ success: true, from, to, cash: sum('cash'), card: sum('card'), items, unconfirmed: unconf });
  } catch (e) {
    console.error('club hall error:', e);
    res.status(500).json({ success: false, message: 'помилка сервера' });
  }
});

// ── State ─────────────────────────────────────────────────────────────────────
// ── NFC-пристрої (ESP32) ─────────────────────────────────────────────────────
// Сервер на Render працює в UTC, а відвідування мають бути за київським часом
const TODAY_STR = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' });
const NOW_TIME = () => new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit' });

// Знаходить активний клубний абонемент клієнта (найновіший, не видалений,
// не тренерський) — аналогічно getActiveAbon з client/src/utils.js
function findActiveAbon(memberId, allAbons) {
  const list = allAbons
    .filter(a => a.memberId === memberId && a.active && !a.deleted && a.type !== 'trainer')
    .sort((a, b) => (b.startDate || '').localeCompare(a.startDate || ''));
  return list[0] || null;
}
function abonUsable(ab) {
  if (!ab) return { ok: false, reason: 'Абонемент не знайдено' };
  if (ab.frozen) return { ok: false, reason: 'Абонемент заморожено' };
  if (ab.type === 'month') {
    if (!ab.endDate || ab.endDate <= TODAY_STR()) return { ok: false, reason: 'Абонемент прострочено' };
  }
  if (ab.type === 'visit' && !ab.active) return { ok: false, reason: 'Абонемент вже використано' };
  return { ok: true };
}
function abonDaysLeft(ab) {
  if (ab.type !== 'month' || !ab.endDate) return null;
  const d = s => Date.UTC(+s.slice(0,4), +s.slice(5,7)-1, +s.slice(8,10));
  return Math.round((d(ab.endDate) - d(TODAY_STR())) / 86400000);
}
function abonEndShort(ab) { return ab.type === 'month' && ab.endDate ? ab.endDate.slice(8,10) + '.' + ab.endDate.slice(5,7) : ''; }
function abonStatusLabel(ab) {
  if (ab.type === 'month') return `до ${ab.endDate}`;
  if (ab.type === 'visit') return 'разовий';
  return '';
}

// Список клієнтів (тільки id+ім'я, легкий payload) — для "Записувача",
// щоб гортати список енкодером на екрані
app.get('/api/device/members', deviceAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT data FROM members');
  const list = rows
    .map(r => ({ id: r.data.id, name: r.data.name }))
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'uk'));
  res.json({ members: list });
});

// Прив'язати код картки до клієнта — для "Записувача"
app.post('/api/device/register-card', deviceAuth, async (req, res) => {
  const { cardId, memberId } = req.body || {};
  if (!cardId || !memberId) return res.status(400).json({ error: 'cardId і memberId обовʼязкові' });

  const { rows: dupRows } = await pool.query("SELECT data FROM members WHERE UPPER(data->>'cardId') = UPPER($1)", [cardId]);
  const dup = dupRows.find(r => r.data.id !== memberId);
  if (dup) return res.status(400).json({ error: 'Ця картка вже прив\'язана до іншого клієнта', memberName: dup.data.name });

  const { rows } = await pool.query('SELECT data FROM members WHERE id = $1', [memberId]);
  if (!rows.length) return res.status(404).json({ error: 'Клієнта не знайдено' });
  const member = rows[0].data;
  member.cardId = cardId;
  await upsert('members', [member]);
  res.json({ ok: true, memberName: member.name });
});

// Чекін по скану картки — для "Зчитувача"
app.post('/api/device/checkin', deviceAuth, async (req, res) => {
  const { cardId } = req.body || {};
  if (!cardId) return res.status(400).json({ error: 'cardId обовʼязковий' });

  const { rows: memRows } = await pool.query("SELECT data FROM members WHERE UPPER(data->>'cardId') = UPPER($1)", [cardId]);
  if (!memRows.length) return res.status(404).json({ error: 'not_found', message: 'Картку не зареєстровано' });
  const member = memRows[0].data;

  // Рядки блокуємо до кінця відмітки, щоб одночасна зміна абонемента
  // з телефона не загубилась
  const out = await withTx(async client => {
  const { rows: abonRows } = await client.query("SELECT data FROM abons WHERE data->>'memberId' = $1 ORDER BY id FOR UPDATE", [String(member.id)]);
  const allAbons = abonRows.map(r => r.data);
  const abon = findActiveAbon(member.id, allAbons);
  const usable = abonUsable(abon);

  const today = TODAY_STR();
  if (!usable.ok) {
    // Разове відвідування закривається одразу після відмітки. Якщо його оплачено
    // й відмічено сьогодні, повторний скан — це «вже відмічено», а не відмова.
    const single = allAbons.find(a => a.memberId === member.id && a.type === 'visit' && !a.deleted &&
      (a.visits || []).some(v => v.date === today));
    if (single) {
      return ({ ok: true, alreadyToday: true, memberName: member.name, status: abonStatusLabel(single), endShort: '', daysLeft: null });
    }
    return ({ ok: false, memberName: member.name, reason: usable.reason });
  }

  const already = (abon.visits || []).some(v => v.date === today);
  if (already) {
    return ({ ok: true, alreadyToday: true, memberName: member.name, status: abonStatusLabel(abon), endShort: abonEndShort(abon), daysLeft: abonDaysLeft(abon) });
  }

  const updated = {
    ...abon,
    visits: [...(abon.visits || []), { date: today, time: NOW_TIME(), by: 'device:reader' }]
  };
  if (updated.type === 'visit') updated.active = false; // разовий одразу закривається
  await upsertWith(client, 'abons', [updated]);

  return ({ ok: true, memberName: member.name, status: abonStatusLabel(abon), endShort: abonEndShort(abon), daysLeft: abonDaysLeft(abon) });
  });
  res.json(out);
});

app.get('/api/state', auth, async (req, res) => {
  const [m, a, p, md, sh] = await Promise.all([
    pool.query('SELECT data FROM members'),
    pool.query('SELECT data FROM abons'),
    pool.query('SELECT data FROM payments'),
    pool.query('SELECT data FROM manual_debts'),
    pool.query('SELECT data FROM shifts'),
  ]);

  const out = {
    role: req.user.role,
    name: req.user.name || '',
    members:      m.rows.map(r => r.data),
    abons:        a.rows.map(r => r.data),
    payments:     p.rows.map(r => normPayment(r.data)),
    manualDebts:  md.rows.map(r => r.data),
    shifts:       sh.rows.map(r => r.data),
  };

  // Тренеру не віддаємо фінанси залу: лише платежі за клубні абонементи
  // (потрібні для показу боргу клієнта) і власні заняття/продані абонементи.
  if (req.user.role === 'trainer') {
    const myName = req.user.name || 'Тренер';
    out.payments = out.payments.filter(x =>
      x.kind === 'abon' || ((x.kind === 'session' || x.kind === 'trainer_abon') && x.trainer === myName));
    out.manualDebts = [];
  }

  // Власні умови оплати (відсоток/суми за зал) — потрібні кожному, хто
  // записує заняття, щоб розрахунок був за його індивідуальними умовами
  // Список акаунтів (id, імʼя, роль) — для закріплення клієнтів за тренером
  try {
    const { rows: tr } = await pool.query('SELECT data FROM users');
    const isAdminRole = req.user.role !== 'trainer';
    out.trainers = tr.map(r => {
      const t = { id: r.data.id, name: r.data.name || r.data.login, role: r.data.role, color: r.data.color || null };
      // Адміну потрібні умови кожного тренера, щоб записати заняття за нього
      if (isAdminRole && r.data.role === 'trainer') {
        t.trainerPct = r.data.trainerPct;
        t.hallFee = r.data.hallFee;
        t.splitHallFee = r.data.splitHallFee;
        t.sessionPrice = r.data.sessionPrice;
        t.splitPrice = r.data.splitPrice;
      }
      return t;
    });
  } catch (e) { out.trainers = []; }

  if (req.user.uid) {
    const { rows: meRows } = await pool.query('SELECT data FROM users WHERE id = $1', [req.user.uid]);
    if (meRows.length) {
      const me = meRows[0].data;
      out.readOnly = !!me.readOnly && me.role !== 'owner';
      out.myTerms = {
        trainerPct: me.trainerPct,
        hallFee: me.hallFee,
        splitHallFee: me.splitHallFee,
        sessionPrice: me.sessionPrice,
        splitPrice: me.splitPrice,
      };
    }
  }

  // Лише власник бачить список акаунтів (без хешів паролів) і журнал дій
  if (req.user.role === 'owner') {
    const [u, log] = await Promise.all([
      pool.query('SELECT data FROM users'),
      pool.query('SELECT data FROM audit_log ORDER BY data->>\'at\' DESC LIMIT 300'),
    ]);
    out.users = u.rows.map(r => { const { passwordHash, ...rest } = r.data; return rest; });
    out.auditLog = log.rows.map(r => r.data);
  }

  res.json(out);
});

// ── Upsert helpers ────────────────────────────────────────────────────────────
async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
}
async function upsertWith(client, table, items) {
  for (const item of items) {
    await client.query(
      `INSERT INTO ${table} (id, data) VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET data = $2`,
      [String(item.id), item]
    );
  }
}
const upsert = (table, items) => withTx(client => upsertWith(client, table, items));

const visitKey = v => [v.date, v.time, v.by].join('|');
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Зводить надісланий абонемент із тим, що зараз у базі. base — копія, яку
// застосунок бачив до зміни: поля, яких він не міняв, беремо з бази, щоб
// застарілий екран одного телефона не скасовував зміни іншого.
function mergeAbon(prev, it, base) {
  if (!prev) return it;
  let out = { ...it };
  if (base) {
    out = { ...prev };
    for (const k of new Set([...Object.keys(base), ...Object.keys(it)])) {
      if (k === 'visits' || sameJson(it[k], base[k])) continue;
      if (it[k] === undefined) delete out[k]; else out[k] = it[k];
    }
    // Заняття списали з двох пристроїв: віднімаємо обидва. Якщо ж ці візити
    // вже є в базі — це повтор того самого запиту, вдруге не списуємо.
    const n = v => Number(v) || 0;
    if (it.sessionsLeft !== base.sessionsLeft && prev.sessionsLeft !== base.sessionsLeft) {
      const seen = new Set((base.visits || []).map(visitKey));
      const saved = new Set((prev.visits || []).map(visitKey));
      const added = (it.visits || []).filter(v => !seen.has(visitKey(v)));
      const repeat = added.length > 0 && added.every(v => saved.has(visitKey(v)));
      out.sessionsLeft = repeat ? prev.sessionsLeft : Math.max(0, n(prev.sessionsLeft) + n(it.sessionsLeft) - n(base.sessionsLeft));
    }
  }
  // Відвідування лише додаються — ті, що вже є в базі, не губимо
  const mine = it.visits || [];
  const have = new Set(mine.map(visitKey));
  const missing = (prev.visits || []).filter(v => !have.has(visitKey(v)));
  if (missing.length) {
    out.visits = [...missing, ...mine].sort((a, b) =>
      ((a.date || '') + (a.time || '')).localeCompare((b.date || '') + (b.time || '')));
  } else if (it.visits) out.visits = mine;
  return out;
}

// Клієнти: створення дозволено owner+admin; редагування існуючого (зміна
// імені/телефону) — лише owner. Тренер не може ні створювати, ні редагувати.
// Закріпити клієнтів за тренером (trainerId = id акаунта) або зняти закріплення (trainerId = null)
app.post('/api/members/assign-trainer', auth, anyAdmin, async (req, res) => {
  const { memberIds, trainerId } = req.body || {};
  if (!Array.isArray(memberIds) || !memberIds.length) return res.status(400).json({ error: 'memberIds обовʼязкові' });
  if (trainerId) {
    const { rows: tr } = await pool.query('SELECT id FROM users WHERE id = $1', [String(trainerId)]);
    if (!tr.length) return res.status(404).json({ error: 'Тренера не знайдено' });
  }
  const { rows } = await pool.query('SELECT data FROM members WHERE id = ANY($1)', [memberIds.map(String)]);
  const updated = rows.map(r => {
    const m = r.data;
    if (trainerId) m.trainerId = String(trainerId); else delete m.trainerId;
    return m;
  });
  if (updated.length) await upsert('members', updated);
  await logAction(req, 'assign_trainer', { count: updated.length, trainerId: trainerId || null });
  res.json({ ok: true, members: updated });
});

// Відв'язати NFC-картку від клієнта (напр. картку втрачено/замінено)
app.post('/api/members/:id/unlink-card', auth, anyAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT data FROM members WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Клієнта не знайдено' });
  const member = rows[0].data;
  delete member.cardId;
  await upsert('members', [member]);
  res.json({ ok: true, member });
});

app.post('/api/members/bulk', auth, anyAdmin, async (req, res) => {
  const items = (req.body && req.body.items) || [];
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'items required' });

  if (req.user.role !== 'owner') {
    // admin (не owner): дозволяємо лише створення нових клієнтів,
    // не редагування вже існуючих імен/телефонів.
    const ids = items.map(it => String(it.id));
    const { rows } = await pool.query('SELECT id, data FROM members WHERE id = ANY($1)', [ids]);
    const existing = new Map(rows.map(r => [r.id, r.data]));
    for (const it of items) {
      const prev = existing.get(String(it.id));
      if (prev && (prev.name !== it.name || prev.phone !== it.phone)) {
        return res.status(403).json({ error: 'Редагувати дані клієнта може лише головний адмін' });
      }
    }
  } else {
    // owner: логуємо, якщо це справді зміна (а не створення нового клієнта)
    const ids = items.map(it => String(it.id));
    const { rows } = await pool.query('SELECT id, data FROM members WHERE id = ANY($1)', [ids]);
    const existing = new Map(rows.map(r => [r.id, r.data]));
    for (const it of items) {
      const prev = existing.get(String(it.id));
      if (prev && (prev.name !== it.name || prev.phone !== it.phone)) {
        await logAction(req, 'member_edit', { from: { name: prev.name, phone: prev.phone }, to: { name: it.name, phone: it.phone } });
      }
    }
  }

  // cardId і trainerId змінюються лише окремими маршрутами (NFC-записувач,
  // відв'язка картки, закріплення за тренером). Клієнт міг надіслати стару
  // копію без них — тому для існуючих клієнтів беремо ці поля з бази.
  const { rows: curRows } = await pool.query('SELECT id, data FROM members WHERE id = ANY($1)', [items.map(it => String(it.id))]);
  const cur = new Map(curRows.map(r => [r.id, r.data]));
  for (const it of items) {
    const prev = cur.get(String(it.id));
    if (!prev) continue;
    for (const k of ['cardId', 'trainerId']) {
      if (prev[k] !== undefined) it[k] = prev[k]; else delete it[k];
    }
  }
  // Знижку призначає лише власник
  if (req.user.role !== 'owner') {
    for (const it of items) {
      const prev = cur.get(String(it.id)) || {};
      for (const k of ['discount', 'discountNote']) {
        if (prev[k] !== undefined) it[k] = prev[k]; else delete it[k];
      }
    }
  }

  await upsert('members', items);
  res.json({ ok: true, items });
});

// Видалити декілька клієнтів — тільки адмін (має бути ДО /:id)
app.delete('/api/members/delete-many', auth, ownerOnly, async (req, res) => {
  const ids = (req.body && req.body.ids) || [];
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids required' });

  const { rows: toDelete } = await pool.query('SELECT data FROM members WHERE id = ANY($1)', [ids]);
  const names = toDelete.map(r => r.data.name).filter(Boolean);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const id of ids) {
      await client.query('DELETE FROM members WHERE id = $1', [id]);
      await client.query("DELETE FROM abons WHERE data->>'memberId' = $1", [id]);
    }
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }

  await logAction(req, 'members_delete_many', { names, count: ids.length });
  res.json({ ok: true });
});

// Видалити одного клієнта — тільки адмін
app.delete('/api/members/:id', auth, ownerOnly, async (req, res) => {
  const id = req.params.id;
  const { rows } = await pool.query('SELECT data FROM members WHERE id = $1', [id]);
  const name = rows[0] && rows[0].data.name;
  await pool.query('DELETE FROM members WHERE id = $1', [id]);
  await pool.query("DELETE FROM abons WHERE data->>'memberId' = $1", [id]);
  await logAction(req, 'member_delete', { name });
  res.json({ ok: true });
});

// Абонементи: продаж/заморозка/продовження/стирання — owner+admin.
// Тренер може лише відмічати відвідування (додавати запис у visits, і
// закривати разовий абонемент при цьому) — решта змін йому заборонена.
app.post('/api/abons/bulk', auth, async (req, res) => {
  const items = (req.body && req.body.items) || [];
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'items required' });
  const role = req.user.role;
  if (!['trainer', 'owner', 'admin'].includes(role)) return res.status(403).json({ error: 'forbidden' });
  const bases = new Map((Array.isArray(req.body.base) ? req.body.base : []).filter(b => b && b.id).map(b => [String(b.id), b]));

  const result = await withTx(async client => {
    const ids = items.map(it => String(it.id));
    const { rows } = await client.query('SELECT id, data FROM abons WHERE id = ANY($1) ORDER BY id FOR UPDATE', [ids]);
    const cur = new Map(rows.map(r => [r.id, r.data]));
    const saved = [], closed = [];
    for (const raw of items) {
      const prev = cur.get(String(raw.id));
      let it = raw, base = bases.get(String(raw.id));
      if (role === 'trainer') {
        if (!prev) {
          // Тренер може створювати тільки абонементи type==='trainer' (свої пакети занять)
          if (it.type !== 'trainer') return { error: 'Тренер не може створювати абонементи залу' };
          it = { ...it, trainer: req.user.name || 'Тренер' };
        } else {
          // Тренеру дозволено міняти лише ці поля, решта завжди береться з бази
          const allowed = prev.type === 'trainer'
            ? ['visits', 'sessionsLeft', 'active', 'totalSessions', 'bonusLog'] // + додані заняття "з поважної причини"
            : ['visits', 'active'];
          const only = src => {
            const o = { ...prev };
            for (const k of allowed) if (src[k] !== undefined) o[k] = src[k];
            return o;
          };
          it = only(raw);
          if (base) base = only(base);
        }
      }
      const next = mergeAbon(prev, it, base);
      if (role !== 'trainer' && prev && prev.active && next.active === false) closed.push(next);
      cur.set(String(raw.id), next);
      saved.push(next);
    }
    await upsertWith(client, 'abons', saved);
    return { saved, closed };
  });
  if (result.error) return res.status(403).json({ error: result.error });

  // owner/admin: логуємо стирання абонементу (active true -> false поза чекіном)
  for (const ab of result.closed) {
    const { rows } = await pool.query('SELECT data FROM members WHERE id = $1', [ab.memberId]);
    await logAction(req, 'abon_deactivate', { memberName: rows[0] && rows[0].data.name, abonType: ab.type });
  }
  res.json({ ok: true, items: result.saved });
});

// Зміни (хто на зміні по днях) — вручну проставляється в застосунку,
// використовується для кольору колонки "час" в експорті табеля.
// id запису = дата 'YYYY-MM-DD'. Тільки owner/admin можуть редагувати.
app.post('/api/shifts/bulk', auth, anyAdmin, async (req, res) => {
  const items = (req.body && req.body.items) || [];
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'items required' });
  const clean = items.map(it => ({ id: String(it.date), date: it.date, by: it.by || null }));
  await upsert('shifts', clean);
  res.json({ ok: true });
});
app.post('/api/payments', auth, async (req, res) => {
  const p = req.body;
  if (!p || !p.id) return res.status(400).json({ error: 'bad payment' });
  if (p.amount === undefined || p.amount === null) return res.status(400).json({ error: 'amount required' });
  // ВАЖЛИВО: null означає "тренер ще не підтвердив, як гроші йдуть в зал" —
  // це навмисний стан, і його не можна автоматично перетворювати на 'cash',
  // інакше адмін ніколи не побачить, що саме треба підтвердити.
  const normMethod = v => (v === 'card' ? 'card' : v === 'cash' ? 'cash' : null);
  p.method = normMethod(p.method);
  p.hallMethod = normMethod(p.hallMethod);

  const { rows: prevRows } = await pool.query('SELECT data FROM payments WHERE id = $1', [String(p.id)]);
  const prev = prevRows[0] && prevRows[0].data;

  // Тренер може лише створювати записи про свої заняття/абонементи. Змінювати
  // існуючі платежі і самому підтверджувати "тренер→зал" він не може.
  if (req.user.role === 'trainer') {
    if (prev) return res.status(403).json({ error: 'Змінювати платежі може лише адміністратор' });
    if (p.kind !== 'session' && p.kind !== 'trainer_abon') return res.status(403).json({ error: 'forbidden' });
    p.trainer = req.user.name || 'Тренер';
    const hall = Number(normPayment(p).hallEarning) || 0;
    if (p.kind === 'session' && hall > 0) p.hallMethod = null;
    if (p.kind === 'trainer_abon') p.method = null;
  }

  // Автор — той, хто створив запис. Підтвердження/редагування адміном його не
  // змінює (інакше в експорті автор і колір дня ставали адміновими).
  p.by = (prev && prev.by) ? prev.by : req.user.role + (req.user.name ? ':' + req.user.name : '');
  await upsert('payments', [p]);
  res.json({ ok: true, payment: p });
});

// Скинути абонементи — тільки адмін
app.post('/api/abons/reset', auth, ownerOnly, async (req, res) => {
  await pool.query('DELETE FROM abons');
  await logAction(req, 'reset_abons', {});
  res.json({ ok: true });
});

// Скинути касу — тільки адмін
app.post('/api/payments/reset', auth, ownerOnly, async (req, res) => {
  await pool.query('DELETE FROM payments');
  await logAction(req, 'reset_payments', {});
  res.json({ ok: true });
});

// Скинути все — тільки адмін
app.post('/api/reset/all', auth, ownerOnly, async (req, res) => {
  await pool.query('DELETE FROM abons');
  await pool.query('DELETE FROM payments');
  await pool.query('DELETE FROM members');
  await logAction(req, 'reset_all', {});
  res.json({ ok: true });
});

// Видалення платежу — тільки адмін
app.delete('/api/payments/:id', auth, anyAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT data FROM payments WHERE id = $1', [req.params.id]);
  const p = rows[0] && rows[0].data;
  await pool.query('DELETE FROM payments WHERE id = $1', [req.params.id]);
  if (p) await logAction(req, 'payment_delete', { memberName: p.memberName, amount: p.amount, date: p.date });
  res.json({ ok: true });
});

// ── Ручні борги ───────────────────────────────────────────────────────────────

// Створити або оновити боржника
app.post('/api/manual-debts', auth, anyAdmin, async (req, res) => {
  const d = req.body;
  if (!d || !d.id || !d.name) return res.status(400).json({ error: 'Потрібно id і name' });
  d.createdBy = req.user.role + (req.user.name ? ':' + req.user.name : '');
  await upsert('manual_debts', [d]);
  res.json({ ok: true });
});

// Записати часткову/повну оплату боргу (зменшує remaining)
app.post('/api/manual-debts/:id/pay', auth, anyAdmin, async (req, res) => {
  const amount = parseFloat(req.body.amount) || 0;
  const method = req.body.method === 'card' ? 'card' : 'cash';
  const note   = String(req.body.note || '').slice(0, 200);
  if (amount <= 0) return res.status(400).json({ error: 'Сума має бути більше 0' });
  const by = req.user.role + (req.user.name ? ':' + req.user.name : '');

  // Борг і каса — в одній транзакції: або записано обидва, або нічого
  const out = await withTx(async client => {
    const { rows } = await client.query('SELECT data FROM manual_debts WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!rows.length) return { status: 404, error: 'Не знайдено' };
    const d = rows[0].data;
    const left = Number(d.remaining) || 0;
    if (amount > left) return { status: 400, error: `Сума більша за залишок боргу (${left} грн)` };
    const date = TODAY_STR(), time = NOW_TIME();
    d.remaining = left - amount;
    d.payments = [...(d.payments || []), { date, time, amount, method, note, by }];
    await upsertWith(client, 'manual_debts', [d]);
    await upsertWith(client, 'payments', [{
      id: 'md_' + Date.now().toString(36) + Math.random().toString(36).slice(2),
      kind: 'manual_debt', manualDebtId: d.id, memberName: d.name,
      date, time, amount, method,
      note: (note ? note + ' · ' : '') + 'борг: ' + d.name, by
    }]);
    return { remaining: d.remaining };
  });
  if (out.error) return res.status(out.status).json({ error: out.error });
  res.json({ ok: true, remaining: out.remaining });
});

// Видалити боржника — тільки адмін
app.delete('/api/manual-debts/:id', auth, anyAdmin, async (req, res) => {
  await pool.query('DELETE FROM manual_debts WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

// ── Керування акаунтами (тільки головний адмін / owner) ────────────────────────

// Список акаунтів — вже передається через /api/state для owner, але лишаємо
// окремий маршрут для зручності/повторного запиту.
app.get('/api/users', auth, ownerOnly, async (req, res) => {
  const { rows } = await pool.query('SELECT data FROM users');
  res.json(rows.map(r => { const { passwordHash, ...rest } = r.data; return rest; }));
});

// Створити новий акаунт (admin або trainer; owner можна створити лише вручну в базі)
app.post('/api/users', auth, ownerOnly, async (req, res) => {
  const { login, password, name, role, color } = req.body || {};
  if (!login || !password || !role) return res.status(400).json({ error: 'Потрібно логін, пароль і роль' });
  if (!['admin', 'trainer'].includes(role)) return res.status(400).json({ error: 'Роль має бути admin або trainer' });
  if (password.length < 4) return res.status(400).json({ error: 'Пароль має бути не менше 4 символів' });

  const loginNorm = String(login).trim().toLowerCase();
  const { rows } = await pool.query("SELECT id FROM users WHERE data->>'login' = $1", [loginNorm]);
  if (rows.length) return res.status(400).json({ error: 'Такий логін вже існує' });

  const user = {
    id: 'u_' + Date.now().toString(36) + Math.random().toString(36).slice(2),
    login: loginNorm,
    passwordHash: hashPassword(password),
    role, name: (name || '').slice(0, 40),
    color: (color && /^#[0-9A-Fa-f]{6}$/.test(color)) ? color : '#FFC000',
    createdAt: new Date().toISOString()
  };
  await upsert('users', [user]);
  await logAction(req, 'user_create', { login: loginNorm, role });

  const { passwordHash, ...safe } = user;
  res.json(safe);
});

// Змінити колір акаунта (для позначення "хто на зміні" в експорті табеля)
app.post('/api/users/:id/color', auth, ownerOnly, async (req, res) => {
  const { color } = req.body || {};
  if (!color || !/^#[0-9A-Fa-f]{6}$/.test(color)) return res.status(400).json({ error: 'Некоректний колір (формат #RRGGBB)' });
  const { rows } = await pool.query('SELECT data FROM users WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Акаунт не знайдено' });
  const user = rows[0].data;
  user.color = color;
  await upsert('users', [user]);
  res.json({ ok: true, color });
});

// Кожен змінює колір ЛИШЕ свого акаунта (навіть у режимі «лише перегляд»)
app.post('/api/me/color', auth, async (req, res) => {
  const { color } = req.body || {};
  if (!color || !/^#[0-9A-Fa-f]{6}$/.test(color)) return res.status(400).json({ error: 'Некоректний колір (формат #RRGGBB)' });
  const { rows } = await pool.query('SELECT data FROM users WHERE id = $1', [req.user.uid]);
  if (!rows.length) return res.status(404).json({ error: 'Акаунт не знайдено' });
  const user = rows[0].data;
  user.color = color;
  await upsert('users', [user]);
  res.json({ ok: true, color });
});

// Тренер вказує ціну свого разового заняття (підставляється у форму «Нове заняття»)
app.post('/api/me/price', auth, async (req, res) => {
  const body = req.body || {};
  const parse = raw => (raw === null || raw === '' || raw === undefined) ? null : Number(raw);
  const bad = v => v !== null && (!Number.isFinite(v) || v < 0 || v > 100000);
  const { rows } = await pool.query('SELECT data FROM users WHERE id = $1', [req.user.uid]);
  if (!rows.length) return res.status(404).json({ error: 'Акаунт не знайдено' });
  const user = rows[0].data;
  // ціна одиночного заняття (price) і ціна спліту з кожного (splitPrice) — кожну можна передати окремо
  for (const [key, field] of [['price', 'sessionPrice'], ['splitPrice', 'splitPrice']]) {
    if (!(key in body)) continue;
    const v = parse(body[key]);
    if (bad(v)) return res.status(400).json({ error: 'Некоректна ціна' });
    if (v === null) delete user[field]; else user[field] = Math.round(v);
  }
  await upsert('users', [user]);
  res.json({ ok: true, sessionPrice: user.sessionPrice ?? null, splitPrice: user.splitPrice ?? null });
});

// Режим «лише перегляд» для акаунта (owner не можна обмежити)
app.post('/api/users/:id/readonly', auth, ownerOnly, async (req, res) => {
  const { rows } = await pool.query('SELECT data FROM users WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Акаунт не знайдено' });
  const user = rows[0].data;
  if (user.role === 'owner') return res.status(400).json({ error: 'Головного адміна обмежити не можна' });
  user.readOnly = !!(req.body && req.body.readOnly);
  await upsert('users', [user]);
  await logAction(req, 'user_readonly', { login: user.login, readOnly: user.readOnly });
  res.json({ ok: true, readOnly: user.readOnly });
});

// Індивідуальні умови оплати тренера (відсоток і суми за зал)
app.post('/api/users/:id/terms', auth, ownerOnly, async (req, res) => {
  const { trainerPct, hallFee, splitHallFee } = req.body || {};
  const { rows } = await pool.query('SELECT data FROM users WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Акаунт не знайдено' });
  const user = rows[0].data;

  if (trainerPct === null) delete user.trainerPct;
  else if (trainerPct !== undefined) {
    const v = Number(trainerPct);
    if (!(v > 0 && v < 1)) return res.status(400).json({ error: 'Відсоток має бути від 1 до 99' });
    user.trainerPct = v;
  }

  if (hallFee === null) delete user.hallFee;
  else if (hallFee !== undefined) {
    const v = Number(hallFee);
    if (!(v >= 0)) return res.status(400).json({ error: 'Сума за зал не може бути відʼємною' });
    user.hallFee = v;
  }

  if (splitHallFee === null) delete user.splitHallFee;
  else if (splitHallFee !== undefined) {
    const v = Number(splitHallFee);
    if (!(v >= 0)) return res.status(400).json({ error: 'Сума за зал (спліт) не може бути відʼємною' });
    user.splitHallFee = v;
  }

  await upsert('users', [user]);
  const { passwordHash, ...safe } = user;
  res.json({ ok: true, user: safe });
});

// Змінити пароль акаунта (свій або будь-чий — лише owner)
app.post('/api/users/:id/password', auth, ownerOnly, async (req, res) => {
  const { password } = req.body || {};
  if (!password || password.length < 4) return res.status(400).json({ error: 'Пароль має бути не менше 4 символів' });
  const { rows } = await pool.query('SELECT data FROM users WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Акаунт не знайдено' });
  const user = rows[0].data;
  user.passwordHash = hashPassword(password);
  user.pwdAt = Date.now(); // усі токени, видані раніше, стають недійсними
  await upsert('users', [user]);
  await logAction(req, 'user_password_change', { login: user.login });
  res.json({ ok: true });
});

// Видалити акаунт — не можна видалити власний і не можна видалити останнього owner'а
app.delete('/api/users/:id', auth, ownerOnly, async (req, res) => {
  if (req.params.id === req.user.uid) return res.status(400).json({ error: 'Не можна видалити власний акаунт' });
  const { rows } = await pool.query('SELECT data FROM users WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Акаунт не знайдено' });
  await pool.query('DELETE FROM users WHERE id = $1', [req.params.id]);
  await logAction(req, 'user_delete', { login: rows[0].data.login });
  res.json({ ok: true });
});

// ── Експорт в Excel (формат оригінального журналу) ─────────────────────────────

const MONTH_NAMES = ['Січ','Лют','Бер','Кві','Тра','Черв','Лип','Серп','Вер','Жов','Лис','Груд'];
// Кольори "хто на зміні" беремо з акаунта автора запису (Налаштування →
// Акаунти → колір), а не з фіксованої константи.

app.get('/api/export/:year/:month', auth, anyAdmin, async (req, res) => {
  try {
    const year  = parseInt(req.params.year, 10);
    const month = parseInt(req.params.month, 10); // 1-12
    if (!year || !month || month < 1 || month > 12) {
      return res.status(400).json({ error: 'Невірний рік або місяць' });
    }

    const [m, a, p, u, sh] = await Promise.all([
      pool.query('SELECT data FROM members'),
      pool.query('SELECT data FROM abons'),
      pool.query('SELECT data FROM payments'),
      pool.query('SELECT data FROM users'),
      pool.query('SELECT data FROM shifts'),
    ]);
    const members  = m.rows.map(r => r.data);
    const usersAll = u.rows.map(r => r.data);
    const shiftsAll = sh.rows.map(r => r.data);
    // "by" зберігається як "role:name" (напр. "admin:Олександр") — будуємо
    // мапу для швидкого пошуку кольору акаунта за цим самим ключем.
    const colorByAuthor = new Map();
    usersAll.forEach(usr => {
      const key = usr.role + (usr.name ? ':' + usr.name : '');
      colorByAuthor.set(key, usr.color || '#FFC000');
    });
    // Вручну задані зміни (пріоритетні над автовизначенням)
    const manualShiftByDate = new Map();
    shiftsAll.forEach(s => { if (s.by) manualShiftByDate.set(s.date, s.by); });
    const abons    = a.rows.map(r => r.data);
    const payments = p.rows.map(r => normPayment(r.data));

    const daysInMonth = new Date(year, month, 0).getDate();
    const monthKey = year + '-' + String(month).padStart(2, '0');

    // мапа: memberId -> { day -> { time, amount } }
    const byMember = new Map();
    const getEntry = (memberId) => {
      if (!byMember.has(memberId)) byMember.set(memberId, {});
      return byMember.get(memberId);
    };
    const nameToId = new Map(members.map(mm => [String(mm.name || '').trim().toLowerCase(), mm.id]));

    // day -> Map(authorKey -> count) — хто скільки записів зробив того дня
    const dayAuthors = new Map();
    function trackAuthor(date, by) {
      if (!date || date.slice(0, 7) !== monthKey || !by) return;
      const day = parseInt(date.slice(8, 10), 10);
      if (!dayAuthors.has(day)) dayAuthors.set(day, new Map());
      const m = dayAuthors.get(day);
      m.set(by, (m.get(by) || 0) + 1);
    }

    function addTime(memberId, date, time) {
      if (!memberId || !date || date.slice(0, 7) !== monthKey || !time) return;
      const day = parseInt(date.slice(8, 10), 10);
      const entry = getEntry(memberId);
      entry[day] = entry[day] || {};
      if (!entry[day].time) entry[day].time = time.replace(':', ' ');
    }
    function addAmount(memberId, date, amount) {
      if (!memberId || !date || date.slice(0, 7) !== monthKey || !amount) return;
      const day = parseInt(date.slice(8, 10), 10);
      const entry = getEntry(memberId);
      entry[day] = entry[day] || {};
      entry[day].amount = (entry[day].amount || 0) + amount;
    }

    // Позначки в колонці "опл/+": зелений — старт абонемента, червоний —
    // кінець абонемента, синій — початок/кінець заморозки.
    const MARK_GREEN = 'FF00FF00', MARK_RED = 'FFFF0000', MARK_BLUE = 'FF0000FF';
    function markPayCell(memberId, date, color) {
      if (!memberId || !date || date.slice(0, 7) !== monthKey) return;
      const day = parseInt(date.slice(8, 10), 10);
      const entry = getEntry(memberId);
      entry[day] = entry[day] || {};
      entry[day].mark = color;
    }

    // 1) Відвідування (час приходу) — з усіх абонементів (клубні + тренерські,
    // включно з тими, що списались під час спліту), а також позначки
    // старту/кінця абонемента і заморозки (тільки для клубних, не тренерських)
    abons.forEach(ab => {
      if (!ab.memberId) return;
      (ab.visits || []).forEach(v => {
        addTime(ab.memberId, v.date, v.time);
        if (v.by) trackAuthor(v.date, v.by);
      });
      if (ab.type !== 'trainer' && !ab.deleted) {
        if (ab.type === 'month' && ab.startDate) markPayCell(ab.memberId, ab.startDate, MARK_GREEN);
        if (ab.type === 'month' && ab.endDate) markPayCell(ab.memberId, ab.endDate, MARK_RED);
        (ab.freezeLog || []).forEach(f => {
          if (f.from) markPayCell(ab.memberId, f.from, MARK_BLUE);
          if (f.to) markPayCell(ab.memberId, f.to, MARK_BLUE);
        });
        if (ab.frozen && ab.freezeStart) markPayCell(ab.memberId, ab.freezeStart, MARK_BLUE);
      }
    });

    // 2) Гроші — рахуємо ТІЛЬКИ те, що реально йде в касу залу:
    //    - kind:'abon'         — повна сума (клубний платіж клієнта)
    //    - kind:'session'      — тільки hallEarning (частка залу), не заробіток тренера
    //    - kind:'trainer_abon' — amount вже є часткою залу
    //    Непідтверджені (hallMethod/method == null) поки не рахуємо.
    payments.forEach(p => {
      if (!p.date || p.date.slice(0, 7) !== monthKey) return;

      if (p.kind === 'abon') {
        if (!p.memberId || p.method == null) return;
        addAmount(p.memberId, p.date, p.amount || 0);
        if (p.by) trackAuthor(p.date, p.by);
        return;
      }

      if (p.kind === 'trainer_abon') {
        if (!p.memberId || p.method == null) return;
        addAmount(p.memberId, p.date, p.amount || 0);
        addTime(p.memberId, p.date, p.time);
        if (p.by) trackAuthor(p.date, p.by);
        return;
      }

      if (p.kind === 'session') {
        if (p.hallMethod == null) return;
        if (p.by) trackAuthor(p.date, p.by);
        if (p.sessionType === 'split' && Array.isArray(p.splitDetails)) {
          const payingCount = p.splitDetails.filter(d => d.paid && !d.isTrainer).length;
          const perPersonHall = payingCount > 0 ? Math.round((p.hallEarning || 0) / payingCount) : 0;
          p.splitDetails.forEach(d => {
            if (d.isTrainer) return;
            const mid = d.id || nameToId.get(String(d.name || '').trim().toLowerCase());
            if (!mid) return;
            addTime(mid, p.date, p.time);
            if (d.paid && perPersonHall) addAmount(mid, p.date, perPersonHall);
          });
        } else {
          if (!p.memberId) return;
          addTime(p.memberId, p.date, p.time);
          addAmount(p.memberId, p.date, p.hallEarning || 0);
        }
      }
    });

    // Для кожного дня визначаємо колір: чий колір, той автор зробив
    // найбільше записів того дня (домінантна людина на зміні)
    const dayColor = {};
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = monthKey + '-' + String(d).padStart(2, '0');
      const manualBy = manualShiftByDate.get(dateStr);
      if (manualBy && colorByAuthor.has(manualBy)) {
        dayColor[d] = colorByAuthor.get(manualBy).replace('#', 'FF');
        continue;
      }
      const authorMap = dayAuthors.get(d);
      if (!authorMap) continue;
      let bestAuthor = null, bestCount = 0;
      for (const [author, count] of authorMap.entries()) {
        if (count > bestCount) { bestAuthor = author; bestCount = count; }
      }
      if (bestAuthor && colorByAuthor.has(bestAuthor)) {
        dayColor[d] = colorByAuthor.get(bestAuthor).replace('#', 'FF');
      }
    }

    // всі клієнти з бази, в алфавітному порядку (як у зразку)
    const activeMembers = members.slice().sort((x, y) =>
      String(x.name || '').localeCompare(String(y.name || ''), 'uk')
    );

    const wb = new ExcelJS.Workbook();
    const sheetName = MONTH_NAMES[month - 1];
    const ws = wb.addWorksheet(sheetName, { views: [{ state: 'frozen', xSplit: 2, ySplit: 3 }] });

    const SUM_COL = 3 + daysInMonth * 2;

    // Рядок 1: назва місяця + місце для сум по днях
    ws.mergeCells(1, 1, 1, 2);
    const titleCell = ws.getCell(1, 1);
    titleCell.value = sheetName + ' ' + year;
    titleCell.font = { name: 'Calibri', size: 13, bold: true };
    titleCell.alignment = { horizontal: 'center', vertical: 'middle' };

    // Рядок 2-3: заголовки
    ws.mergeCells(2, 1, 3, 1);
    ws.mergeCells(2, 2, 3, 2);
    const numHdr = ws.getCell(2, 1); numHdr.value = '№'; numHdr.font = { name: 'Calibri', bold: true }; numHdr.alignment = { horizontal: 'center', vertical: 'middle' };
    const nameHdr = ws.getCell(2, 2); nameHdr.value = 'ПІБ'; nameHdr.font = { name: 'Calibri', bold: true }; nameHdr.alignment = { horizontal: 'center', vertical: 'middle' };

    for (let d = 1; d <= daysInMonth; d++) {
      const colH = 3 + (d - 1) * 2;
      const colP = colH + 1;
      const bg = dayColor[d] || null;

      ws.mergeCells(2, colH, 2, colP);
      const dayHdr = ws.getCell(2, colH);
      dayHdr.value = d;
      dayHdr.font = { name: 'Calibri', bold: true };
      dayHdr.alignment = { horizontal: 'center', vertical: 'middle' };
      if (bg) dayHdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };

      const timeHdr = ws.getCell(3, colH);
      timeHdr.value = 'час';
      timeHdr.font = { name: 'Calibri' };
      timeHdr.alignment = { horizontal: 'center', vertical: 'middle' };
      if (bg) timeHdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };

      const payHdr = ws.getCell(3, colP);
      payHdr.value = 'опл/+';
      payHdr.font = { name: 'Calibri' };
      payHdr.alignment = { horizontal: 'center', vertical: 'middle' };

      ws.getColumn(colH).width = 6;
      ws.getColumn(colP).width = 6;
    }

    ws.mergeCells(2, SUM_COL, 3, SUM_COL);
    const sumHdr = ws.getCell(2, SUM_COL);
    sumHdr.value = 'Сума';
    sumHdr.font = { name: 'Calibri', bold: true };
    sumHdr.alignment = { horizontal: 'center', vertical: 'middle' };

    ws.getColumn(1).width = 5.5;
    ws.getColumn(2).width = 27.5;
    ws.getColumn(SUM_COL).width = 8;

    // Рядки клієнтів
    const dayTotals = {};
    for (let d = 1; d <= daysInMonth; d++) dayTotals[d] = 0;

    activeMembers.forEach((mem, i) => {
      const row = 4 + i;
      const numCell = ws.getCell(row, 1);
      numCell.value = i + 1;
      numCell.font = { name: 'Calibri' };
      numCell.alignment = { horizontal: 'center', vertical: 'middle' };

      const nameCell = ws.getCell(row, 2);
      nameCell.value = mem.name || '';
      nameCell.font = { name: 'Calibri' };
      nameCell.alignment = { horizontal: 'left', vertical: 'middle' };

      const entry = byMember.get(mem.id) || {};
      let clientTotal = 0;

      for (let d = 1; d <= daysInMonth; d++) {
        const colH = 3 + (d - 1) * 2;
        const colP = colH + 1;
        const bg = dayColor[d] || null;

        // Колір "хто на зміні" заливає ВСЮ колонку "час" за цей день —
        // навіть для клієнтів без жодного запису того дня
        if (bg) {
          ws.getCell(row, colH).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
        }

        const dayData = entry[d];
        if (!dayData) continue;

        if (dayData.time) {
          const timeCell = ws.getCell(row, colH);
          timeCell.value = dayData.time;
          timeCell.font = { name: 'Calibri' };
          timeCell.alignment = { horizontal: 'center', vertical: 'middle' };
        }

        let payCell = null;
        if (dayData.amount) {
          payCell = ws.getCell(row, colP);
          payCell.value = dayData.amount;
          payCell.font = { name: 'Calibri' };
          payCell.alignment = { horizontal: 'center', vertical: 'middle' };
          clientTotal += dayData.amount;
          dayTotals[d] += dayData.amount;
        } else if (dayData.time) {
          // був візит, але окремої оплати того дня немає — покрито абонементом
          payCell = ws.getCell(row, colP);
          payCell.value = '*';
          payCell.font = { name: 'Calibri' };
          payCell.alignment = { horizontal: 'center', vertical: 'middle' };
        }
        // Позначка старту/кінця абонемента чи заморозки — навіть якщо в
        // клітинці немає ні суми, ні "*"
        if (dayData.mark) {
          if (!payCell) {
            payCell = ws.getCell(row, colP);
            payCell.alignment = { horizontal: 'center', vertical: 'middle' };
          }
          payCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: dayData.mark } };
        }
      }

      if (clientTotal > 0) {
        const sumCell = ws.getCell(row, SUM_COL);
        sumCell.value = clientTotal;
        sumCell.font = { name: 'Calibri', bold: true };
        sumCell.alignment = { horizontal: 'center', vertical: 'middle' };
      }
    });

    // Рядок 1: суми по днях + загальна сума місяця
    let totalMonth = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const colP = 3 + (d - 1) * 2 + 1;
      const cell = ws.getCell(1, colP);
      cell.value = dayTotals[d] || 0;
      cell.font = { name: 'Calibri' };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      totalMonth += dayTotals[d];
    }
    const totalCell = ws.getCell(1, SUM_COL);
    totalCell.value = totalMonth;
    totalCell.font = { name: 'Calibri', bold: true };
    totalCell.alignment = { horizontal: 'center', vertical: 'middle' };

    // ── Окремий аркуш "Касса" — готівка/картка/всього ──────────────────────────
    // Для занять (kind:'session') рахуємо тільки частку ЗАЛУ (hallEarning за
    // hallMethod), а не повну суму, яку клієнт віддав тренеру — інакше туди
    // потрапляє ще й особистий заробіток тренера. Для абонементів тренера
    // (kind:'trainer_abon') amount вже зберігає тільки частку залу. Непідтверджені
    // (hallMethod/method == null) платежі в касу поки не рахуємо.
    function hallAmountOf(p) {
      if (p.kind === 'session') return p.hallEarning || 0;
      return p.amount || 0;
    }
    function hallMethodOf(p) {
      if (p.kind === 'session') return p.hallMethod;
      return p.method;
    }
    const monthPayments = payments.filter(p => p.date && p.date.slice(0, 7) === monthKey);
    const confirmedPayments = monthPayments.filter(p => hallMethodOf(p) != null);
    const cashTotal = confirmedPayments.filter(p => hallMethodOf(p) !== 'card').reduce((s, p) => s + hallAmountOf(p), 0);
    const cardTotal = confirmedPayments.filter(p => hallMethodOf(p) === 'card').reduce((s, p) => s + hallAmountOf(p), 0);

    const wsCash = wb.addWorksheet('Касса ' + sheetName);
    wsCash.getColumn(1).width = 30;
    wsCash.getColumn(2).width = 18;

    const cashRows = [
      ['Готівка (зал)', cashTotal],
      ['Картка (зал)', cardTotal],
      ['Загальна сума (зал)', cashTotal + cardTotal],
    ];
    wsCash.addRow(['Підсумки за ' + sheetName + ' ' + year]).font = { bold: true, size: 13 };
    wsCash.addRow([]);
    cashRows.forEach(r => {
      const row = wsCash.addRow(r);
      row.getCell(1).font = { name: 'Calibri', bold: true };
      row.getCell(2).font = { name: 'Calibri' };
      row.getCell(2).alignment = { horizontal: 'right' };
    });

    wsCash.addRow([]);
    wsCash.addRow(['Деталі платежів (частка залу)']).font = { bold: true };
    const hdrRow = wsCash.addRow(['Дата', 'ПІБ', 'Сума (зал)', 'Спосіб', 'Тип', 'Хто записав']);
    hdrRow.font = { bold: true };

    monthPayments
      .sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')))
      .forEach(p => {
        const mem = members.find(x => x.id === p.memberId);
        const hm = hallMethodOf(p);
        wsCash.addRow([
          p.date, p.memberName || (mem ? mem.name : '?'), hallAmountOf(p),
          hm == null ? 'Непідтверджено' : (hm === 'card' ? 'Картка' : 'Готівка'),
          p.kind === 'session' ? 'Заняття' : (p.kind === 'manual_debt' ? 'Борг' : p.kind === 'trainer_abon' ? 'Абон. тренера' : 'Абонемент'),
          p.by || ''
        ]);
      });

    const fileName = sheetName + '_' + year + '.xlsx';
    const fileNameEncoded = encodeURIComponent(fileName);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', "attachment; filename=\"export.xlsx\"; filename*=UTF-8''" + fileNameEncoded);
    await wb.xlsx.write(res);
    res.end();
  } catch (e) {
    console.error('Export error:', e);
    res.status(500).json({ error: 'Помилка експорту: ' + e.message });
  }
});


// ── Резервні копії ──────────────────────────────────────────────────────────
// Копіюємо робочі дані (клієнти, абонементи, платежі, борги, зміни) — без акаунтів
// і паролів. Раз на добу після 03:00 за Києвом створюється автокопія (зберігаємо
// 14), власник може зробити копію вручну, завантажити її файлом і відновити.
const BACKUP_TABLES = ['members', 'abons', 'payments', 'manual_debts', 'shifts'];

async function snapshotData() {
  const tables = {};
  for (const t of BACKUP_TABLES) {
    const { rows } = await pool.query(`SELECT data FROM ${t}`);
    tables[t] = rows.map(r => r.data);
  }
  return tables;
}
const countsOf = tables => Object.fromEntries(BACKUP_TABLES.map(t => [t, (tables[t] || []).length]));

async function createBackup(kind, by) {
  const tables = await snapshotData();
  const now = new Date();
  const id = 'bk_' + TODAY_STR() + '_' + NOW_TIME().replace(':', '') + '_' + kind + '_' + Math.random().toString(36).slice(2, 5);
  const entry = { id, kind, by: by || 'система', at: now.toISOString(), counts: countsOf(tables), tables };
  await upsert('backups', [entry]);
  await pruneBackups();
  return entry;
}

// Автокопій тримаємо 14, ручних і «перед відновленням» — по 10
async function pruneBackups() {
  const { rows } = await pool.query("SELECT id, data->>'kind' AS kind, data->>'at' AS at FROM backups");
  const keep = { auto: 14, manual: 10, 'pre-restore': 10 };
  for (const kind of Object.keys(keep)) {
    const list = rows.filter(r => r.kind === kind).sort((a, b) => (b.at || '').localeCompare(a.at || ''));
    for (const old of list.slice(keep[kind])) await pool.query('DELETE FROM backups WHERE id = $1', [old.id]);
  }
}

async function autoBackupTick() {
  try {
    const hour = Number(new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/Kyiv', hour: '2-digit', hour12: false }));
    if (hour < 3) return;
    const { rows } = await pool.query("SELECT 1 FROM backups WHERE data->>'kind' = 'auto' AND id LIKE $1 LIMIT 1", ['bk_' + TODAY_STR() + '_%']);
    if (!rows.length) { await createBackup('auto', 'система'); console.log('💾 Автокопія створена'); }
  } catch (e) { console.error('backup error:', e); }
}

// Відновлення: у транзакції повністю замінюємо дані; перед цим — копія «pre-restore»
async function restoreTables(tables) {
  for (const t of BACKUP_TABLES) {
    if (tables[t] !== undefined && !Array.isArray(tables[t])) throw Object.assign(new Error('Некоректний файл копії'), { status: 400 });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const t of BACKUP_TABLES) {
      if (tables[t] === undefined) continue;
      await client.query(`DELETE FROM ${t}`);
      for (const item of tables[t]) {
        if (!item || item.id == null) continue;
        await client.query(`INSERT INTO ${t} (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = $2`, [String(item.id), item]);
      }
    }
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
}

app.get('/api/backups', auth, ownerOnly, async (req, res) => {
  const { rows } = await pool.query("SELECT data->>'id' AS id, data->>'kind' AS kind, data->>'by' AS by, data->>'at' AS at, data->'counts' AS counts FROM backups ORDER BY data->>'at' DESC");
  res.json(rows);
});
app.post('/api/backups/run', auth, ownerOnly, async (req, res) => {
  const e = await createBackup('manual', req.user.name || 'власник');
  await logAction(req, 'backup_create', { id: e.id });
  res.json({ id: e.id, at: e.at, counts: e.counts });
});
app.get('/api/backups/:id/download', auth, ownerOnly, async (req, res) => {
  const { rows } = await pool.query('SELECT data FROM backups WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Копію не знайдено' });
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="gym-backup-${String(rows[0].data.at || '').slice(0, 10)}.json"`);
  res.send(JSON.stringify(rows[0].data));
});
app.post('/api/backups/:id/restore', auth, ownerOnly, async (req, res) => {
  if (!req.body || req.body.confirm !== 'ВІДНОВИТИ') return res.status(400).json({ error: 'Потрібне підтвердження' });
  const { rows } = await pool.query('SELECT data FROM backups WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Копію не знайдено' });
  await createBackup('pre-restore', req.user.name || 'власник');
  await restoreTables(rows[0].data.tables || {});
  await logAction(req, 'backup_restore', { id: req.params.id });
  res.json({ ok: true });
});
app.post('/api/backups/restore-file', auth, ownerOnly, async (req, res) => {
  const b = req.body || {};
  if (b.confirm !== 'ВІДНОВИТИ' || !b.backup || typeof b.backup.tables !== 'object') return res.status(400).json({ error: 'Некоректний файл або немає підтвердження' });
  await createBackup('pre-restore', req.user.name || 'власник');
  await restoreTables(b.backup.tables);
  await logAction(req, 'backup_restore_file', { at: b.backup.at || null });
  res.json({ ok: true });
});

// ── Авторозморозка ──────────────────────────────────────────────────────────
// Якщо при заморозці вказали дату повернення (freezeUntil) — у цей день абонемент
// розморожується сам, а дні заморозки додаються (так само, як при ручній).
function ymd(s) { const [y, m, d] = String(s).slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, d); }
function addDaysStr(s, n) { const t = new Date(ymd(s) + n * 86400000); return t.toISOString().slice(0, 10); }
function daysBetween(a, b) { return Math.round((ymd(b) - ymd(a)) / 86400000); }

async function autoUnfreezeTick() {
  try {
    const today = TODAY_STR();
    const { rows } = await pool.query(
      "SELECT data FROM abons WHERE data->>'frozen' = 'true' AND data->>'freezeUntil' IS NOT NULL AND data->>'freezeUntil' <= $1", [today]);
    for (const r of rows) {
      const a = r.data;
      if (a.deleted || !a.freezeStart) continue;
      const until = a.freezeUntil < a.freezeStart ? a.freezeStart : a.freezeUntil;
      const days = daysBetween(a.freezeStart, until);
      const updated = {
        ...a, frozen: false, freezeStart: null, freezeUntil: null,
        extraDays: (a.extraDays || 0) + days,
        freezeLog: [...(a.freezeLog || []), { from: a.freezeStart, to: until, days, auto: true }],
        ...(a.cycleStart && a.cycleStart > a.freezeStart ? { cycleStart: addDaysStr(a.cycleStart, days) } : {}),
        endDate: a.type === 'month' && a.endDate ? addDaysStr(a.endDate, days) : a.endDate
      };
      await upsert('abons', [updated]);
      await logAction({ user: { name: 'Система', role: 'system' } }, 'abon_auto_unfreeze', { abonId: a.id, days });
    }
    if (rows.length) console.log('❄️→▶️ Авторозморожено абонементів: ' + rows.length);
  } catch (e) { console.error('auto-unfreeze error:', e); }
}

// Загальний обробник помилок — сервер відповідає 500 і працює далі
app.use((err, req, res, next) => {
  console.error('Request error:', req.method, req.originalUrl, err);
  if (res.headersSent) return next(err);
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  res.status(status).json({ error: status === 500 ? 'Помилка сервера' : 'Некоректний запит' });
});

initDb()
  .then(() => {
    app.listen(PORT, () => console.log('🏋️ Сервер запущено на порту ' + PORT));
    const tick = () => { autoUnfreezeTick(); autoBackupTick(); };
    setTimeout(tick, 15000);
    setInterval(tick, 30 * 60 * 1000);
  })
  .catch(e => { console.error('DB init error:', e); process.exit(1); });