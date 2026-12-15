import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, addUser, addCampaign, addDonation, csrf, login, enableMfa } from './helpers.js';
import { ingestAuthenticatedMail } from '../src/bank.js';
import { queueMail, deliveryPlan } from '../src/notify-mail.js';

const bankEvent = (config, owner, donation, over = {}) => ({ fingerprint: crypto.randomUUID(), recipient: `${owner.notification_alias}@${config.notificationDomain}`, subject: 'Uznanie rachunku 96...0001 kwotą 50,00 PLN', body: `kwotą 50,00 PLN\nNadawca: JAN\nTytuł zlecenia: ${donation.code}\n`, date: new Date().toISOString(), ...over });

test('a confirmed donation e-mails its organizer only, without donor name or message, once', async () => {
  const { db, config, mailQueue, notifications } = setup();
  const owner = await addUser(db), other = await addUser(db), campaign = addCampaign(db, owner, { title: 'Dach dla Burka' });
  const donation = addDonation(db, campaign, { amount: 5000 });
  db.prepare("UPDATE donations SET name='Jan Kowalski',message='Dla Burka!' WHERE id=?").run(donation.id);
  const event = bankEvent(config, owner, donation);
  assert.equal(ingestAuthenticatedMail(db, config, event), 'matched');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM mail_outbox').get().n, 1); // written together with the confirmation
  await mailQueue.flush();
  assert.equal(notifications.length, 1);
  const [mail] = notifications;
  assert.equal(mail.to, owner.email); assert.notEqual(mail.to, other.email);
  assert.match(mail.subject, /^Nowa wpłata: 50 zł — BezReszty$/);
  assert.match(mail.text, /Dach dla Burka/); assert.match(mail.text, new RegExp(`${config.baseUrl}/panel`));
  assert.doesNotMatch(mail.text, /Kowalski|Burka!/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM mail_outbox').get().n, 0);
  // A duplicate bank mail and an unmatched transfer send nothing.
  assert.equal(ingestAuthenticatedMail(db, config, event), 'duplicate');
  assert.equal(ingestAuthenticatedMail(db, config, { ...event, fingerprint: crypto.randomUUID() }), 'quarantined');
  await mailQueue.flush(); assert.equal(notifications.length, 1);
  db.close();
});

test('a failed delivery is retried with back-off and then given up on', async () => {
  const { db, mailQueue, notifications } = setup();
  const owner = await addUser(db);
  queueMail(db, owner.id, { kind: 'donation', subject: 'Nowa wpłata', body: 'x', url: '/panel' });
  mailQueue.failNext = true; await mailQueue.flush();
  const row = db.prepare('SELECT attempts,next_attempt_at FROM mail_outbox').get();
  assert.equal(row.attempts, 1); assert.ok(row.next_attempt_at > Date.now() + 30000);
  await mailQueue.flush(); assert.equal(notifications.length, 0); // not due yet
  db.prepare('UPDATE mail_outbox SET next_attempt_at=0').run();
  await mailQueue.flush(); assert.equal(notifications.length, 1);
  assert.equal(deliveryPlan(false, 0).action, 'retry'); assert.equal(deliveryPlan(false, 5).action, 'remove'); assert.equal(deliveryPlan(true, 3).delivered, true);
  db.close();
});

test('nothing is queued for unverified addresses or users who switched e-mail notifications off', async () => {
  const { db, mailQueue, notifications } = setup();
  const quiet = await addUser(db), unverified = await addUser(db), normal = await addUser(db);
  db.prepare('UPDATE users SET notify_email=0 WHERE id=?').run(quiet.id);
  db.prepare('UPDATE users SET email_verified=0 WHERE id=?').run(unverified.id);
  for (const user of [quiet, unverified, normal]) queueMail(db, user.id, { kind: 'donation', subject: 'S', body: 'b', url: '/panel' });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM mail_outbox').get().n, 1);
  // Switching off after queueing also stops what is waiting.
  db.prepare('UPDATE users SET notify_email=0 WHERE id=?').run(normal.id);
  await mailQueue.flush(); assert.equal(notifications.length, 0); assert.equal(db.prepare('SELECT COUNT(*) n FROM mail_outbox').get().n, 0);
  db.close();
});

test('submitting a campaign e-mails operators; publishing it e-mails the organizer', async () => {
  const { app, db, mailQueue, notifications } = setup();
  const admin = enableMfa(db, await addUser(db, { role: 'admin' })), organizer = await addUser(db);
  const agent = request.agent(app), token = await login(agent, organizer);
  const form = { _csrf: token, title: 'Pomóżmy wspólnie naszej okolicy', summary: 'Przejrzysta testowa zbiórka dla naszej społeczności i wszystkich sąsiadów.', story: 'Wspólna historia testowa z jasno opisanym celem i budżetem. '.repeat(4), goal: '1000', category: 'spolecznosc', location: 'Radzymin', cover: 'community', deadline: '' };
  assert.equal((await agent.post('/panel/nowa-zbiorka').type('form').send({ ...form, action: 'draft' })).status, 302);
  await mailQueue.flush(); assert.equal(notifications.length, 0); // drafts are not for the operator
  assert.equal((await agent.post('/panel/nowa-zbiorka').type('form').send({ ...form, action: 'submit' })).status, 302);
  await mailQueue.flush();
  assert.deepEqual(notifications.map(m => [m.to, m.subject]), [[admin.email, 'Zbiórka czeka na akceptację — BezReszty']]);
  assert.match(notifications[0].text, /Pomóżmy wspólnie naszej okolicy/); assert.match(notifications[0].text, /\/admin/);
  notifications.length = 0;
  const adminAgent = request.agent(app), adminToken = await login(adminAgent, admin);
  const id = db.prepare("SELECT id FROM campaigns WHERE status='pending'").get().id;
  assert.equal((await adminAgent.post(`/admin/zbiorka/${id}`).type('form').send({ _csrf: adminToken, action: 'publish' })).status, 302);
  await mailQueue.flush();
  assert.deepEqual(notifications.map(m => [m.to, m.subject]), [[organizer.email, 'Twoja zbiórka jest opublikowana — BezReszty']]);
  db.close();
});

test('an organizer verification decision reaches the organizer', async () => {
  const { app, db, mailQueue, notifications } = setup();
  const admin = enableMfa(db, await addUser(db, { role: 'admin' })), organizer = await addUser(db, { verification_status: 'pending' });
  db.prepare('UPDATE users SET phone_identity_confirmed_at=? WHERE id=?').run(new Date().toISOString(), organizer.id);
  const agent = request.agent(app), token = await login(agent, admin);
  const response = await agent.post(`/admin/organizator/${organizer.id}`).type('form').send({ _csrf: token, action: 'reject', note: 'Dane rachunku nie zgadzają się.' });
  assert.equal(response.status, 302);
  await mailQueue.flush();
  assert.deepEqual(notifications.map(m => [m.to, m.subject]), [[organizer.email, 'Weryfikacja wymaga poprawy — BezReszty']]);
  db.close();
});

test('the panel switch turns e-mail notifications on and off, with CSRF', async () => {
  const { app, db } = setup();
  const user = await addUser(db), agent = request.agent(app), token = await login(agent, user);
  assert.match((await agent.get('/panel')).text, /Wyłącz powiadomienia e-mail/);
  assert.equal((await agent.post('/panel/powiadomienia-email').type('form').send({ enabled: '0' })).status, 403);
  assert.equal(db.prepare('SELECT notify_email FROM users WHERE id=?').get(user.id).notify_email, 1);
  assert.equal((await agent.post('/panel/powiadomienia-email').type('form').send({ _csrf: token, enabled: '0' })).status, 302);
  assert.equal(db.prepare('SELECT notify_email FROM users WHERE id=?').get(user.id).notify_email, 0);
  assert.match((await agent.get('/panel')).text, /Włącz powiadomienia e-mail/);
  await agent.post('/panel/powiadomienia-email').type('form').send({ _csrf: token, enabled: '1' });
  assert.equal(db.prepare('SELECT notify_email FROM users WHERE id=?').get(user.id).notify_email, 1);
  assert.equal((await request(app).post('/panel/powiadomienia-email').type('form').send({ enabled: '0' })).status, 403); // no session
  db.close();
});
