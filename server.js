const express = require('express');
const { Pool, types } = require('pg');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const fs = require('fs');
const path = require('path');

types.setTypeParser(20, v => parseInt(v, 10)); // BIGINT / COUNT -> מספר
const PROD = process.env.NODE_ENV === 'production';
const SECRET = process.env.SECRET || (PROD ? null : crypto.randomBytes(32).toString('hex'));
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const DB_URL = process.env.DATABASE_URL;
if (!SECRET || !ADMIN_PASSWORD || !DB_URL) { console.error('חובה להגדיר SECRET, ADMIN_PASSWORD ו-DATABASE_URL'); process.exit(1); }

const CAP = 6, CANCEL_H = 12, SESSIONS = 12, TZ = 'Asia/Jerusalem';
const rules = require('./rules'), { epoch, addDays, MORNING_CUTOFF } = rules;
const local = /localhost|127\.0\.0\.1/.test(DB_URL);
const pool = new Pool({ connectionString: DB_URL, max: 5, ssl: local || /sslmode=/.test(DB_URL) ? undefined : { rejectUnauthorized: false } });
pool.on('error', e => console.error('pool', e.message));
const SCHEMA = process.env.DB_SCHEMA; // לבדיקות אוטומטיות בלבד: סכמה נפרדת שלא נוגעת בנתונים האמיתיים
if (SCHEMA) { if (!/^[a-z0-9_]+$/.test(SCHEMA)) throw new Error('DB_SCHEMA לא תקין'); pool.on('connect', c => c.query(`SET search_path TO ${SCHEMA}`)); }
const q = (sql, p = [], x = pool) => x.query(sql, p).then(r => r.rows);
const one = async (sql, p, x) => (await q(sql, p, x))[0];
async function tx(fn) { // כל פעולת רישום רצה בנעילה אחת, כדי שלא יירשמו 7 לשיעור של 6
  const c = await pool.connect();
  try { await c.query('BEGIN'); await c.query('SELECT pg_advisory_xact_lock(42)'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}

async function init() {
  if (SCHEMA) await pool.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
  await pool.query(`
CREATE TABLE IF NOT EXISTS types(id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS classes(id SERIAL PRIMARY KEY, weekday INT NOT NULL, "time" TEXT NOT NULL, type_id INT REFERENCES types(id) ON DELETE SET NULL, UNIQUE(weekday,"time"));
CREATE TABLE IF NOT EXISTS members(id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT, idh TEXT UNIQUE, username TEXT UNIQUE, pw TEXT,
  class_id INT NOT NULL REFERENCES classes(id), source TEXT NOT NULL, paid INT NOT NULL DEFAULT 0, sub_start TEXT, sub_end TEXT, created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS bookings(id SERIAL PRIMARY KEY, member_id INT NOT NULL REFERENCES members(id) ON DELETE CASCADE, class_id INT NOT NULL REFERENCES classes(id),
  "date" TEXT NOT NULL, starts_at BIGINT NOT NULL, kind TEXT NOT NULL DEFAULT 'regular', status TEXT NOT NULL DEFAULT 'booked');
CREATE INDEX IF NOT EXISTS b_cd ON bookings(class_id,"date"); CREATE INDEX IF NOT EXISTS b_m ON bookings(member_id);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
ALTER TABLE members ADD COLUMN IF NOT EXISTS class2_id INT REFERENCES classes(id);
ALTER TABLE members ADD COLUMN IF NOT EXISTS approved INT NOT NULL DEFAULT 1;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS attended INT;
CREATE TABLE IF NOT EXISTS closures(class_id INT NOT NULL REFERENCES classes(id), "date" TEXT NOT NULL, PRIMARY KEY(class_id,"date"));
CREATE TABLE IF NOT EXISTS waitlist(id SERIAL PRIMARY KEY, member_id INT NOT NULL REFERENCES members(id) ON DELETE CASCADE, class_id INT NOT NULL REFERENCES classes(id), "date" TEXT NOT NULL, UNIQUE(member_id,class_id,"date"));
ALTER TABLE members ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE members ADD COLUMN IF NOT EXISTS remind_hours INT;
CREATE TABLE IF NOT EXISTS notes(id SERIAL PRIMARY KEY, member_id INT NOT NULL REFERENCES members(id) ON DELETE CASCADE, "date" TEXT NOT NULL, "time" TEXT, text TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'reminder', done INT NOT NULL DEFAULT 0, created_at BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS n_m ON notes(member_id);
CREATE TABLE IF NOT EXISTS payments(id SERIAL PRIMARY KEY, member_id INT NOT NULL REFERENCES members(id) ON DELETE CASCADE, amount INT NOT NULL, "date" TEXT NOT NULL, created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS board_items(id SERIAL PRIMARY KEY, member_id INT NOT NULL REFERENCES members(id) ON DELETE CASCADE, kind TEXT NOT NULL, text TEXT, color TEXT NOT NULL DEFAULT 'lav', icon TEXT, img BYTEA, created_at BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS bd_m ON board_items(member_id);
ALTER TABLE members ADD COLUMN IF NOT EXISTS renewed_at BIGINT;
ALTER TABLE members ADD COLUMN IF NOT EXISTS default_pw INT NOT NULL DEFAULT 0;
ALTER TABLE members ADD COLUMN IF NOT EXISTS paid3 INT NOT NULL DEFAULT 1;
ALTER TABLE members ADD COLUMN IF NOT EXISTS pay3_due TEXT;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS note TEXT;
CREATE TABLE IF NOT EXISTS announcements(id SERIAL PRIMARY KEY, text TEXT NOT NULL, created_at BIGINT NOT NULL, active INT NOT NULL DEFAULT 1, emailed INT NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS announcement_reads(announcement_id INT NOT NULL REFERENCES announcements(id) ON DELETE CASCADE, member_id INT NOT NULL REFERENCES members(id) ON DELETE CASCADE, seen_at BIGINT NOT NULL, PRIMARY KEY(announcement_id, member_id));
CREATE TABLE IF NOT EXISTS plan_requests(id SERIAL PRIMARY KEY, member_id INT NOT NULL REFERENCES members(id) ON DELETE CASCADE, class_id INT NOT NULL REFERENCES classes(id) ON DELETE CASCADE, class2_id INT REFERENCES classes(id) ON DELETE CASCADE, note TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at BIGINT NOT NULL, decided_at BIGINT);
CREATE INDEX IF NOT EXISTS pr_m ON plan_requests(member_id);
CREATE TABLE IF NOT EXISTS reminders_sent(booking_id INT PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE, sent_at BIGINT NOT NULL);`);
  if (process.env.RESET_ADMIN === 'yes') await q("DELETE FROM meta WHERE k='admin_pw'"); // חזרה לסיסמה הזמנית אם נשכחה
  if (!await one("SELECT 1 x FROM meta WHERE k='seed1'")) { // השיעורים הקיימים בסטודיו – נטענים פעם אחת בלבד
    for (const [w, t] of [[1,'10:00'],[1,'20:00'],[1,'21:00'],[3,'10:00'],[3,'19:00'],[3,'20:00'],[3,'21:00']])
      await q('INSERT INTO classes(weekday,"time") VALUES($1,$2) ON CONFLICT DO NOTHING', [w, t]);
    await q("INSERT INTO meta VALUES('seed1','1') ON CONFLICT DO NOTHING");
  }
  for (const m of await q("SELECT id,name,phone FROM members WHERE username IS NULL AND phone IS NOT NULL ORDER BY id")) { // מנויות שעוד לא הפעילו חשבון: שם משתמש = השם, סיסמה = הטלפון
    const c = await defaultCreds(m.name, m.phone); if (c) await q('UPDATE members SET username=$1, pw=$2, default_pw=1 WHERE id=$3', [c.username, c.pw, m.id]);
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
const normUser = u => String(u || '').trim().replace(/\s+/g, ' ').toLowerCase();
const phoneDigits = p => { let d = String(p || '').replace(/\D/g, ''); if (d.startsWith('972')) d = '0' + d.slice(3); return d; }; // 0521234567 גם כשהוקלד +972 52...
async function defaultCreds(name, phone, x, selfId = 0) { // כניסה ראשונה: שם משתמש = השם המלא, סיסמה = מספר הטלפון (עד שהמנויה תחליף)
  if (phoneDigits(phone).length < 9) return null;
  const base = normUser(name).slice(0, 60); let u = base;
  for (let i = 2; await one('SELECT 1 x FROM members WHERE username=$1 AND id<>$2', [u, selfId], x); i++) u = base + ' ' + i;
  return { username: u, pw: hashPw(phoneDigits(phone)) };
}
const checkCreds = (u, p) => { if (!/^[a-z0-9_.\- א-ת]{3,40}$/.test(u)) throw new E('שם משתמש: 3–40 תווים (אותיות, ספרות, רווח, נקודה, מקף או קו תחתון)');
  if (String(p || '').length < 6 || p.length > 100) throw new E('הסיסמה חייבת להכיל לפחות 6 תווים'); };
const hashPw = p => { const s = crypto.randomBytes(16); return s.toString('hex') + ':' + crypto.scryptSync(p, s, 64).toString('hex'); };
const checkPw = (p, st) => { if (!st) return false; const [s, hx] = st.split(':');
  return crypto.timingSafeEqual(crypto.scryptSync(String(p), Buffer.from(s, 'hex'), 64), Buffer.from(hx, 'hex')); };
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const wd = d => new Date(d + 'T00:00:00Z').getUTCDay();
const validDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d));
const validTime = t => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
const sessionDates = (c, from, n) => { const f = addDays(from, (c.weekday - wd(from) + 7) % 7); return Array.from({ length: n }, (_, i) => addDays(f, 7 * i)); };
function futureStart(c) { let from = today(); for (;;) { const d = sessionDates(c, from, 1)[0]; if (epoch(d, c.time) > Date.now() + 2 * 3600e3) return d; from = addDays(d, 1); } }
const hhmm = rules.hhmm, cancelDeadline = rules.cancelDeadline, cancelMsg = rules.cancelMsg, addMonths = rules.addMonths, payStatus = m => rules.payStatus(m, today());
const CLS = 'SELECT c.*,t.name AS type FROM classes c LEFT JOIN types t ON t.id=c.type_id';
const getClass = (id, x) => one(CLS + ' WHERE c.id=$1', [parseInt(id) || 0], x);
const MSEL = 'SELECT m.*,c.weekday,c."time",t.name AS type,c2.weekday AS weekday2,c2."time" AS time2,t2.name AS type2 FROM members m JOIN classes c ON c.id=m.class_id LEFT JOIN types t ON t.id=c.type_id LEFT JOIN classes c2 ON c2.id=m.class2_id LEFT JOIN types t2 ON t2.id=c2.type_id';
const getMember = (id, x) => one(MSEL + ' WHERE m.id=$1', [+id || 0], x);
async function counts(x) { // כמה רשומות בכל שיעור בכל תאריך (שאילתה אחת)
  const m = new Map(); for (const r of await q("SELECT class_id,\"date\",COUNT(*) n FROM bookings WHERE status='booked' AND \"date\">=$1 GROUP BY class_id,\"date\"", [addDays(today(), -1)], x)) m.set(r.class_id + '|' + r.date, r.n);
  return k => m.get(k) || 0;
}
const booked = async (x, c, d) => (await one("SELECT COUNT(*) n FROM bookings WHERE class_id=$1 AND \"date\"=$2 AND status='booked'", [c, d], x)).n;
const insB = (x, mid, cid, d, st, kind, status = 'booked') => q('INSERT INTO bookings(member_id,class_id,"date",starts_at,kind,status) VALUES($1,$2,$3,$4,$5,$6)', [mid, cid, d, st, kind, status], x);

async function addMember(x, f, list, n) { // list = [{cls,start}] – שיעור אחד או שניים בשבוע (בתוך tx)
  const plan = list.map(({ cls, start }) => ({ cls, dates: sessionDates(cls, start, n) }));
  for (const p of plan) for (const d of p.dates) if (d >= today() && await booked(x, p.cls.id, d) >= CAP) throw new E(`החוג מלא בתאריך ${d.split('-').reverse().join('/')}`, 409);
  const all = plan.flatMap(p => p.dates).sort(), pending = f.approved === 0;
  const r = await one('INSERT INTO members(name,phone,username,pw,default_pw,class_id,class2_id,source,paid,approved,sub_start,sub_end,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id',
    [f.name, f.phone || null, f.username || null, f.pw || null, f.pw ? 1 : 0, plan[0].cls.id, plan[1] ? plan[1].cls.id : null, f.source, f.paid ? 1 : 0, pending ? 0 : 1, all[0], all[all.length - 1], Date.now()], x);
  for (const p of plan) for (const d of p.dates) await insB(x, r.id, p.cls.id, d, epoch(d, p.cls.time), 'regular', pending ? 'pending' : 'booked');
  return r.id;
}
function memberData(m, bk) {
  const now = Date.now();
  bk = bk.map(b => ({ id: b.id, starts_at: b.starts_at, status: b.status, kind: b.kind, class_id: b.class_id, date: b.date, closed: !!b.closed, attended: b.attended, type: b.type, canCancel: b.status === 'booked' && now <= cancelDeadline(b) }));
  const cancelled = bk.filter(b => b.kind === 'regular' && b.status === 'cancelled').length;
  const usedMk = bk.filter(b => b.kind === 'makeup' && b.status !== 'cancelled').length;
  return { id: m.id, name: m.name, phone: m.phone, username: m.username, source: m.source, paid: !!m.paid, paid3: !!m.paid3, pay3Due: m.pay3_due, payStatus: payStatus(m), weekday: m.weekday, time: m.time, type: m.type, weekday2: m.weekday2, time2: m.time2, type2: m.type2, approved: m.approved !== 0,
    subStart: m.sub_start, subEnd: m.sub_end, renewedAt: m.renewed_at,
    remaining: bk.filter(b => b.status === 'booked' && b.starts_at > now).length,
    done: bk.filter(b => b.status === 'booked' && b.starts_at <= now).length,
    credits: Math.max(0, cancelled - usedMk),
    next: (bk.find(b => b.status === 'booked' && b.starts_at > now) || {}).starts_at || null, bookings: bk };
}
const myBookings = (id, x) => q('SELECT b.id,b.starts_at,b.status,b.kind,b.class_id,b."date",b.attended,t.name AS type,(cl.class_id IS NOT NULL) AS closed FROM bookings b LEFT JOIN classes c ON c.id=b.class_id LEFT JOIN types t ON t.id=c.type_id LEFT JOIN closures cl ON cl.class_id=b.class_id AND cl."date"=b."date" WHERE b.member_id=$1 ORDER BY b.starts_at', [id], x);
async function bookExtra(x, m, cls, date) { // שיעור השלמה (בתוך tx)
  if (!cls || !validDate(date) || wd(date) !== cls.weekday) throw new E('השיעור לא קיים');
  if (epoch(date, cls.time) < Date.now() + 3600e3) throw new E('אי אפשר להירשם לשיעור שמתחיל בקרוב או שכבר עבר');
  if (await one('SELECT 1 x FROM closures WHERE class_id=$1 AND "date"=$2', [cls.id, date], x)) throw new E('האימון הזה בוטל על ידי הסטודיו');
  if (await booked(x, cls.id, date) >= CAP) throw new E('השיעור מלא', 409);
  if (await one("SELECT 1 x FROM bookings WHERE member_id=$1 AND class_id=$2 AND \"date\"=$3 AND status='booked'", [m.id, cls.id, date], x)) throw new E('את כבר רשומה לשיעור הזה', 409);
  await insB(x, m.id, cls.id, date, epoch(date, cls.time), 'makeup');
}

async function promote(x, classId, date) { // מקום התפנה: הראשונה ברשימת ההמתנה (שיש לה זכות השלמה) נכנסת
  const cls = await getClass(classId, x);
  if (!cls || await one('SELECT 1 x FROM closures WHERE class_id=$1 AND "date"=$2', [classId, date], x)) return;
  while (await booked(x, classId, date) < CAP) {
    const w = await one('SELECT * FROM waitlist WHERE class_id=$1 AND "date"=$2 ORDER BY id LIMIT 1', [classId, date], x);
    if (!w) return;
    await q('DELETE FROM waitlist WHERE id=$1', [w.id], x);
    const m = await getMember(w.member_id, x);
    if (m && memberData(m, await myBookings(m.id, x)).credits >= 1 && epoch(date, cls.time) > Date.now() + 3600e3) await insB(x, m.id, classId, date, epoch(date, cls.time), 'makeup');
  }
}

// ---------- מיילים ותזכורות ----------
const MOCK = process.env.MAIL_MOCK === '1' && process.env.NODE_ENV !== 'production', outbox = []; // MOCK: לבדיקות בלבד, לא שולח באמת
const MAIL_OK = () => MOCK || !!(process.env.BREVO_API_KEY && process.env.MAIL_FROM);
async function sendMail(to, subject, html) { // Brevo דרך HTTPS (ב-Render החינמי פורטי SMTP חסומים)
  if (MOCK) { outbox.push({ to, subject, html }); return; }
  const r = await fetch('https://api.brevo.com/v3/smtp/email', { method: 'POST', headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ sender: { name: process.env.MAIL_FROM_NAME || 'Studio Rina', email: process.env.MAIL_FROM }, to: [{ email: to }], subject, htmlContent: html }) });
  if (!r.ok) throw new Error('mail ' + r.status + ' ' + (await r.text()).slice(0, 200));
}
const fmtIL = ms => new Date(ms).toLocaleString('he-IL', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
const escH = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mailHtml = body => `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:16px;color:#4a3a5c;max-width:480px">${body}<p style="color:#8b7d9c;font-size:13px">Studio Rina · אפשר לשנות או לבטל את התזכורות בהגדרות באתר.</p></div>`;
let remindBusy = false;
async function runReminders() { // שולח תזכורת פעם אחת לכל אימון, לפי מספר השעות שכל מתאמנת בחרה
  if (!MAIL_OK() || remindBusy) return 0; remindBusy = true; let n = 0;
  try {
    const rows = await q(`SELECT b.id,b.starts_at,m.name,m.email,t.name AS type FROM bookings b JOIN members m ON m.id=b.member_id JOIN classes c ON c.id=b.class_id LEFT JOIN types t ON t.id=c.type_id
      WHERE b.status='booked' AND m.email IS NOT NULL AND m.remind_hours IS NOT NULL AND b.starts_at>$1 AND b.starts_at<=$1+m.remind_hours::bigint*3600000
      AND NOT EXISTS (SELECT 1 FROM reminders_sent r WHERE r.booking_id=b.id) ORDER BY b.starts_at LIMIT 40`, [Date.now()]);
    for (const r of rows) {
      if (!await one('INSERT INTO reminders_sent(booking_id,sent_at) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING booking_id', [r.id, Date.now()])) continue;
      try { await sendMail(r.email, 'תזכורת לאימון', mailHtml(`<h2>היי ${escH(r.name)} 💜</h2><p>תזכורת: האימון שלך${r.type ? ' (' + escH(r.type) + ')' : ''} מתחיל <b>${escH(fmtIL(r.starts_at))}</b>.</p><p>להתראות באולם!</p>`)); n++; }
      catch (e) { console.error('reminder failed:', e.message); await q('DELETE FROM reminders_sent WHERE booking_id=$1', [r.id]); }
    }
  } catch (e) { console.error('reminders:', e.message); } finally { remindBusy = false; }
  return n;
}
const testSent = new Map();

// ---------- app ----------
const attempts = new Map();
const limited = req => { const now = Date.now(), a = (attempts.get(req.ip) || []).filter(t => now - t < 15 * 60e3); attempts.set(req.ip, a); return a.length >= 10; };
const strike = req => attempts.get(req.ip).push(Date.now());
const guard = req => { if (limited(req)) throw new E('יותר מדי ניסיונות, נסי שוב מאוחר יותר', 429); };
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
const COOKIE = PROD ? '__Host-s' : 's'; // בייצור: עוגייה שנקשרת לדומיין המדויק, רק ב-HTTPS ובלי Domain
function cspFor(file) { // מדיניות תוכן: סקריפט רק אם הוא זהה בדיוק (hash) לסקריפט שבדף. אין eval ואין סקריפטים חיצוניים
  try {
    const html = fs.readFileSync(path.join(__dirname, 'public', file), 'utf8');
    const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => `'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'`);
    return `default-src 'self'; script-src ${hashes.join(' ') || "'none'"}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`;
  } catch { console.warn('לא נמצא public/' + file + ', מדיניות התוכן שלו לא הופעלה'); return ''; }
}
const CSP = cspFor('index.html'), CSP_SIGN = cspFor('sign.html');
app.use((req, res, next) => {
  if (PROD && req.path !== '/healthz' && req.get('x-forwarded-proto') === 'http') return res.redirect(301, 'https://' + req.get('host') + req.originalUrl);
  const h = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(self)' };
  const csp = req.path === '/sign' || req.path === '/sign.html' ? CSP_SIGN : CSP; if (csp) h['Content-Security-Policy'] = csp;
  if (PROD) h['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  res.set(h); if (req.path.startsWith('/api')) res.set('Cache-Control', 'no-store'); next();
});
const hits = new Map(); // הגבלת קצב כללית לכל כתובת IP
setInterval(() => { const t = Date.now() - 60e3; for (const [k, v] of hits) { while (v.length && v[0] < t) v.shift(); if (!v.length) hits.delete(k); } }, 30e3).unref();
app.use('/api', (req, res, next) => {
  if (process.env.NODE_ENV !== 'test') { const v = hits.get(req.ip) || []; hits.set(req.ip, v); v.push(Date.now());
    if (v.filter(t => t > Date.now() - 60e3).length > (+process.env.API_LIMIT || 300)) return res.status(429).json({ error: 'יותר מדי בקשות, נסי שוב בעוד דקה' }); }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) { // הגנה מפני CSRF: בקשות שינוי רק מהאתר עצמו
    const o = req.get('origin'), site = req.get('sec-fetch-site');
    try { if ((o && new URL(o).host !== req.get('host')) || site === 'cross-site') return res.status(403).json({ error: 'הבקשה נדחתה' }); } catch { return res.status(403).json({ error: 'הבקשה נדחתה' }); }
  }
  next();
});
app.use(express.json({ limit: '10kb' }));
app.use(cookieParser());
app.use(express.static('public', { maxAge: '1h', setHeaders: (res, p) => { if (p.endsWith('.html') || p.endsWith('sign-sw.js') || p.endsWith('.webmanifest')) res.set('Cache-Control', 'no-cache'); } }));
app.get('/sign', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'public', 'sign.html')); }); // מסך חתימה לטאבלט, עובד גם בלי אינטרנט
app.get('/favicon.ico', (req, res) => { const f = ['favicon.png', 'logo.png'].map(n => path.join(__dirname, 'public', n)).find(fs.existsSync); f ? res.sendFile(f) : res.status(204).end(); });
const setSession = (res, p) => res.cookie(COOKIE, jwt.sign(p, SECRET, { algorithm: 'HS256', expiresIn: '12h' }), { httpOnly: true, sameSite: 'strict', secure: PROD, path: '/', maxAge: 12 * 3600e3 });
const auth = (role, allowMust) => (req, res, next) => { try { const p = jwt.verify(req.cookies[COOKIE], SECRET, { algorithms: ['HS256'] }); if (p.role !== role) throw 0;
  if (p.must && !allowMust) return res.status(403).json({ error: 'יש לבחור סיסמה חדשה', must: true });
  req.user = p; next(); } catch { res.status(401).json({ error: 'נדרשת התחברות' }); } };

// --- ציבורי ---
const isAdminReq = req => { try { return jwt.verify(req.cookies[COOKIE], SECRET, { algorithms: ['HS256'] }).role === 'admin'; } catch { return false; } };
app.get('/api/classes', h(async (req, res) => { // מספר מקומות פנויים רק למנהלת. למתאמנות רק "יש מקום" או "מלא"
  const cnt = await counts(), adm = isAdminReq(req);
  res.json((await q(CLS + ' ORDER BY c.weekday,c."time"')).map(c => {
    const ds = sessionDates(c, futureStart(c), SESSIONS);
    const free = Math.max(0, CAP - Math.max(...ds.map(d => cnt(c.id + '|' + d))));
    return { id: c.id, weekday: c.weekday, time: c.time, type: c.type, typeId: c.type_id, open: free > 0, ...(adm ? { free } : {}) };
  }));
}));
app.post('/api/login', h(async (req, res) => {
  guard(req);
  const m = await one('SELECT * FROM members WHERE username=$1', [normUser(req.body.username)]);
  const pw = m && m.default_pw ? phoneDigits(req.body.password) : req.body.password; // סיסמת ברירת המחדל היא הטלפון, גם אם הוקלד עם מקף
  if (!m || !checkPw(pw, m.pw)) { strike(req); throw new E('שם המשתמש או הסיסמה שגויים', 401); }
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
app.post('/api/logout', (req, res) => { res.clearCookie(COOKIE, { httpOnly: true, sameSite: 'strict', secure: PROD, path: '/' }); res.json({ ok: true }); });

// --- משתתפת ---
app.get('/api/me', auth('member'), h(async (req, res) => {
  const m = await getMember(req.user.id); if (!m) return res.status(401).json({ error: 'נדרשת התחברות' });
  const d = memberData(m, await myBookings(m.id)), cnt = await counts();
  d.bookings.forEach(b => { b.canRestore = !b.closed && b.status === 'cancelled' && b.starts_at > Date.now() + 3600e3 && d.credits >= 1 && cnt(b.class_id + '|' + b.date) < CAP; });
  d.waitlist = (await q('SELECT w.id,w.class_id,w."date",c."time" FROM waitlist w JOIN classes c ON c.id=w.class_id WHERE w.member_id=$1 ORDER BY w."date"', [m.id])).map(w => ({ ...w, starts_at: epoch(w.date, w.time) }));
  d.notes = await q('SELECT id,"date","time",text,kind,done FROM notes WHERE member_id=$1 ORDER BY "date","time" NULLS FIRST,id', [m.id]);
  Object.assign(d, { email: m.email, remindHours: m.remind_hours, mailEnabled: MAIL_OK(), canRenew: canRenew(m), renewedAt: m.renewed_at, classId: m.class_id, classId2: m.class2_id, username: m.username, defaultPw: !!m.default_pw });
  const seenIds = new Set((await q('SELECT announcement_id a FROM announcement_reads WHERE member_id=$1', [m.id])).map(r => r.a));
  d.announcements = (await q('SELECT id,text,created_at FROM announcements WHERE active=1 ORDER BY id DESC LIMIT 5')).map(a => ({ id: a.id, text: a.text, createdAt: a.created_at, seen: seenIds.has(a.id) }));
  const pr = await one("SELECT * FROM plan_requests WHERE member_id=$1 AND status='pending'", [m.id]); d.planRequest = pr ? { classId: pr.class_id, classId2: pr.class2_id, note: pr.note, createdAt: pr.created_at } : null;
  res.json({ ...d, cancelHours: CANCEL_H, morningCutoff: MORNING_CUTOFF });
}));
app.post('/api/cancel/:id', auth('member'), h(async (req, res) => {
  const out = await tx(async x => {
    const b = await one('SELECT * FROM bookings WHERE id=$1 AND member_id=$2', [parseInt(req.params.id) || 0, req.user.id], x);
    if (!b || b.status !== 'booked') throw new E('השיעור לא נמצא', 404);
    if (Date.now() > cancelDeadline(b)) throw new E(cancelMsg(b));
    await q("UPDATE bookings SET status='cancelled' WHERE id=$1", [b.id], x);
    await promote(x, b.class_id, b.date); // מי שברשימת המתנה נכנסת במקומה
    return { ok: true, last: await booked(x, b.class_id, b.date) === 0, starts_at: b.starts_at };
  });
  res.json(out);
}));
app.post('/api/restore/:id', auth('member'), h(async (req, res) => { // הפעלה מחדש של שיעור שבוטל, אם יש מקום
  await tx(async x => {
    const m = await getMember(req.user.id, x);
    const b = await one('SELECT * FROM bookings WHERE id=$1 AND member_id=$2', [parseInt(req.params.id) || 0, m.id], x);
    if (!b || b.status !== 'cancelled') throw new E('השיעור לא נמצא', 404);
    if (await one('SELECT 1 x FROM closures WHERE class_id=$1 AND "date"=$2', [b.class_id, b.date], x)) throw new E('האימון הזה בוטל על ידי הסטודיו');
    if (b.starts_at < Date.now() + 3600e3) throw new E('אי אפשר להפעיל מחדש שיעור שמתחיל בקרוב או שכבר עבר');
    if (memberData(m, await myBookings(m.id, x)).credits < 1) throw new E('כבר בחרת שיעור השלמה במקום. כדי להפעיל מחדש את השיעור הזה, בטלי קודם את שיעור ההשלמה');
    if (await booked(x, b.class_id, b.date) >= CAP) throw new E('השיעור כבר מלא, אפשר לבחור שיעור השלמה אחר', 409);
    if (await one("SELECT 1 x FROM bookings WHERE member_id=$1 AND class_id=$2 AND \"date\"=$3 AND status='booked'", [m.id, b.class_id, b.date], x)) throw new E('את כבר רשומה לשיעור הזה', 409);
    await q("UPDATE bookings SET status='booked' WHERE id=$1", [b.id], x);
  });
  res.json({ ok: true });
}));
app.get('/api/slots', auth('member'), h(async (req, res) => { // שיעורים להשלמה (גם מלאים, לרשימת המתנה)
  const m = await getMember(req.user.id), t = today(), last = addDays(t, 28), out = [], cnt = await counts();
  const keys = rows => new Set(rows.map(r => r.class_id + '|' + r.date));
  const mine = keys(await q("SELECT class_id,\"date\" FROM bookings WHERE member_id=$1 AND status='booked'", [m.id]));
  const closed = keys(await q('SELECT class_id,"date" FROM closures WHERE "date">=$1', [t]));
  const wl = keys(await q('SELECT class_id,"date" FROM waitlist WHERE member_id=$1', [m.id]));
  for (const c of await q(CLS))
    for (const d of sessionDates(c, t, 5)) {
      const k = c.id + '|' + d, st = epoch(d, c.time);
      if (d > last || st < Date.now() + 3600e3 || mine.has(k) || closed.has(k)) continue;
      out.push({ classId: c.id, date: d, time: c.time, type: c.type, starts_at: st, open: CAP - cnt(k) > 0, onList: wl.has(k) });
    }
  res.json(out.sort((a, b) => a.starts_at - b.starts_at));
}));
app.post('/api/waitlist', auth('member'), h(async (req, res) => {
  await tx(async x => {
    const m = await getMember(req.user.id, x), cls = await getClass(req.body.classId, x), date = req.body.date;
    if (!cls || !validDate(date) || wd(date) !== cls.weekday || epoch(date, cls.time) < Date.now() + 3600e3) throw new E('השיעור לא קיים');
    if (memberData(m, await myBookings(m.id, x)).credits < 1) throw new E('אין לך שיעורים להשלמה');
    if (await booked(x, cls.id, date) < CAP) throw new E('יש מקום פנוי בשיעור, אפשר להירשם ישירות');
    if (await one('SELECT 1 x FROM closures WHERE class_id=$1 AND "date"=$2', [cls.id, date], x)) throw new E('האימון הזה בוטל על ידי הסטודיו');
    await q('INSERT INTO waitlist(member_id,class_id,"date") VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [m.id, cls.id, date], x);
  });
  res.json({ ok: true });
}));
app.delete('/api/waitlist/:id', auth('member'), h(async (req, res) => { await q('DELETE FROM waitlist WHERE id=$1 AND member_id=$2', [parseInt(req.params.id) || 0, req.user.id]); res.json({ ok: true }); }));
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
  const ms = await q(MSEL + ' ORDER BY m.name');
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
  if (await one('SELECT 1 x FROM members WHERE class_id=$1 OR class2_id=$1', [id]) || await one('SELECT 1 x FROM bookings WHERE class_id=$1', [id])) throw new E('אי אפשר למחוק שיעור שיש בו משתתפות');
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
    const cls2 = req.body.classId2 ? await getClass(req.body.classId2, x) : null;
    if (req.body.classId2 && (!cls2 || cls2.id === cls.id)) throw new E('השיעור השני לא תקין');
    if (await one("SELECT 1 x FROM members WHERE name=$1 AND RIGHT(regexp_replace(COALESCE(phone,''),'\\D','','g'),9)=$2", [name, phoneKey(phone)], x)) throw new E('מנויה עם אותו שם וטלפון כבר קיימת', 409);
    const cr = await defaultCreds(name, phone, x);
    await addMember(x, { name, phone, source: 'admin', paid: 1, username: cr.username, pw: cr.pw }, [{ cls, start: req.body.startDate }, ...(cls2 ? [{ cls: cls2, start: req.body.startDate }] : [])], n);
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
app.post('/api/admin/cancel/:id', A, h(async (req, res) => {
  await tx(async x => {
    const b = await one("SELECT * FROM bookings WHERE id=$1 AND status='booked'", [parseInt(req.params.id) || 0], x);
    if (b) { await q("UPDATE bookings SET status='cancelled' WHERE id=$1", [b.id], x); await promote(x, b.class_id, b.date); }
  });
  res.json({ ok: true });
}));
app.post('/api/admin/members/:id/paid', A, h(async (req, res) => { await q('UPDATE members SET paid=1-paid WHERE id=$1', [parseInt(req.params.id) || 0]); res.json({ ok: true }); }));
app.delete('/api/admin/members/:id', A, h(async (req, res) => { await q('DELETE FROM members WHERE id=$1', [parseInt(req.params.id) || 0]); res.json({ ok: true }); }));

app.post('/api/admin/members/:id/approve', A, h(async (req, res) => { // אישור הרשמה עצמית
  await tx(async x => {
    const id = parseInt(req.params.id) || 0;
    await q("DELETE FROM bookings WHERE member_id=$1 AND status='pending' AND \"date\"<$2", [id, today()], x);
    for (const b of await q("SELECT * FROM bookings WHERE member_id=$1 AND status='pending'", [id], x))
      if (await booked(x, b.class_id, b.date) >= CAP) throw new E(`אי אפשר לאשר: אחד השיעורים מלא בתאריך ${b.date.split('-').reverse().join('/')}`, 409);
    await q("UPDATE bookings SET status='booked' WHERE member_id=$1 AND status='pending'", [id], x);
    await q('UPDATE members SET approved=1 WHERE id=$1', [id], x);
  });
  res.json({ ok: true });
}));
app.post('/api/admin/members/:id/reset', A, h(async (req, res) => { // חזרה לכניסה הראשונית: שם משתמש = השם, סיסמה = הטלפון
  const m = await getMember(parseInt(req.params.id) || 0); if (!m) throw new E('לא נמצאה', 404);
  const c = await defaultCreds(m.name, m.phone, undefined, m.id); if (!c) throw new E('אין מספר טלפון תקין למנויה');
  await q('UPDATE members SET username=$1, pw=$2, default_pw=1 WHERE id=$3', [c.username, c.pw, m.id]); res.json({ ok: true });
}));
async function renewMember(x, m, n) { // חידוש מנוי: עוד אימונים לכל שיעור קבוע, והסטטוס "לא שולם" עד שהמנהלת רושמת תשלום
  let end = m.sub_end;
  for (const cid of [m.class_id, m.class2_id].filter(Boolean)) {
    const cls = await getClass(cid, x), last = (await one("SELECT MAX(\"date\") d FROM bookings WHERE member_id=$1 AND class_id=$2 AND kind='regular'", [m.id, cid], x)).d;
    const dates = sessionDates(cls, last ? addDays(last, 1) : futureStart(cls), n);
    for (const d of dates) if (d >= today() && await booked(x, cid, d) >= CAP) throw new E(`החוג מלא בתאריך ${d.split('-').reverse().join('/')}`, 409);
    for (const d of dates) await insB(x, m.id, cid, d, epoch(d, cls.time), 'regular');
    if (dates[n - 1] > end) end = dates[n - 1];
  }
  const start = m.sub_end && m.sub_end >= today() ? addDays(m.sub_end, 1) : today();
  await q('UPDATE members SET sub_end=$1, paid=0, paid3=0, pay3_due=$3 WHERE id=$2', [end, m.id, addMonths(start, 2)], x);
}
app.post('/api/admin/members/:id/renew', A, h(async (req, res) => {
  const n = Math.min(Math.max(parseInt(req.body.sessions) || SESSIONS, 1), 30);
  await tx(async x => { const m = await getMember(req.params.id, x); if (!m) throw new E('לא נמצאה', 404); await renewMember(x, m, n); });
  res.json({ ok: true });
}));
const RENEW_DAYS = 21; // מותר להמשיך מנוי כשנשארו עד 21 יום לסיומו
const canRenew = m => m.approved !== 0 && !!m.sub_end && m.sub_end <= addDays(today(), RENEW_DAYS);
app.post('/api/renew', auth('member'), h(async (req, res) => { // המנויה ממשיכה את המנוי בעצמה, בלי אישור. את התשלום היא מעבירה למנהלת
  guard(req);
  await tx(async x => {
    const m = await getMember(req.user.id, x); if (!m) throw new E('לא נמצאה', 404);
    await q('SELECT pg_advisory_xact_lock($1)', [m.id], x);
    if (!canRenew(m)) throw new E('אפשר להמשיך את המנוי כשהוא מתקרב לסיומו');
    await renewMember(x, m, SESSIONS);
    await q('UPDATE members SET renewed_at=$1 WHERE id=$2', [Date.now(), m.id], x);
  });
  res.json({ ok: true });
}));
// ---- שינוי מנוי (למשל מפעם בשבוע לפעמיים): בקשה של המנויה, ואישור של המנהלת ----
const reqView = r => ({ id: r.id, memberId: r.member_id, name: r.name, classId: r.class_id, classId2: r.class2_id, note: r.note, createdAt: r.created_at });
app.post('/api/plan-request', auth('member'), h(async (req, res) => {
  guard(req);
  await tx(async x => {
    const m = await getMember(req.user.id, x); if (!m || m.approved === 0) throw new E('לא נמצאה', 404);
    const c1 = await getClass(req.body.classId, x), c2 = req.body.classId2 ? await getClass(req.body.classId2, x) : null;
    if (!c1 || (req.body.classId2 && (!c2 || c2.id === c1.id))) throw new E('נא לבחור שיעור תקין');
    const same = [m.class_id, m.class2_id].filter(Boolean).sort().join() === [c1.id, c2 && c2.id].filter(Boolean).sort().join();
    if (same) throw new E('זה כבר השיבוץ הנוכחי שלך');
    await q("UPDATE plan_requests SET status='cancelled', decided_at=$2 WHERE member_id=$1 AND status='pending'", [m.id, Date.now()], x);
    await q('INSERT INTO plan_requests(member_id,class_id,class2_id,note,created_at) VALUES($1,$2,$3,$4,$5)', [m.id, c1.id, c2 && c2.id, String(req.body.note || '').trim().slice(0, 300) || null, Date.now()], x);
  });
  res.json({ ok: true });
}));
app.delete('/api/plan-request', auth('member'), h(async (req, res) => { await q("UPDATE plan_requests SET status='cancelled', decided_at=$2 WHERE member_id=$1 AND status='pending'", [req.user.id, Date.now()]); res.json({ ok: true }); }));
app.get('/api/admin/requests', A, h(async (req, res) => res.json((await q("SELECT r.*,m.name FROM plan_requests r JOIN members m ON m.id=r.member_id WHERE r.status='pending' ORDER BY r.id")).map(reqView))));
app.post('/api/admin/requests/:id/approve', A, h(async (req, res) => { // מחילה את השינוי: מסירה אימונים עתידיים של שיעור שירד, ומוסיפה שיעור חדש עד סוף המנוי
  await tx(async x => {
    const r = await one("SELECT * FROM plan_requests WHERE id=$1 AND status='pending'", [parseInt(req.params.id) || 0], x); if (!r) throw new E('הבקשה לא נמצאה', 404);
    const m = await getMember(r.member_id, x), now = Date.now();
    const oldSet = [m.class_id, m.class2_id].filter(Boolean), newSet = [r.class_id, r.class2_id].filter(Boolean);
    const futureCnt = async cid => (await one("SELECT COUNT(*) n FROM bookings WHERE member_id=$1 AND class_id=$2 AND kind='regular' AND status='booked' AND starts_at>$3", [m.id, cid, now], x)).n;
    const n = Math.min(Math.max(...await Promise.all(oldSet.map(futureCnt)), 1), 30) || SESSIONS;
    let end = m.sub_end;
    for (const cid of oldSet.filter(c => !newSet.includes(c))) await q("DELETE FROM bookings WHERE member_id=$1 AND class_id=$2 AND kind='regular' AND status='booked' AND starts_at>$3", [m.id, cid, now], x);
    for (const cid of newSet.filter(c => !oldSet.includes(c))) {
      const cls = await getClass(cid, x), dates = sessionDates(cls, futureStart(cls), n);
      for (const d of dates) if (await booked(x, cid, d) >= CAP) throw new E(`השיעור החדש מלא בתאריך ${d.split('-').reverse().join('/')}`, 409);
      for (const d of dates) await insB(x, m.id, cid, d, epoch(d, cls.time), 'regular');
      if (dates[n - 1] > end) end = dates[n - 1];
    }
    await q('UPDATE members SET class_id=$1, class2_id=$2, sub_end=$3, paid=0 WHERE id=$4', [newSet[0], newSet[1] || null, end, m.id], x);
    await q("UPDATE plan_requests SET status='approved', decided_at=$2 WHERE id=$1", [r.id, now], x);
  });
  res.json({ ok: true });
}));
app.post('/api/admin/requests/:id/reject', A, h(async (req, res) => { await q("UPDATE plan_requests SET status='rejected', decided_at=$2 WHERE id=$1 AND status='pending'", [parseInt(req.params.id) || 0, Date.now()]); res.json({ ok: true }); }));
async function sessionsBetween(start, end) { // כל השיעורים בטווח תאריכים, עם הרשומות, ביטולי סטודיו ורשימת המתנה
  const rows = await q("SELECT b.id,b.class_id,b.\"date\",b.kind,b.attended,m.name FROM bookings b JOIN members m ON m.id=b.member_id WHERE b.status='booked' AND b.\"date\">=$1 AND b.\"date\"<=$2 ORDER BY m.name", [start, end]);
  const closed = new Set((await q('SELECT class_id,"date" FROM closures WHERE "date">=$1 AND "date"<=$2', [start, end])).map(r => r.class_id + '|' + r.date));
  const wl = await q('SELECT class_id,"date",COUNT(*) n FROM waitlist WHERE "date">=$1 AND "date"<=$2 GROUP BY class_id,"date"', [start, end]);
  const sessions = [];
  for (const c of await q(CLS)) for (let d = sessionDates(c, start, 1)[0]; d <= end; d = addDays(d, 7))
    sessions.push({ classId: c.id, date: d, time: c.time, type: c.type, starts_at: epoch(d, c.time), closed: closed.has(c.id + '|' + d), waiting: (wl.find(w => w.class_id === c.id && w.date === d) || {}).n || 0,
      people: rows.filter(r => r.class_id === c.id && r.date === d).map(r => ({ id: r.id, name: r.name, kind: r.kind, attended: r.attended })) });
  return sessions.sort((a, b) => a.starts_at - b.starts_at);
}
app.get('/api/admin/week', A, h(async (req, res) => { // לוח שבועי (ראשון עד שבת)
  let start = String(req.query.start || ''); if (!validDate(start)) start = today();
  start = addDays(start, -wd(start)); const end = addDays(start, 6);
  res.json({ start, end, sessions: await sessionsBetween(start, end) });
}));
app.get('/api/admin/month', A, h(async (req, res) => { // לוח חודשי: כל השיעורים בחודש (YYYY-MM) עם מספר הרשומות
  let m = String(req.query.month || ''); if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) m = today().slice(0, 7);
  const start = m + '-01', y = +m.slice(0, 4), mo = +m.slice(5), end = new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10);
  res.json({ month: m, start, end, max: 6, sessions: await sessionsBetween(start, end) });
}));
app.post('/api/admin/close', A, h(async (req, res) => { // ביטול אימון על ידי הסטודיו: כל הרשומות מקבלות זכות השלמה
  const cls = await getClass(req.body.classId), date = req.body.date;
  if (!cls || !validDate(date) || wd(date) !== cls.weekday) throw new E('השיעור לא קיים');
  let reg = [];
  await tx(async x => {
    reg = await q("SELECT m.id, m.email FROM bookings b JOIN members m ON m.id=b.member_id WHERE b.class_id=$1 AND b.\"date\"=$2 AND b.status='booked'", [cls.id, date], x);
    await q('INSERT INTO closures(class_id,"date") VALUES($1,$2) ON CONFLICT DO NOTHING', [cls.id, date], x);
    await q("UPDATE bookings SET status='cancelled' WHERE class_id=$1 AND \"date\"=$2 AND status='booked'", [cls.id, date], x);
    await q('DELETE FROM waitlist WHERE class_id=$1 AND "date"=$2', [cls.id, date], x);
  });
  res.json({ ok: true, registered: reg.length, withEmail: reg.filter(r => r.email).length, memberIds: reg.map(r => r.id) });
}));
app.post('/api/admin/reopen', A, h(async (req, res) => { await q('DELETE FROM closures WHERE class_id=$1 AND "date"=$2', [parseInt(req.body.classId) || 0, String(req.body.date)]); res.json({ ok: true }); }));
app.post('/api/admin/attendance', A, h(async (req, res) => {
  await q('UPDATE bookings SET attended=$1 WHERE id=$2', [req.body.attended ? 1 : null, parseInt(req.body.id) || 0]); res.json({ ok: true });
}));
app.get('/api/admin/export.csv', A, h(async (req, res) => {
  const ms = await q(MSEL + ' ORDER BY m.name'), bks = await q('SELECT id,member_id,starts_at,status,kind FROM bookings');
  const D = ['ראשון','שני','שלישי','רביעי','חמישי','שישי','שבת'];
  const cell = v => { v = String(v ?? ''); if (/^[=@]|^[+\-](?!\d)/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
  const rows = [['שם','טלפון','שיעור ראשון','שיעור שני','תחילת מנוי','סוף מנוי','אימונים שנותרו','בוצעו','להשלמה','שולם','סטטוס']];
  for (const m of ms) { const d = memberData(m, bks.filter(b => b.member_id === m.id));
    rows.push([m.name, m.phone, D[m.weekday] + ' ' + m.time, m.weekday2 != null ? D[m.weekday2] + ' ' + m.time2 : '', m.sub_start, m.sub_end, d.remaining, d.done, d.credits, ({ ok: 'שולם', unpaid: 'לא שולם', third_due: 'החודש השלישי לא שולם', third_later: 'שולמו חודשיים' })[payStatus(m)], m.approved === 0 ? 'ממתינה לאישור' : 'פעילה']); }
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="members.csv"' });
  res.send('\ufeff' + rows.map(r => r.map(cell).join(',')).join('\r\n'));
}));
app.post('/api/notes', auth('member'), h(async (req, res) => { // פתק אישי בלוח: תזכורת או משימה
  const text = String(req.body.text || '').trim().slice(0, 200), kind = 'reminder', date = req.body.date, time = req.body.time || null;
  if (!text) throw new E('נא לכתוב טקסט'); if (!validDate(date)) throw new E('תאריך לא תקין'); if (time && !validTime(time)) throw new E('שעה לא תקינה');
  if ((await one('SELECT COUNT(*) n FROM notes WHERE member_id=$1', [req.user.id])).n >= 300) throw new E('יש יותר מדי פתקים, נא למחוק ישנים');
  await q('INSERT INTO notes(member_id,"date","time",text,kind,created_at) VALUES($1,$2,$3,$4,$5,$6)', [req.user.id, date, time, text, kind, Date.now()]); res.json({ ok: true });
}));
app.delete('/api/notes/:id', auth('member'), h(async (req, res) => { await q('DELETE FROM notes WHERE id=$1 AND member_id=$2', [parseInt(req.params.id) || 0, req.user.id]); res.json({ ok: true }); }));
app.post('/api/settings', auth('member'), h(async (req, res) => { // מייל ושעות לפני האימון לתזכורת
  const email = String(req.body.email || '').trim().toLowerCase(), hours = parseInt(req.body.hours) || null;
  if (email && (email.length > 120 || !/^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(email))) throw new E('כתובת המייל לא תקינה');
  if (hours && ![1, 2, 3, 6, 12, 24].includes(hours)) throw new E('בחירה לא תקינה');
  if (hours && !email) throw new E('כדי לקבל תזכורת צריך להזין כתובת מייל');
  await q('UPDATE members SET email=$1, remind_hours=$2 WHERE id=$3', [email || null, email ? hours : null, req.user.id]); res.json({ ok: true });
}));
app.post('/api/settings/test', auth('member'), h(async (req, res) => {
  if (!MAIL_OK()) throw new E('שליחת המיילים עדיין לא הופעלה באתר. נא לפנות למנהלת', 503);
  const m = await getMember(req.user.id); if (!m.email) throw new E('נא לשמור קודם כתובת מייל');
  const now = Date.now(), t = (testSent.get(m.id) || []).filter(x => now - x < 3600e3);
  if (t.length >= 3) throw new E('נשלחו כמה מיילי בדיקה, נא לנסות שוב בעוד שעה', 429);
  testSent.set(m.id, [...t, now]);
  try { await sendMail(m.email, 'מייל בדיקה מהסטודיו', mailHtml(`<h2>היי ${escH(m.name)} 💜</h2><p>אם קיבלת את המייל הזה, התזכורות לאימונים יגיעו אלייך לכאן.</p>`)); }
  catch (e) { console.error(e.message); throw new E('השליחה נכשלה. נא לבדוק את כתובת המייל ולנסות שוב', 502); }
  res.json({ ok: true });
}));
app.get('/api/cron/remind', h(async (req, res) => { // כתובת לשירות תזמון חיצוני (מעירה גם את השרת החינמי)
  if (!process.env.CRON_KEY || !sameStr(req.query.key, process.env.CRON_KEY)) throw new E('לא מורשה', 401);
  res.json({ sent: await runReminders() });
}));
if (MOCK) { // לבדיקות אוטומטיות בלבד (לא פעיל בייצור)
  app.get('/api/_test/outbox', (req, res) => res.json(outbox));
  app.post('/api/_test/run-reminders', h(async (req, res) => res.json({ sent: await runReminders() })));
}
app.post('/api/admin/members/:id/payment', A, h(async (req, res) => { // רישום תשלום (סכום בשקלים שלמים), ומה הוא מכסה: חודשיים ראשונים, החודש השלישי או הכול
  const amount = parseInt(req.body.amount), date = validDate(req.body.date) ? req.body.date : today();
  if (!(amount >= 1 && amount <= 100000)) throw new E('נא להזין סכום תקין בשקלים');
  await tx(async x => {
    const id = parseInt(req.params.id) || 0, m = await one('SELECT * FROM members WHERE id=$1', [id], x); if (!m) throw new E('לא נמצאה', 404);
    const covers = ['first', 'third', 'all'].includes(req.body.covers) ? req.body.covers : (!m.paid ? 'first' : !m.paid3 ? 'third' : 'first'), note = { first: 'חודשיים ראשונים', third: 'החודש השלישי', all: 'שלושת החודשים' }[covers];
    await q('INSERT INTO payments(member_id,amount,"date",created_at,note) VALUES($1,$2,$3,$4,$5)', [id, amount, date, Date.now(), note], x);
    if (covers === 'first' || covers === 'all') await q('UPDATE members SET paid=1 WHERE id=$1', [id], x);
    if (covers === 'third' || covers === 'all') await q('UPDATE members SET paid3=1 WHERE id=$1', [id], x);
  });
  res.json({ ok: true });
}));
app.get('/api/admin/payments', A, h(async (req, res) => { // הכנסות החודש, חודש שעבר ומתחילת השנה, ורשימת תשלומים אחרונים
  const t = today(), mon = t.slice(0, 7), prev = (() => { const d = new Date(mon + '-01T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); })();
  const sum = async pre => (await one('SELECT COALESCE(SUM(amount),0)::int s FROM payments WHERE "date" LIKE $1', [pre + '%'])).s;
  res.json({ thisMonth: await sum(mon), lastMonth: await sum(prev), year: await sum(t.slice(0, 4)),
    list: await q('SELECT p.id,p.member_id,p.amount,p."date",p.note,m.name FROM payments p JOIN members m ON m.id=p.member_id ORDER BY p."date" DESC,p.id DESC LIMIT 60') });
}));
app.delete('/api/admin/payments/:id', A, h(async (req, res) => { await q('DELETE FROM payments WHERE id=$1', [parseInt(req.params.id) || 0]); res.json({ ok: true }); }));
const changeCreds = h(async (req, res) => { // החלפת שם משתמש ו/או סיסמה על ידי המתאמנת (דורש את הסיסמה הנוכחית)
  guard(req);
  const m = await getMember(req.user.id), np = String(req.body.password || ''), nu = req.body.username == null ? m && m.username : normUser(req.body.username);
  const cur = m && m.default_pw ? phoneDigits(req.body.current) : req.body.current;
  if (!m || !checkPw(cur, m.pw)) { strike(req); throw new E('הסיסמה הנוכחית שגויה', 401); }
  if (!np && nu === m.username) throw new E('לא הוזן שינוי');
  if (np && (np.length < 6 || np.length > 100)) throw new E('הסיסמה החדשה חייבת להכיל לפחות 6 תווים');
  if (nu !== m.username) { if (!/^[a-z0-9_.\- א-ת]{3,40}$/.test(nu)) throw new E('שם משתמש: 3–40 תווים (אותיות, ספרות, רווח, נקודה, מקף או קו תחתון)');
    if (await one('SELECT 1 x FROM members WHERE username=$1 AND id<>$2', [nu, m.id])) throw new E('שם המשתמש הזה תפוס, נא לבחור אחר', 409); }
  await q('UPDATE members SET username=$1, pw=$2, default_pw=$3 WHERE id=$4', [nu, np ? hashPw(np) : m.pw, np ? 0 : m.default_pw, m.id]); res.json({ ok: true });
});
app.post('/api/credentials', auth('member'), changeCreds);
app.post('/api/password', auth('member'), changeCreds);
// ---- דף ראשי ציבורי: טקסט, מחירים ופרטי קשר שהמנהלת עורכת בעצמה ----
const SITE_DEFAULT = { tagline: 'חוגי ספורט ואימוני כושר בקבוצות קטנות', about: 'סטודיו לאימוני כושר וחוגי ספורט לנשים, בקבוצות קטנות של עד 6 מתאמנות. אווירה נעימה, ליווי אישי ושיעורים קבועים לאורך השבוע.', phone: '', address: '',
  prices: [
    { name: 'אימון אחד בשבוע', price: '180 ₪ לחודש', note: 'מנוי ל-3 חודשים', badge: '', features: ['שיעור קבוע אחד בשבוע', 'קבוצה קטנה של עד 6 מתאמנות', 'ביטול עד 12 שעות לפני (אימון בוקר: עד 21:00 בערב שלפני), עם זכות השלמה'] },
    { name: 'שני אימונים בשבוע', price: '320 ₪ לחודש', note: '160 ₪ לחודש לכל אימון שבועי', badge: '', features: ['שני שיעורים קבועים בשבוע', 'קבוצה קטנה של עד 6 מתאמנות', 'ביטול עד 12 שעות לפני (אימון בוקר: עד 21:00 בערב שלפני), עם זכות השלמה', 'מחיר מוזל לכל אימון'] },
    { name: 'שלושה אימונים בשבוע', price: '420 ₪ לחודש', note: '140 ₪ לחודש לכל אימון שבועי', badge: 'הכי משתלם', features: ['שלושה שיעורים קבועים בשבוע', 'קבוצה קטנה של עד 6 מתאמנות', 'ביטול עד 12 שעות לפני (אימון בוקר: עד 21:00 בערב שלפני), עם זכות השלמה', 'המחיר הנמוך ביותר לאימון'] }] };
async function siteContent() { const r = await one("SELECT v FROM meta WHERE k='site'"); let c = {}; try { c = JSON.parse(r.v); } catch {} return { ...SITE_DEFAULT, ...c }; }
app.get('/api/public', h(async (req, res) => { // בלי מספרי מקומות פנויים: זה מידע פנימי
  const cl = await q(CLS);
  res.json({ content: await siteContent(), classes: cl.map(c => ({ weekday: c.weekday, time: c.time, type: c.type })), types: [...new Set(cl.map(c => c.type).filter(Boolean))] });
}));
app.get('/api/admin/site', A, h(async (req, res) => res.json(await siteContent())));
app.post('/api/admin/site', A, h(async (req, res) => {
  const t = (v, n) => String(v == null ? '' : v).trim().slice(0, n), b = req.body;
  const phone = t(b.phone, 20); if (!/^[0-9+\-\s()]*$/.test(phone)) throw new E('מספר הטלפון יכול להכיל ספרות, רווח, מקף ו-+ בלבד');
  const lines = (Array.isArray(b.prices) ? [] : String(b.prices || '').split('\n')).map(l => l.trim()).filter(Boolean);
  if (lines.length > 8) throw new E('אפשר עד 8 מסלולים');
  const prices = lines.map(l => { const [rawName, price, note, feats] = l.split('|').map(x => (x || '').trim()); const m = /^(.*?)\s*\[(.+)\]$/.exec(rawName || ''), name = m ? m[1].trim() : rawName;
    if (!name) throw new E('בכל שורה נדרש שם מסלול, בפורמט: שם [תווית] | מחיר | הערה | יתרון ; יתרון');
    return { name: name.slice(0, 60), price: (price || '').slice(0, 40), note: (note || '').slice(0, 80), badge: m ? m[2].trim().slice(0, 24) : '', features: (feats || '').split(';').map(x => x.trim()).filter(Boolean).slice(0, 6).map(x => x.slice(0, 70)) }; });
  const c = { tagline: t(b.tagline, 100), about: t(b.about, 1200), phone, address: t(b.address, 120), prices };
  await q("INSERT INTO meta(k,v) VALUES('site',$1) ON CONFLICT(k) DO UPDATE SET v=EXCLUDED.v", [JSON.stringify(c)]);
  res.json({ ok: true });
}));
// ---- הודעות מהמנהלת לכל המתאמנות, ואפשרות לשלוח גם במייל ----
app.get('/api/admin/announcements', A, h(async (req, res) => {
  const list = await q('SELECT id,text,created_at,emailed FROM announcements WHERE active=1 ORDER BY id DESC LIMIT 30');
  const ms = await q("SELECT id,name,phone FROM members WHERE approved=1 ORDER BY name"), reads = await q('SELECT announcement_id a, member_id m FROM announcement_reads');
  res.json(list.map(a => { const seen = new Set(reads.filter(r => r.a === a.id).map(r => r.m));
    return { id: a.id, text: a.text, createdAt: a.created_at, emailed: a.emailed, total: ms.length, seenCount: ms.filter(m => seen.has(m.id)).length,
      seen: ms.filter(m => seen.has(m.id)).map(m => ({ name: m.name, phone: m.phone })), unseen: ms.filter(m => !seen.has(m.id)).map(m => ({ name: m.name, phone: m.phone })) }; }));
}));
app.post('/api/announcements/:id/seen', auth('member'), h(async (req, res) => { // המתאמנת מסמנת שראתה את ההודעה
  const id = parseInt(req.params.id) || 0; if (!await one('SELECT 1 x FROM announcements WHERE id=$1 AND active=1', [id])) throw new E('ההודעה לא נמצאה', 404);
  await q('INSERT INTO announcement_reads(announcement_id,member_id,seen_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [id, req.user.id, Date.now()]); res.json({ ok: true });
}));
app.post('/api/admin/announcements', A, h(async (req, res) => {
  const text = String(req.body.text || '').trim().slice(0, 1000); if (text.length < 2) throw new E('נא לכתוב את ההודעה');
  const wantMail = !!req.body.email; if (wantMail && !MAIL_OK()) throw new E('שליחת המיילים עדיין לא הופעלה באתר', 503);
  const ids = Array.isArray(req.body.memberIds) ? req.body.memberIds.map(Number).filter(Number.isInteger).slice(0, 200) : null; // למשל: רק הרשומות לאימון שבוטל
  const to = wantMail ? (ids ? await q("SELECT DISTINCT email FROM members WHERE email IS NOT NULL AND approved=1 AND id = ANY($1)", [ids]) : await q("SELECT DISTINCT email FROM members WHERE email IS NOT NULL AND approved=1")).map(r => r.email) : [];
  const a = await one('INSERT INTO announcements(text,created_at,emailed) VALUES($1,$2,$3) RETURNING id', [text, Date.now(), to.length]);
  if (to.length) (async () => { for (const e of to) { try { await sendMail(e, 'הודעה מ-Studio Rina', mailHtml(`<h3 style="margin:0 0 8px">הודעה מ-Studio Rina</h3><p style="white-space:pre-wrap">${escH(text)}</p>`)); } catch (err) { console.warn('announcement mail failed:', err.message); } } })();
  res.json({ ok: true, id: a.id, recipients: to.length });
}));
app.delete('/api/admin/announcements/:id', A, h(async (req, res) => { await q('UPDATE announcements SET active=0 WHERE id=$1', [parseInt(req.params.id) || 0]); res.json({ ok: true }); }));
app.get('/api/admin/status', A, h(async (req, res) => { // מצב שירות המיילים (לטאב ההגדרות)
  const r = await one('SELECT COUNT(*) FILTER (WHERE email IS NOT NULL AND remind_hours IS NOT NULL) AS withRemind, COUNT(*) FILTER (WHERE email IS NOT NULL) AS withEmail FROM members');
  const sent = await one('SELECT COUNT(*) FILTER (WHERE sent_at>$1) AS day, COUNT(*) AS total FROM reminders_sent', [Date.now() - 864e5]);
  res.json({ mailEnabled: MAIL_OK(), cronKey: !!process.env.CRON_KEY, withRemind: r.withremind, withEmail: r.withemail, sentDay: sent.day, sentTotal: sent.total });
}));
app.get('/healthz', (req, res) => res.send('ok'));
app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.status === 413 ? 'הבקשה גדולה מדי' : 'שגיאה' }));
init().then(() => app.listen(process.env.PORT || 3000, () => { console.log('running'); setInterval(() => runReminders().catch(() => {}), 5 * 60e3).unref(); })).catch(e => { console.error('DB init failed:', e.message); process.exit(1); });
