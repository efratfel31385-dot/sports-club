// כללי העסק בקבצים נקיים (בלי שרת ובלי מסד), כדי שאפשר יהיה לבדוק אותם בדיוק
const TZ = 'Asia/Jerusalem', CANCEL_H = 12, MORNING_BEFORE = '12:00', MORNING_CUTOFF = '21:00';
const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
function addMonths(d, n) { // תאריך אחרי n חודשים, ובסוף חודש קצר: היום האחרון בו
  const x = new Date(d + 'T00:00:00Z'), day = x.getUTCDate(); x.setUTCDate(1); x.setUTCMonth(x.getUTCMonth() + n);
  const last = new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0)).getUTCDate(); x.setUTCDate(Math.min(day, last)); return x.toISOString().slice(0, 10);
}
function epoch(date, time) { // שעון ישראל -> epoch
  const g = Date.parse(`${date}T${time}:00Z`);
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(g));
  const f = k => p.find(x => x.type === k).value;
  return g - (Date.parse(`${f('year')}-${f('month')}-${f('day')}T${f('hour')}:${f('minute')}:${f('second')}Z`) - g);
}
const hhmm = ms => new Date(ms).toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
const isMorning = ms => hhmm(ms) < MORNING_BEFORE;
const ilDate = ms => new Date(ms).toLocaleDateString('en-CA', { timeZone: TZ });
// לפי הנהלים: ביטול עד 12 שעות לפני האימון. אימון בוקר: עד 21:00 בערב שלפני (המוקדם מבין השניים, כדי שלא יהיה מקל מ-12 שעות)
function cancelDeadline(b) { // b: { starts_at (ms), date? ('YYYY-MM-DD' של האימון, ואם חסר: מחושב מהשעה) }
  let dl = b.starts_at - CANCEL_H * 3600e3;
  if (isMorning(b.starts_at)) dl = Math.min(dl, epoch(addDays(b.date || ilDate(b.starts_at), -1), MORNING_CUTOFF));
  return dl;
}
const cancelMsg = b => isMorning(b.starts_at) ? `אימון בוקר אפשר לבטל עד ${MORNING_CUTOFF} בערב שלפני האימון` : `אפשר לבטל עד ${CANCEL_H} שעות לפני השיעור`;
// לפי הנהלים: חודשיים משלמים בהתחלה, והחודש השלישי משלמים אחר כך (גם אם עוד לא מומשו כל האימונים)
function payStatus(m, todayStr) { // m: { paid, paid3, pay3_due }
  if (!m.paid) return 'unpaid';
  if (!m.paid3 && m.pay3_due) return todayStr >= m.pay3_due ? 'third_due' : 'third_later';
  return 'ok';
}
module.exports = { TZ, CANCEL_H, MORNING_BEFORE, MORNING_CUTOFF, addDays, addMonths, epoch, hhmm, isMorning, cancelDeadline, cancelMsg, payStatus };
