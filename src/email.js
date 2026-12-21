import nodemailer from 'nodemailer';
import { hash, token } from './domain.js';
import { renderMail } from './mail-template.js';

// One delivery path for every outgoing message: the ClassyCash relay when configured, else SMTP, else (outside production)
// the console. Throws when the message could not be handed over, so callers can retry.
export function createDeliver(config) {
  const transport = config.smtp ? nodemailer.createTransport(config.smtp) : null;
  return async function deliver({ to, toName, subject, text, html, idempotencyKey, devNote }) {
    if (config.mailRelayUrl && config.mailRelayKey) {
      const response = await fetch(config.mailRelayUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.mailRelayKey}`, 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({ idempotency_key: idempotencyKey, from_name: 'BezReszty', reply_to: config.operatorEmail, to, to_name: toName, subject, text, html }),
        signal: AbortSignal.timeout(15000), redirect: 'error',
      });
      if (response.status !== 202) throw new Error('MAIL_RELAY_REJECTED');
    } else if (transport) {
      await transport.sendMail({ from: config.mailFrom, to, subject, text, html });
    } else if (!config.production) {
      console.info(`[DEV MAIL] ${devNote || subject}`);
    } else { throw new Error('SMTP nie jest skonfigurowane.'); }
  };
}

export function createMailer(config, db, deliver = createDeliver(config)) {
  return async function sendToken(user, purpose) {
    const raw = token();
    db.prepare('DELETE FROM tokens WHERE user_id = ? AND purpose = ?').run(user.id, purpose);
    db.prepare('INSERT INTO tokens(hash, user_id, purpose, expires_at) VALUES (?, ?, ?, ?)').run(hash(raw), user.id, purpose, Date.now() + 60 * 60 * 1000);
    const route = purpose === 'verify' ? 'potwierdz-email' : 'nowe-haslo';
    const link = `${config.baseUrl}/${route}?token=${raw}`;
    const subject = purpose === 'verify' ? 'Potwierdź adres e-mail — BezReszty' : 'Ustaw nowe hasło — BezReszty';
    await deliver({
      to: user.email, toName: user.name, subject, idempotencyKey: `bezreszty-${purpose}-${raw}`, devNote: `${purpose}: ${link}`,
      html: renderMail({
        label: 'Twoje konto',
        title: purpose === 'verify' ? 'Potwierdź adres e-mail' : 'Ustaw nowe hasło',
        body: purpose === 'verify' ? 'Potwierdź adres e-mail, aby korzystać ze swojego konta w BezReszty.' : 'Kliknij przycisk, aby ustawić nowe hasło do swojego konta w BezReszty.',
        actionLabel: purpose === 'verify' ? 'Potwierdź adres e-mail' : 'Ustaw nowe hasło',
        actionUrl: link,
        note: 'Link jest ważny przez godzinę. Jeśli nie prosisz o tę wiadomość, zignoruj ją.',
        footer: 'Ta wiadomość dotyczy Twojego konta w BezReszty.',
      }),
      text: `${subject}\n\nOtwórz link (ważny godzinę):\n${link}\n\nJeśli nie prosisz o tę wiadomość, zignoruj ją.\nBezReszty`,
    });
  };
}
