const express = require('express');
const { Pool, types } = require('pg');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');

types.setTypeParser(20, v => parseInt(v, 10)); // BIGINT / COUNT -> מספר
const PROD = process.env.NODE_ENV === 'production';
const SECRET = process.env.SECRET || (PROD ? null : crypto.randomBytes(32).toString('hex'));
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const DB_URL = process.env.DATABASE_URL;
if (!SECRET || !ADMIN_PASSWORD || !DB_URL) { console.error('חובה להגדיר SECRET, ADMIN_PASSWORD ו-DATABASE_URL'); process.exit(1); }

const CAP = 6, CANCEL_H = 12, SESSIONS = 12, TZ = 'Asia/Jerusalem';
const local = /localhost|127\.0\.0\.1/.test(DB_URL);
const pool = new Pool({ connectionString: DB_URL, max: 5, ssl: local || /sslmode=/.test(DB_URL) ? undefined : { rejectUnauthorized: false } });
pool.on('error', e => console.error('pool', e.message));
const q = (sql, p = [], x = pool) => x.query(sql, p).then(r => r.rows);
const one = async (sql, p, x) => (await q(sql, p, x))[0];
async function tx(fn) { // כל פעולת רישום רצה בנעילה אחת, כדי שלא יירשמו 7 לשיעור של 6
  const c = await pool.connect();
  try { await c.query('BEGIN'); await c.query('SELECT pg_advisory_xact_lock(42)'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}

async function init() {
  await pool.query(`
CREATE TABLE IF NOT EXISTS types(id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS classes(id SERIAL PRIMARY KEY, weekday INT NOT NULL, "time" TEXT NOT NULL, type_id INT REFERENCES types(id) ON DELETE SET NULL, UNIQUE(weekday,"time"));
CREATE TABLE IF NOT EXISTS members(id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT, idh TEXT UNIQUE, username TEXT UNIQUE, pw TEXT,
  class_id INT NOT NULL REFERENCES classes(id), source TEXT NOT NULL, paid INT NOT NULL DEFAULT 0, sub_start TEXT, sub_end TEXT, created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS bookings(id SERIAL PRIMARY KEY, member_id INT NOT NULL REFERENCES members(id) ON DELETE CASCADE, class_id INT NOT NULL REFERENCES classes(id),
  "date" TEXT NOT NULL, starts_at BIGINT NOT NULL, kind TEXT NOT NULL DEFAULT 'regular', status TEXT NOT NULL DEFAULT 'booked');
CREATE INDEX IF NOT EXISTS b_cd ON bookings(class_id,"date"); CREATE INDEX IF NOT EXISTS b_m ON bookings(member_id);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);`);
  if (process.env.RESET_ADMIN === 'yes') await q("DELETE FROM meta WHERE k='admin_pw'"); // חזרה לסיסמה הזמנית אם נשכחה
  if (!await one("SELECT 1 x FROM meta WHERE k='seed1'")) { // השיעורים הקיימים בסטודיו – נטענים פעם אחת בלבד
    for (const [w, t] of [[1,'10:00'],[1,'20:00'],[1,'21:00'],[3,'10:00'],[3,'19:00'],[3,'20:00'],[3,'21:00']])
      await q('INSERT INTO classes(weekday,"time") VALUES($1,$2) ON CONFLICT DO NOTHING', [w, t]);
    await q("INSERT INTO meta VALUES('seed1','1') ON CONFLICT DO NOTHING");
  }
}

// ---------- helpers ----------
class E extends Error { constructor(m, s = 400) { super(m); this.s = s; } }
const h = fn => async (req, res) => { try { await fn(req, res); } catch (e) {
  const dup = e.code === '23505', fk = e.code === '23503';
  if (!e.s && !dup && !fk) console.error(e);
  res.status(e.s || (dup ? 409 : fk ? 409 : 500)).json({ error: e.s ? e.message : dup ? 'שם המשתמש כבר קיים במערכת, נא לבחור שם אחר' : fk ? 'אי אפשר למחוק פריט שמשתמשים בו' : 'שגיאה בשרת' }); } };
const normName = s => String(s || '').trim().replace(/\s+/g, ' ');
const phoneKey = p => String(p || '').replace(/\D/g, '').slice(-9); // השוואת טלפון בלי קידומת ומקפים
const normUser = u => String(u || '').trim().toLowerCase();
const checkCreds = (u, p) => { if (!/^[a-z0-9_.\-א-ת]{3,30}$/.test(u)) throw new E('שם משתמש: 3–30 תווים (אותיות, ספרות, נקודה, מקף או קו תחתון)');
  if (String(p || '').length < 6 || p.length > 100) throw new E('הסיסמה חייבת להכיל לפחות 6 תווים'); };
const hashPw = p => { const s = crypto.randomBytes(16); return s.toString('hex') + ':' + crypto.scryptSync(p, s, 64).toString('hex'); };
const checkPw = (p, st) => { if (!st) return false; const [s, hx] = st.split(':');
  return crypto.timingSafeEqual(crypto.scryptSync(String(p), Buffer.from(s, 'hex'), 64), Buffer.from(hx, 'hex')); };
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const wd = d => new Date(d + 'T00:00:00Z').getUTCDay();
const validDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d));
const validTime = t => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
function epoch(date, time) { // שעון ישראל -> epoch
  const g = Date.parse(`${date}T${time}:00Z`);
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(g));
  const f = k => p.find(x => x.type === k).value;
  return g - (Date.parse(`${f('year')}-${f('month')}-${f('day')}T${f('hour')}:${f('minute')}:${f('second')}Z`) - g);
}
const sessionDates = (c, from, n) => { const f = addDays(from, (c.weekday - wd(from) + 7) % 7); return Array.from({ length: n }, (_, i) => addDays(f, 7 * i)); };
function futureStart(c) { let from = today(); for (;;) { const d = sessionDates(c, from, 1)[0]; if (epoch(d, c.time) > Date.now() + 2 * 3600e3) return d; from = addDays(d, 1); } }
const CLS = 'SELECT c.*,t.name AS type FROM classes c LEFT JOIN types t ON t.id=c.type_id';
const getClass = (id, x) => one(CLS + ' WHERE c.id=$1', [parseInt(id) || 0], x);
const getMember = (id, x) => one('SELECT m.*,c.weekday,c."time",t.name AS type FROM members m JOIN classes c ON c.id=m.class_id LEFT JOIN types t ON t.id=c.type_id WHERE m.id=$1', [+id || 0], x);
async function counts(x) { // כמה רשומות בכל שיעור בכל תאריך (שאילתה אחת)
  const m = new Map(); for (const r of await q("SELECT class_id,\"date\",COUNT(*) n FROM bookings WHERE status='booked' AND \"date\">=$1 GROUP BY class_id,\"date\"", [addDays(today(), -1)], x)) m.set(r.class_id + '|' + r.date, r.n);
  return k => m.get(k) || 0;
}
const booked = async (x, c, d) => (await one("SELECT COUNT(*) n FROM bookings WHERE class_id=$1 AND \"date\"=$2 AND status='booked'", [c, d], x)).n;
const insB = (x, mid, cid, d, st, kind) => q('INSERT INTO bookings(member_id,class_id,"date",starts_at,kind) VALUES($1,$2,$3,$4,$5)', [mid, cid, d, st, kind], x);

async function addMember(x, f, cls, startDate, n) { // בתוך tx
  const dates = sessionDates(cls, startDate, n);
  for (const d of dates) if (d >= today() && await booked(x, cls.id, d) >= CAP) throw new E(`החוג מלא בתאריך ${d.split('-').reverse().join('/')}`, 409);
  const r = await one('INSERT INTO members(name,phone,idh,username,pw,class_id,source,paid,sub_start,sub_end,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id',
    [f.name, f.phone || null, f.idh || null, f.username || null, f.pw || null, cls.id, f.source, f.paid ? 1 : 0, dates[0], dates[n - 1], Date.now()], x);
  for (const d of dates) await insB(x, r.id, cls.id, d, epoch(d, cls.time), 'regular');
  return r.id;
}
function memberData(m, bk) {
  const now = Date.now();
  bk = bk.map(b => ({ id: b.id, starts_at: b.starts_at, status: b.status, kind: b.kind, class_id: b.class_id, date: b.date, canCancel: b.status === 'booked' && b.starts_at - now >= CANCEL_H * 3600e3 }));
  const cancelled = bk.filter(b => b.kind === 'regular' && b.status === 'cancelled').length;
  const usedMk = bk.filter(b => b.kind === 'makeup' && b.status !== 'cancelled').length;
  return { id: m.id, name: m.name, phone: m.phone, username: m.username, source: m.source, paid: !!m.paid, weekday: m.weekday, time: m.time, type: m.type,
    subStart: m.sub_start, subEnd: m.sub_end,
    remaining: bk.filter(b => b.status === 'booked' && b.starts_at > now).length,
    done: bk.filter(b => b.status === 'booked' && b.starts_at <= now).length,
    credits: Math.max(0, cancelled - usedMk),
    next: (bk.find(b => b.status === 'booked' && b.starts_at > now) || {}).starts_at || null, bookings: bk };
}
const myBookings = (id, x) => q('SELECT id,starts_at,status,kind,class_id,"date" FROM bookings WHERE member_id=$1 ORDER BY starts_at', [id], x);
async function bookExtra(x, m, cls, date) { // שיעור השלמה (בתוך tx)
  if (!cls || !validDate(date) || wd(date) !== cls.weekday) throw new E('השיעור לא קיים');
  if (epoch(date, cls.time) < Date.now() + 3600e3) throw new E('אי אפשר להירשם לשיעור שמתחיל בקרוב או שכבר עבר');
  if (await booked(x, cls.id, date) >= CAP) throw new E('השיעור מלא', 409);
  if (await one("SELECT 1 x FROM bookings WHERE member_id=$1 AND class_id=$2 AND \"date\"=$3 AND status='booked'", [m.id, cls.id, date], x)) throw new E('את כבר רשומה לשיעור הזה', 409);
  await insB(x, m.id, cls.id, date, epoch(date, cls.time), 'makeup');
}

// ---------- app ----------
const attempts = new Map();
const limited = req => { const now = Date.now(), a = (attempts.get(req.ip) || []).filter(t => now - t < 15 * 60e3); attempts.set(req.ip, a); return a.length >= 10; };
const strike = req => attempts.get(req.ip).push(Date.now());
const guard = req => { if (limited(req)) throw new E('יותר מדי ניסיונות, נסי שוב מאוחר יותר', 429); };
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));
app.use(cookieParser());
app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' }); if (req.path.startsWith('/api')) res.set('Cache-Control', 'no-store'); next(); });
app.use(express.static('public', { maxAge: '1h' }));
const setSession = (res, p) => res.cookie('s', jwt.sign(p, SECRET, { expiresIn: '12h' }), { httpOnly: true, sameSite: 'strict', secure: PROD, maxAge: 12 * 3600e3 });
const auth = (role, allowMust) => (req, res, next) => { try { const p = jwt.verify(req.cookies.s, SECRET); if (p.role !== role) throw 0;
  if (p.must && !allowMust) return res.status(403).json({ error: 'יש לבחור סיסמה חדשה', must: true });
  req.user = p; next(); } catch { res.status(401).json({ error: 'נדרשת התחברות' }); } };

// --- ציבורי ---
app.get('/api/classes', h(async (req, res) => {
  const cnt = await counts();
  res.json((await q(CLS + ' ORDER BY c.weekday,c."time"')).map(c => {
    const ds = sessionDates(c, futureStart(c), SESSIONS);
    return { id: c.id, weekday: c.weekday, time: c.time, type: c.type, typeId: c.type_id, free: Math.max(0, CAP - Math.max(...ds.map(d => cnt(c.id + '|' + d)))) };
  }));
}));
app.post('/api/register', h(async (req, res) => {
  guard(req);
  const name = normName(req.body.name), username = normUser(req.body.username), phone = String(req.body.phone || '').replace(/[^\d+\-]/g, '').slice(0, 20);
  if (name.length < 2 || name.length > 60) throw new E('נא להזין שם מלא');
  if (phone.replace(/\D/g, '').length < 9) throw new E('נא להזין מספר טלפון תקין');
  checkCreds(username, req.body.password);
  const pw = hashPw(req.body.password);
  const id = await tx(async x => {
    const cls = await getClass(req.body.classId, x); if (!cls) throw new E('נא לבחור שיעור');
    return addMember(x, { name, phone, username, pw, source: 'self' }, cls, futureStart(cls), SESSIONS);
  });
  setSession(res, { role: 'member', id }); res.json({ ok: true });
}));
app.post('/api/activate', h(async (req, res) => { // מנויה קיימת שהמנהלת הוסיפה בוחרת שם משתמש וסיסמה
  guard(req);
  const username = normUser(req.body.username); checkCreds(username, req.body.password);
  const pk = phoneKey(req.body.phone);
  const m = pk.length === 9 ? await one("SELECT * FROM members WHERE username IS NULL AND RIGHT(regexp_replace(COALESCE(phone,''),'\\D','','g'),9)=$1 AND name=$2", [pk, normName(req.body.name)]) : null;
  if (!m) { strike(req); throw new E('לא נמצאה מנויה שממתינה להפעלה עם הפרטים האלה', 401); }
  await q('UPDATE members SET username=$1, pw=$2 WHERE id=$3', [username, hashPw(req.body.password), m.id]);
  setSession(res, { role: 'member', id: m.id }); res.json({ ok: true });
}));
app.post('/api/login', h(async (req, res) => {
  guard(req);
  const m = await one('SELECT * FROM members WHERE username=$1', [normUser(req.body.username)]);
  if (!m || !checkPw(req.body.password, m.pw)) { strike(req); throw new E('שם המשתמש או הסיסמה שגויים', 401); }
  setSession(res, { role: 'member', id: m.id }); res.json({ ok: true });
}));
const sameStr = (x, y) => { const a = Buffer.from(String(x || '')), b = Buffer.from(String(y)); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const adminStored = () => one("SELECT v FROM meta WHERE k='admin_pw'");
app.post('/api/admin/login', h(async (req, res) => { // סיסמה זמנית (ADMIN_PASSWORD) עד שהמנהלת בוחרת סיסמה משלה
  guard(req);
  const st = await adminStored(), pw = req.body.password;
  const ok = st ? checkPw(pw, st.v) : sameStr(pw, ADMIN_PASSWORD);
  if (!ok) { strike(req); throw new E('סיסמה שגויה', 401); }
  const must = !st; setSession(res, { role: 'admin', must }); res.json({ ok: true, must });
}));
app.post('/api/admin/password', auth('admin', true), h(async (req, res) => {
  const np = String(req.body.password || ''), st = await adminStored();
  if (!req.user.must && (!st || !checkPw(req.body.current, st.v))) throw new E('הסיסמה הנוכחית שגויה', 401);
  if (np.length < 8 || np.length > 100) throw new E('הסיסמה החדשה חייבת להכיל לפחות 8 תווים');
  if (sameStr(np, ADMIN_PASSWORD) || /^(1234|12345678|password)$/i.test(np)) throw new E('הסיסמה קלה מדי, נא לבחור סיסמה אחרת');
  await q("INSERT INTO meta(k,v) VALUES('admin_pw',$1) ON CONFLICT(k) DO UPDATE SET v=EXCLUDED.v", [hashPw(np)]);
  setSession(res, { role: 'admin' }); res.json({ ok: true });
}));
app.post('/api/logout', (req, res) => { res.clearCookie('s'); res.json({ ok: true }); });

// --- משתתפת ---
app.get('/api/me', auth('member'), h(async (req, res) => {
  const m = await getMember(req.user.id); if (!m) return res.status(401).json({ error: 'נדרשת התחברות' });
  const d = memberData(m, await myBookings(m.id)), cnt = await counts();
  d.bookings.forEach(b => { b.canRestore = b.status === 'cancelled' && b.starts_at > Date.now() + 3600e3 && d.credits >= 1 && cnt(b.class_id + '|' + b.date) < CAP; });
  res.json({ ...d, cancelHours: CANCEL_H });
}));
app.post('/api/cancel/:id', auth('member'), h(async (req, res) => {
  const b = await one('SELECT * FROM bookings WHERE id=$1 AND member_id=$2', [parseInt(req.params.id) || 0, req.user.id]);
  if (!b || b.status !== 'booked') throw new E('השיעור לא נמצא', 404);
  if (b.starts_at - Date.now() < CANCEL_H * 3600e3) throw new E(`אפשר לבטל עד ${CANCEL_H} שעות לפני השיעור`);
  await q("UPDATE bookings SET status='cancelled' WHERE id=$1", [b.id]);
  res.json({ ok: true, last: await booked(pool, b.class_id, b.date) === 0, starts_at: b.starts_at }); // last = היא האחרונה שביטלה באימון הזה
}));
app.post('/api/restore/:id', auth('member'), h(async (req, res) => { // הפעלה מחדש של שיעור שבוטל, אם יש מקום
  await tx(async x => {
    const m = await getMember(req.user.id, x);
    const b = await one('SELECT * FROM bookings WHERE id=$1 AND member_id=$2', [parseInt(req.params.id) || 0, m.id], x);
    if (!b || b.status !== 'cancelled') throw new E('השיעור לא נמצא', 404);
    if (b.starts_at < Date.now() + 3600e3) throw new E('אי אפשר להפעיל מחדש שיעור שמתחיל בקרוב או שכבר עבר');
    if (memberData(m, await myBookings(m.id, x)).credits < 1) throw new E('כבר בחרת שיעור השלמה במקום. כדי להפעיל מחדש את השיעור הזה, בטלי קודם את שיעור ההשלמה');
    if (await booked(x, b.class_id, b.date) >= CAP) throw new E('השיעור כבר מלא, אפשר לבחור שיעור השלמה אחר', 409);
    if (await one("SELECT 1 x FROM bookings WHERE member_id=$1 AND class_id=$2 AND \"date\"=$3 AND status='booked'", [m.id, b.class_id, b.date], x)) throw new E('את כבר רשומה לשיעור הזה', 409);
    await q("UPDATE bookings SET status='booked' WHERE id=$1", [b.id], x);
  });
  res.json({ ok: true });
}));
app.get('/api/slots', auth('member'), h(async (req, res) => { // שיעורים פנויים להשלמה
  const m = await getMember(req.user.id), t = today(), last = addDays(t, 28), out = [], cnt = await counts();
  const mine = new Set((await q("SELECT class_id,\"date\" FROM bookings WHERE member_id=$1 AND status='booked'", [m.id])).map(r => r.class_id + '|' + r.date));
  for (const c of await q(CLS))
    for (const d of sessionDates(c, t, 5)) {
      const st = epoch(d, c.time), free = CAP - cnt(c.id + '|' + d);
      if (d > last || st < Date.now() + 3600e3 || free <= 0 || mine.has(c.id + '|' + d)) continue;
      out.push({ classId: c.id, date: d, time: c.time, type: c.type, starts_at: st, free });
    }
  res.json(out.sort((a, b) => a.starts_at - b.starts_at));
}));
app.post('/api/makeup', auth('member'), h(async (req, res) => {
  await tx(async x => {
    const m = await getMember(req.user.id, x);
    if (memberData(m, await myBookings(m.id, x)).credits < 1) throw new E('אין לך שיעורים להשלמה');
    await bookExtra(x, m, await getClass(req.body.classId, x), req.body.date);
  });
  res.json({ ok: true });
}));

// --- מנהלת ---
const A = auth('admin');
app.get('/api/admin/members', A, h(async (req, res) => {
  const ms = await q('SELECT m.*,c.weekday,c."time",t.name AS type FROM members m JOIN classes c ON c.id=m.class_id LEFT JOIN types t ON t.id=c.type_id ORDER BY m.name');
  const bks = await q('SELECT id,member_id,starts_at,status,kind FROM bookings ORDER BY starts_at');
  res.json(ms.map(m => memberData(m, bks.filter(b => b.member_id === m.id))));
}));
app.get('/api/admin/schedule', A, h(async (req, res) => {
  const t = today(), end = addDays(t, 13), out = [];
  const rows = await q("SELECT b.class_id,b.\"date\",m.name,b.kind FROM bookings b JOIN members m ON m.id=b.member_id WHERE b.status='booked' AND b.\"date\">=$1 AND b.\"date\"<=$2 ORDER BY m.name", [t, end]);
  for (const c of await q(CLS)) for (const d of sessionDates(c, t, 2)) {
    if (d > end) continue;
    out.push({ date: d, weekday: c.weekday, time: c.time, type: c.type, starts_at: epoch(d, c.time), names: rows.filter(r => r.class_id === c.id && r.date === d).map(r => ({ name: r.name, kind: r.kind })) });
  }
  res.json(out.sort((a, b) => a.starts_at - b.starts_at));
}));
const typeOf = async v => { const id = v ? parseInt(v) : null; if (id && !await one('SELECT 1 x FROM types WHERE id=$1', [id])) throw new E('סוג אימון לא קיים'); return id; };
app.post('/api/admin/classes', A, h(async (req, res) => {
  const { weekday, time } = req.body;
  if (!(weekday >= 0 && weekday <= 6) || !validTime(time)) throw new E('יום או שעה לא תקינים');
  const typeId = await typeOf(req.body.typeId);
  if (await one('SELECT 1 x FROM classes WHERE weekday=$1 AND "time"=$2', [weekday, time])) throw new E('כבר קיים שיעור ביום ובשעה האלה', 409);
  await q('INSERT INTO classes(weekday,"time",type_id) VALUES($1,$2,$3)', [weekday, time, typeId]); res.json({ ok: true });
}));
app.post('/api/admin/classes/:id/type', A, h(async (req, res) => {
  await q('UPDATE classes SET type_id=$1 WHERE id=$2', [await typeOf(req.body.typeId), parseInt(req.params.id) || 0]); res.json({ ok: true });
}));
app.delete('/api/admin/classes/:id', A, h(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  if (await one('SELECT 1 x FROM members WHERE class_id=$1', [id]) || await one('SELECT 1 x FROM bookings WHERE class_id=$1', [id])) throw new E('אי אפשר למחוק שיעור שיש בו משתתפות');
  await q('DELETE FROM classes WHERE id=$1', [id]); res.json({ ok: true });
}));
app.get('/api/admin/types', A, h(async (req, res) => res.json(await q('SELECT * FROM types ORDER BY name'))));
app.post('/api/admin/types', A, h(async (req, res) => {
  const name = normName(req.body.name); if (name.length < 2 || name.length > 40) throw new E('נא להזין שם סוג אימון');
  if (await one('SELECT 1 x FROM types WHERE name=$1', [name])) throw new E('סוג אימון בשם הזה כבר קיים', 409);
  await q('INSERT INTO types(name) VALUES($1)', [name]); res.json({ ok: true });
}));
app.delete('/api/admin/types/:id', A, h(async (req, res) => { await q('DELETE FROM types WHERE id=$1', [parseInt(req.params.id) || 0]); res.json({ ok: true }); }));
app.post('/api/admin/members', A, h(async (req, res) => { // הוספת מנויה קיימת
  const name = normName(req.body.name);
  const n = Math.min(Math.max(parseInt(req.body.sessions) || SESSIONS, 1), 30);
  if (name.length < 2) throw new E('חסר שם');
  const phone = String(req.body.phone || '').replace(/[^\d+\-]/g, '').slice(0, 20);
  if (phoneKey(phone).length < 9) throw new E('נא להזין מספר טלפון תקין');
  if (!validDate(req.body.startDate)) throw new E('שיעור או תאריך לא תקינים');
  await tx(async x => {
    const cls = await getClass(req.body.classId, x); if (!cls) throw new E('שיעור או תאריך לא תקינים');
    if (await one("SELECT 1 x FROM members WHERE name=$1 AND RIGHT(regexp_replace(COALESCE(phone,''),'\\D','','g'),9)=$2", [name, phoneKey(phone)], x)) throw new E('מנויה עם אותו שם וטלפון כבר קיימת', 409);
    await addMember(x, { name, phone, source: 'admin', paid: 1 }, cls, req.body.startDate, n);
  });
  res.json({ ok: true });
}));
app.post('/api/admin/members/:id/session', A, h(async (req, res) => {
  const { date, time } = req.body; if (!validDate(date) || !validTime(time)) throw new E('תאריך או שעה לא תקינים');
  await tx(async x => {
    const m = await getMember(req.params.id, x); if (!m) throw new E('לא נמצאה', 404);
    const cls = await one(CLS + ' WHERE c.weekday=$1 AND c."time"=$2', [wd(date), time], x);
    if (!cls) throw new E('אין שיעור ביום ובשעה האלה');
    await bookExtra(x, m, cls, date);
  });
  res.json({ ok: true });
}));
app.post('/api/admin/cancel/:id', A, h(async (req, res) => { await q("UPDATE bookings SET status='cancelled' WHERE id=$1 AND status='booked'", [parseInt(req.params.id) || 0]); res.json({ ok: true }); }));
app.post('/api/admin/members/:id/paid', A, h(async (req, res) => { await q('UPDATE members SET paid=1-paid WHERE id=$1', [parseInt(req.params.id) || 0]); res.json({ ok: true }); }));
app.delete('/api/admin/members/:id', A, h(async (req, res) => { await q('DELETE FROM members WHERE id=$1', [parseInt(req.params.id) || 0]); res.json({ ok: true }); }));

app.get('/healthz', (req, res) => res.send('ok'));
init().then(() => app.listen(process.env.PORT || 3000, () => console.log('running'))).catch(e => { console.error('DB init failed:', e.message); process.exit(1); });
