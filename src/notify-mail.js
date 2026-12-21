import { createDeliver } from './email.js';
import { renderMail } from './mail-template.js';

// E-mail notifications for organizers and operators (new donation, campaign or organizer awaiting a decision, decisions).
//
// Same shape as push (src/push.js): events write a row to `mail_outbox` inside the transaction that caused them, so a
// notification exists exactly when the change does, also when the change came from a script in another process. The
// server process delivers the outbox right after a request (`kick`) and on a timer, with back-off between attempts.
// Messages carry the amount and campaign title only: never the donor's name or message.

const OUTBOX_TTL_MS = 24 * 60 * 60 * 1000, MAX_ATTEMPTS = 6, BATCH = 20;
const clip = (value, length) => { const text = String(value); return text.length > length ? `${text.slice(0, length - 1)}…` : text; };

const insert = `INSERT INTO mail_outbox(user_id,kind,subject,body,url,created_at,next_attempt_at)
  SELECT u.id,?,?,?,?,?,? FROM users u WHERE u.email_verified=1 AND u.notify_email=1`;
function enqueue(db, where, params, { kind, subject, body, url }) {
  const current = Date.now();
  return db.prepare(`${insert} AND ${where}`).run(kind, clip(subject, 120), clip(body, 600), url, current, current, ...params).changes;
}
// Plain DB writes, safe inside a transaction. Only verified addresses that did not switch the notifications off are used.
export const queueMail = (db, userId, message) => enqueue(db, 'u.id=?', [userId], message);
export const queueAdminMail = (db, message) => enqueue(db, "u.role='admin'", [], message);

// queued → (retry with back-off)* → removed; ends at the first of: delivered, out of attempts, expired, or the user gone.
export function deliveryPlan(delivered, attempts) {
  if (delivered) return { action: 'remove', delivered: true };
  if (attempts + 1 < MAX_ATTEMPTS) return { action: 'retry', delayMs: Math.min(30 * 60000, 60000 * 2 ** attempts) };
  return { action: 'remove', delivered: false };
}

export function composeMail(config, row) {
  const text = `${row.body}\n\nOtwórz: ${config.baseUrl}${row.url}\n\n— — —\nTo powiadomienie z BezReszty. Wyłączysz je w panelu (${config.baseUrl}${row.url.startsWith('/admin') ? '/admin' : '/panel'}), przełącznikiem „Powiadomienia e-mail”.`;
  const html = renderMail({
    label: 'Powiadomienie', title: row.subject, body: row.body,
    actionLabel: 'Otwórz w BezReszty', actionUrl: `${config.baseUrl}${row.url}`,
    footer: 'To powiadomienie z BezReszty. Możesz je wyłączyć w panelu, przełącznikiem „Powiadomienia e-mail”.',
    footerUrl: `${config.baseUrl}${row.url.startsWith('/admin') ? '/admin' : '/panel'}`,
  });
  return { subject: `${row.subject} — BezReszty`, text, html };
}

export function createMailQueue(config, db, { deliver = createDeliver(config) } = {}) {
  const enabled = () => !config.demo;
  async function drain() {
    if (!enabled()) return;
    const current = Date.now();
    db.prepare('DELETE FROM mail_outbox WHERE created_at<?').run(current - OUTBOX_TTL_MS);
    const rows = db.prepare(`SELECT o.*,u.email,u.name FROM mail_outbox o JOIN users u ON u.id=o.user_id
      WHERE o.next_attempt_at<=? AND u.email_verified=1 AND u.notify_email=1 ORDER BY o.id LIMIT ?`).all(current, BATCH);
    for (const row of rows) {
      let ok = false;
      try {
        const { subject, text, html } = composeMail(config, row);
        await deliver({ to: row.email, toName: row.name, subject, text, html, idempotencyKey: `bezreszty-notify-${row.id}-${row.created_at}` });
        ok = true;
      } catch (error) { console.warn('Wysyłka powiadomienia e-mail nie powiodła się:', error.code || error.message); }
      const plan = deliveryPlan(ok, row.attempts);
      if (plan.action === 'retry') db.prepare('UPDATE mail_outbox SET attempts=attempts+1,next_attempt_at=? WHERE id=?').run(Date.now() + plan.delayMs, row.id);
      else db.prepare('DELETE FROM mail_outbox WHERE id=?').run(row.id);
    }
    // Rows of users who switched the notifications off (or lost their verified address) are dropped, not held back.
    db.prepare('DELETE FROM mail_outbox WHERE user_id IN (SELECT id FROM users WHERE email_verified=0 OR notify_email=0)').run();
  }
  let running = null, again = false;
  const flush = () => {
    if (running) { again = true; return running; }
    running = (async () => { try { do { again = false; await drain(); } while (again); } finally { running = null; } })();
    return running;
  };
  const kick = () => { setImmediate(() => flush().catch(error => console.error('Wysyłka powiadomień e-mail nie powiodła się:', error.code || error.name))); };
  return { enabled, flush, kick };
}
