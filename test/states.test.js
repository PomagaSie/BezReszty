import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, addUser, addCampaign, login, csrf, enableMfa } from './helpers.js';
import { campaign, organizer, donation, bankMessage, sqlList, acceptsDonations, verificationBlockers, canStartBankTest, BANK_OWNER_VISIBLE_REASONS, BANK_RETAINED, CAMPAIGN_PUBLIC, CAMPAIGN_LIVE, organizerDecisions } from '../src/states.js';
import { deliveryPlan } from '../src/push.js';

const checkValues = (db, table, column) => {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table).sql;
  return [...sql.match(new RegExp(`${column} TEXT[^,]*CHECK\\(${column} IN \\(([^)]*)\\)\\)`))[1].matchAll(/'([^']+)'/g)].map(match => match[1]);
};

test('the database CHECK constraints are generated from the state machines', () => {
  const { db } = setup();
  assert.deepEqual(checkValues(db, 'campaigns', 'status'), [...campaign.states]);
  assert.deepEqual(checkValues(db, 'users', 'verification_status'), [...organizer.states]);
  assert.deepEqual(checkValues(db, 'donations', 'status'), [...donation.states]);
  db.close();
});

test('state machines reject unknown moves and describe their neighbours', () => {
  assert.ok(campaign.can('pending', 'published'));
  assert.ok(!campaign.can('draft', 'published'), 'only the operator publishes, and only from pending');
  assert.ok(!campaign.can('closed', 'published') && !campaign.can('rejected', 'published'));
  assert.deepEqual(campaign.sources('published'), ['pending']);
  assert.ok(!campaign.sources('closed').includes('closed'));
  assert.throws(() => campaign.assert('draft', 'published'), /Illegal campaign transition draft → published/);
  assert.ok(organizer.can('unsubmitted', 'pending') && organizer.can('rejected', 'pending'));
  assert.ok(!organizer.can('pending', 'pending') && !organizer.can('verified', 'pending'), 'data are locked while pending or verified');
  assert.ok(!organizer.can('pending', 'unsubmitted') && !organizer.can('verified', 'verified'));
  assert.deepEqual(donation.targets('pending'), ['confirmed']);
  assert.deepEqual(donation.targets('confirmed'), []);
  assert.ok(!donation.can('confirmed', 'pending'), 'a confirmed donation never goes back');
  for (const reason of BANK_OWNER_VISIBLE_REASONS) assert.match(reason, /^[a-z_]+$/);
  assert.ok(BANK_RETAINED.every(status => bankMessage.is(status)));
  assert.ok(CAMPAIGN_PUBLIC.every(campaign.is) && CAMPAIGN_LIVE.every(campaign.is));
  assert.ok(Object.values(organizerDecisions).every(organizer.is));
  assert.equal(sqlList(["a'b", 'c']), "'a''b','c'");
});

test('donations are accepted only for published campaigns of verified organizers before their deadline', () => {
  const base = { status: 'published', verification_status: 'verified', deadline: null };
  assert.ok(acceptsDonations(base, '2026-11-08'));
  assert.ok(acceptsDonations({ ...base, deadline: '' }, '2026-11-08'));
  assert.ok(acceptsDonations({ ...base, deadline: '2026-11-08' }, '2026-11-08'), 'the deadline day itself is still open');
  assert.ok(!acceptsDonations({ ...base, deadline: '2026-11-07' }, '2026-11-08'));
  for (const status of campaign.states.filter(state => state !== 'published')) assert.ok(!acceptsDonations({ ...base, status }, '2026-11-08'), status);
  for (const verification_status of organizer.states.filter(state => state !== 'verified')) assert.ok(!acceptsDonations({ ...base, verification_status }, '2026-11-08'), verification_status);
});

test('verification blockers list exactly what is missing', () => {
  const ready = { verification_status: 'pending', email_verified: 1, phone: '600000000', iban: '1', bank_notification_seen: 1, phone_identity_confirmed_at: '2026-11-08' };
  assert.deepEqual(verificationBlockers(ready), []);
  assert.deepEqual(verificationBlockers({ ...ready, email_verified: 0 }), ['email']);
  assert.deepEqual(verificationBlockers({ ...ready, iban: null }), ['account']);
  assert.deepEqual(verificationBlockers({ ...ready, bank_notification_seen: 0, phone_identity_confirmed_at: null }), ['bankNotification', 'phoneConfirmation']);
  assert.deepEqual(verificationBlockers({ ...ready, verification_status: 'verified' }), ['pending']);
  assert.ok(!canStartBankTest(ready), 'the notification has already arrived');
  assert.ok(canStartBankTest({ ...ready, bank_notification_seen: 0 }));
  assert.ok(!canStartBankTest({ ...ready, bank_notification_seen: 0, email_verified: 0 }));
  assert.ok(!canStartBankTest({ ...ready, bank_notification_seen: 0, verification_status: 'rejected' }));
});

test('push delivery results map to one outcome each', () => {
  assert.deepEqual(deliveryPlan('ok', 0), { action: 'remove', delivered: true });
  assert.equal(deliveryPlan('gone', 0).action, 'forget');
  assert.deepEqual(deliveryPlan('drop', 0), { action: 'remove', delivered: false });
  assert.deepEqual([0, 1, 2, 3, 4].map(attempts => deliveryPlan('retry', attempts).action), ['retry', 'retry', 'retry', 'retry', 'remove'], 'the fifth failed attempt gives up');
  assert.deepEqual([0, 1, 2, 3].map(attempts => deliveryPlan('retry', attempts).delayMs), [30000, 60000, 120000, 240000]);
  assert.equal(deliveryPlan('retry', 3.9).delayMs <= 15 * 60000, true);
});

test('closing a campaign changes only open campaigns of the caller and is audited once', async () => {
  const { app, db } = setup();
  const owner = await addUser(db), other = await addUser(db);
  const own = addCampaign(db, owner, { status: 'published' }), foreign = addCampaign(db, other, { status: 'published' });
  const agent = request.agent(app); const token = await login(agent, owner);
  const close = id => agent.post(`/panel/zbiorki/${id}/zamknij`).type('form').send({ _csrf: token });
  const count = id => db.prepare("SELECT COUNT(*) n FROM audit WHERE action='campaign_closed' AND target_id=?").get(id).n;
  const status = id => db.prepare('SELECT status FROM campaigns WHERE id=?').get(id).status;
  assert.equal((await close(own.id)).status, 302);
  assert.equal(status(own.id), 'closed'); assert.equal(count(own.id), 1);
  const stamp = db.prepare('SELECT updated_at FROM campaigns WHERE id=?').get(own.id).updated_at;
  assert.equal((await close(own.id)).status, 302);
  assert.equal(count(own.id), 1, 'closing twice leaves no second audit entry');
  assert.equal(db.prepare('SELECT updated_at FROM campaigns WHERE id=?').get(own.id).updated_at, stamp);
  assert.equal((await close(foreign.id)).status, 302);
  assert.equal(status(foreign.id), 'published', "someone else's campaign is untouched");
  assert.equal(count(foreign.id), 0, "and nothing is audited for a campaign that isn't theirs");
  db.close();
});

test('the operator moves a campaign only from pending, and only once', async () => {
  const { app, db } = setup();
  const owner = await addUser(db), admin = await addUser(db, { role: 'admin' }); enableMfa(db, admin);
  const draft = addCampaign(db, owner, { status: 'draft' }), pending = addCampaign(db, owner, { status: 'pending' }), unverified = await addUser(db, { verification_status: 'pending' });
  const stuck = addCampaign(db, unverified, { status: 'pending' });
  const agent = request.agent(app); const token = await login(agent, admin);
  const decide = (id, action) => agent.post(`/admin/zbiorka/${id}`).type('form').send({ _csrf: token, action });
  const status = id => db.prepare('SELECT status FROM campaigns WHERE id=?').get(id).status;
  assert.equal((await decide(draft.id, 'publish')).status, 409); assert.equal(status(draft.id), 'draft');
  assert.equal((await decide(pending.id, 'delete')).status, 409); assert.equal((await decide(pending.id, '__proto__')).status, 409);
  assert.equal((await decide(stuck.id, 'publish')).status, 409, 'an unverified organizer cannot be published'); assert.equal(status(stuck.id), 'pending');
  assert.equal((await decide(pending.id, 'publish')).status, 302); assert.equal(status(pending.id), 'published');
  assert.equal((await decide(pending.id, 'reject')).status, 409, 'a published campaign is no longer awaiting a decision'); assert.equal(status(pending.id), 'published');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit WHERE target_id=? AND action='campaign_publish'").get(pending.id).n, 1);
  db.close();
});

test('suspending an organizer closes live campaigns, and approval names what is missing', async () => {
  const { app, db } = setup();
  const admin = await addUser(db, { role: 'admin' }); enableMfa(db, admin);
  const organizerRow = await addUser(db, { verification_status: 'pending' });
  db.prepare('UPDATE users SET bank_notification_seen=0 WHERE id=?').run(organizerRow.id);
  const live = addCampaign(db, organizerRow, { status: 'published' }), waiting = addCampaign(db, organizerRow, { status: 'pending' }), draft = addCampaign(db, organizerRow, { status: 'draft' });
  const agent = request.agent(app); const token = await login(agent, admin);
  const decide = action => agent.post(`/admin/organizator/${organizerRow.id}`).type('form').send({ _csrf: token, action, note: 'Notatka z weryfikacji organizatora.' });
  const incomplete = await decide('verify');
  assert.equal(incomplete.status, 409);
  assert.match(incomplete.text, /Brakuje:[^<]*powiadomienie z przelewu testowego/); assert.match(incomplete.text, /telefoniczne potwierdzenie/);
  assert.equal((await decide('explode')).status, 422); assert.equal((await decide('constructor')).status, 422);
  assert.equal((await decide('suspend')).status, 302);
  const status = id => db.prepare('SELECT status FROM campaigns WHERE id=?').get(id).status;
  assert.deepEqual([status(live.id), status(waiting.id), status(draft.id)], ['closed', 'closed', 'draft']);
  assert.equal(db.prepare('SELECT verification_status FROM users WHERE id=?').get(organizerRow.id).verification_status, 'rejected');
  assert.equal((await decide('verify')).status, 409, 'a rejected organizer must resubmit before approval');
  db.close();
});

test('organizer data are locked while pending or verified and open again after a rejection', async () => {
  const { app, db } = setup();
  const form = { name: 'Testowy Organizator', phone: '600000000', iban: '96249000000000000000000001', bankConsent: 'on' };
  const submit = async user => { const agent = request.agent(app); const token = await login(agent, user); return agent.post('/panel/weryfikacja').type('form').send({ _csrf: token, ...form }); };
  for (const [state, expected] of [['verified', 409], ['pending', 409], ['unsubmitted', 302], ['rejected', 302]]) {
    const user = await addUser(db, { verification_status: state });
    const response = await submit(user);
    assert.equal(response.status, expected, state);
    if (expected === 302) assert.equal(db.prepare('SELECT verification_status FROM users WHERE id=?').get(user.id).verification_status, 'pending');
  }
  db.close();
});
