import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeliver, createMailer } from '../src/email.js';
import { composeMail } from '../src/notify-mail.js';

const config = { baseUrl: 'https://example.test', operatorEmail: 'kontakt@example.test' };

test('account messages include styled HTML and the same working link in plain text', async () => {
  const messages = [];
  const db = { prepare: () => ({ run() {} }) };
  const send = createMailer(config, db, async message => messages.push(message));
  for (const purpose of ['verify', 'reset']) await send({ id: 1, email: 'user@example.test', name: 'Użytkownik' }, purpose);
  for (const [i, route] of ['potwierdz-email', 'nowe-haslo'].entries()) {
    const { html, text } = messages[i];
    const link = text.match(new RegExp(`https://example\\.test/${route}\\?token=[^\\s]+`))[0];
    assert.ok(html.includes(`href="${link}"`));
    assert.match(html, /Link jest ważny przez godzinę/);
    assert.match(html, /#176b4b/);
  }
});

test('notification HTML escapes user-controlled text and links to the right settings', () => {
  const message = composeMail(config, { subject: 'Zbiórka <ważna>', body: 'Pomoc dla <img src=x> & innych', url: '/admin?x=1&y=2' });
  assert.match(message.html, /Zbiórka &lt;ważna&gt;/);
  assert.match(message.html, /&lt;img src=x&gt; &amp; innych/);
  assert.doesNotMatch(message.html, /<img/);
  assert.match(message.html, /href="https:\/\/example\.test\/admin\?x=1&amp;y=2"/);
  assert.match(message.html, /href="https:\/\/example\.test\/admin"/);
  assert.match(message.text, /Pomoc dla <img src=x>/);
});

test('relay receives both HTML and plain-text alternatives', async () => {
  const originalFetch = globalThis.fetch;
  let payload;
  globalThis.fetch = async (_url, options) => { payload = JSON.parse(options.body); return { status: 202 }; };
  try {
    await createDeliver({ ...config, mailRelayUrl: 'https://relay.example.test', mailRelayKey: 'key' })({ to: 'user@example.test', subject: 'Test', text: 'Treść', html: '<p>Treść</p>', idempotencyKey: 'test' });
    assert.equal(payload.text, 'Treść');
    assert.equal(payload.html, '<p>Treść</p>');
  } finally { globalThis.fetch = originalFetch; }
});
