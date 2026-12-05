import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup,addUser,addCampaign,addDonation,csrf,login,iban,enableMfa } from './helpers.js';
import { token,hash,notificationAddress } from '../src/domain.js';
import { ingestAuthenticatedMail } from '../src/bank.js';

test('public pages render, errors stay escaped and responses have protective headers',async()=>{
 const {app,db}=setup();const owner=await addUser(db);const campaign=addCampaign(db,owner);
 for(const route of ['/','/zbiorki','/zbiorki?q=Pomagamy','/zbiorki?kategoria=pomoc','/jak-to-dziala','/zasady','/prywatnosc','/kontakt','/logowanie','/rejestracja','/odzyskaj-haslo','/nowe-haslo?token=x',`/zbiorka/${campaign.slug}`]){
  const response=await request(app).get(route);assert.equal(response.status,200,route);assert.match(response.headers['content-security-policy'],/frame-ancestors 'none'/);assert.doesNotMatch(response.text,/<%/);
 }
 const xss=await request(app).get('/zbiorki').query({q:'<script>alert(1)</script>'});assert.doesNotMatch(xss.text,/<script>alert/);assert.match(xss.text,/&lt;script&gt;/);
 assert.equal((await request(app).get('/missing')).status,404);assert.equal((await request(app).get('/panel')).status,302);assert.equal((await request(app).get('/admin')).status,403);db.close();
});
test('registration requires CSRF and creates an unverified non-privileged organizer',async()=>{
 const {app,db,messages}=setup();const agent=request.agent(app);
 assert.equal((await agent.post('/rejestracja').type('form').send({email:'test@example.test'})).status,403);
 const _csrf=await csrf(agent,'/rejestracja');
 const result=await agent.post('/rejestracja').type('form').send({_csrf,email:'Nowy@example.test',name:'Nowy Organizator',password:'bezpieczne-haslo-123',accept:'on',role:'admin',email_verified:1});
 assert.equal(result.status,302);assert.equal(messages.length,1);
 const user=db.prepare('SELECT * FROM users').get();assert.equal(user.email_verified,0);assert.equal(user.role,'organizer');assert.equal(user.email,'nowy@example.test');assert.notEqual(user.password,'bezpieczne-haslo-123');
 const raw=token();db.prepare("INSERT INTO tokens(hash,user_id,purpose,expires_at) VALUES (?,?,'verify',?)").run(hash(raw),user.id,Date.now()+60000);
 assert.equal((await agent.get(`/potwierdz-email?token=${raw}`)).status,200);assert.equal(db.prepare('SELECT email_verified FROM users').get().email_verified,0);
 const signedCsrf=await csrf(agent,'/panel');assert.equal((await agent.post('/potwierdz-email').type('form').send({_csrf:signedCsrf,token:raw})).status,302);
 assert.equal(db.prepare('SELECT email_verified FROM users').get().email_verified,1);assert.equal((await agent.get(`/potwierdz-email?token=${raw}`)).status,400);db.close();
});
test('organizer access is isolated and verification cannot be self-approved',async()=>{
 const {app,db}=setup();const owner=await addUser(db),other=await addUser(db,{verification_status:'unsubmitted'}),campaign=addCampaign(db,owner);
 const agent=request.agent(app),_csrf=await login(agent,other);
 assert.equal((await agent.get(`/panel/zbiorki/${campaign.id}/edytuj`)).status,404);
 assert.equal((await agent.post(`/panel/zbiorki/${campaign.id}/edytuj`).type('form').send({_csrf})).status,404);
 assert.equal((await agent.post(`/admin/organizator/${other.id}`).type('form').send({_csrf,action:'verify',note:'Sprawdzono wszystkie dane.'})).status,403);
 const bank=await agent.post('/panel/weryfikacja').type('form').send({_csrf,name:other.name,phone:'600 000 000',iban,bankConsent:'on',verification_status:'verified'});
 assert.equal(bank.status,302);assert.equal(db.prepare('SELECT verification_status FROM users WHERE id=?').get(other.id).verification_status,'pending');
 assert.equal((await agent.get('/panel/weryfikacja')).status,200);assert.equal((await agent.get('/panel/nowa-zbiorka')).status,200);db.close();
});
test('bank test codes are generated on explicit start, persist on refresh and change on restart',async()=>{
 const {app,db,config}=setup();const owner=await addUser(db,{verification_status:'unsubmitted'}),agent=request.agent(app),_csrf=await login(agent,owner);
 const start=()=>agent.post('/panel/weryfikacja/test').type('form').send({_csrf});
 const read=()=>db.prepare('SELECT * FROM users WHERE id=?').get(owner.id);
 assert.equal((await start()).status,409);assert.equal(read().verification_code,null);
 assert.equal((await agent.post('/panel/weryfikacja').type('form').send({_csrf,name:owner.name,phone:owner.phone,iban,bankConsent:'on'})).status,302);
 assert.equal(read().verification_code,null);assert.equal(read().verification_started_at,null);
 assert.match((await agent.get('/panel/weryfikacja')).text,/Uruchom test/);assert.equal(read().verification_code,null);
 assert.equal((await agent.post('/panel/weryfikacja/test').type('form').send({})).status,403);
 assert.equal((await start()).status,302);const first=read();assert.match(first.verification_code,/^[A-F0-9]{4}$/);assert.ok(first.verification_started_at);
 const page=await agent.get('/panel/weryfikacja');assert.ok(page.text.includes(`data-copy="${first.verification_code}"`));assert.equal(read().verification_code,first.verification_code);assert.equal(read().verification_started_at,first.verification_started_at);
 assert.equal((await start()).status,302);const current=read();assert.notEqual(current.verification_code,first.verification_code);assert.match(current.verification_code,/^[A-F0-9]{4}$/);
 const event=code=>({fingerprint:crypto.randomUUID(),recipient:`${owner.notification_alias}@${config.notificationDomain}`,subject:'Uznanie rachunku 96...0001 kwotą 1,00 PLN',body:`kwotą 1,00 PLN\nNadawca: TEST\nTytuł zlecenia: ${code}\n`,date:new Date().toISOString()});
 assert.equal(ingestAuthenticatedMail(db,config,event(first.verification_code)),'quarantined');assert.equal(read().bank_notification_seen,0);
 assert.equal(ingestAuthenticatedMail(db,config,event(current.verification_code)),'verification');assert.equal(read().bank_notification_seen,1);assert.equal(read().verification_status,'pending');
 assert.equal((await start()).status,409);assert.match((await agent.get('/panel/weryfikacja')).text,/Powiadomienie testowe odebrane/);db.close();
});
test('bank test cannot start for unconfirmed email, demo or verified accounts; resubmission clears old codes',async()=>{
 for(const scenario of [{},{demo:true},{unconfirmed:true}]){
  const {app,db}=setup(scenario.demo?{demo:true}:{});const owner=await addUser(db,{verification_status:scenario.unconfirmed||scenario.demo?'pending':'verified'}),agent=request.agent(app),_csrf=await login(agent,owner);
  if(scenario.unconfirmed)db.prepare('UPDATE users SET email_verified=0 WHERE id=?').run(owner.id);
  db.prepare('UPDATE users SET bank_notification_seen=0 WHERE id=?').run(owner.id);
  assert.equal((await agent.post('/panel/weryfikacja/test').type('form').send({_csrf})).status,409);assert.equal(db.prepare('SELECT verification_code FROM users WHERE id=?').get(owner.id).verification_code,null);db.close();
 }
 const {app,db}=setup();const owner=await addUser(db,{verification_status:'rejected'}),agent=request.agent(app),_csrf=await login(agent,owner);
 db.prepare("UPDATE users SET verification_code='ABCD',verification_started_at=? WHERE id=?").run(new Date().toISOString(),owner.id);
 assert.equal((await agent.post('/panel/weryfikacja').type('form').send({_csrf,name:owner.name,phone:owner.phone,iban,bankConsent:'on'})).status,302);
 const updated=db.prepare('SELECT * FROM users WHERE id=?').get(owner.id);assert.equal(updated.verification_code,null);assert.equal(updated.verification_started_at,null);assert.equal(updated.bank_notification_seen,0);db.close();
});
test('verification polling is private, uncached, reflects incoming mail and never rotates the code',async()=>{
 const {app,db}=setup();
 assert.equal((await request(app).get('/api/weryfikacja/status')).status,401);
 const owner=await addUser(db,{verification_status:'pending'}),other=await addUser(db,{verification_status:'pending'});
 db.prepare("UPDATE users SET bank_notification_seen=0,verification_code='A7BC',verification_started_at=? WHERE id=?").run('2026-10-30T00:00:00.000Z',owner.id);
 const agent=request.agent(app);await login(agent,owner);
 const response=await agent.get('/api/weryfikacja/status');
 assert.match(response.headers['cache-control'],/no-store/);
 assert.deepEqual(response.body,{notificationSeen:false,status:'pending',startedAt:'2026-10-30T00:00:00.000Z',mobywatelExpiresAt:null});
 assert.equal(db.prepare('SELECT verification_code FROM users WHERE id=?').get(owner.id).verification_code,'A7BC');
 db.prepare('UPDATE users SET bank_notification_seen=1 WHERE id=?').run(owner.id);
 assert.equal((await agent.get('/api/weryfikacja/status')).body.notificationSeen,true);
 const otherAgent=request.agent(app);await login(otherAgent,other);
 assert.equal((await otherAgent.get('/api/weryfikacja/status')).body.startedAt,null);
 db.close();
});
test('publishing requires verified organizer and explicit operator review; editing removes publication',async()=>{
 const {app,db}=setup();const owner=await addUser(db),admin=await addUser(db,{role:'admin'});
 enableMfa(db,admin);
 const agent=request.agent(app),_csrf=await login(agent,owner);
 const body={_csrf,title:'Pomóżmy wspólnie naszej okolicy',summary:'Przejrzysta testowa zbiórka dla naszej społeczności i wszystkich sąsiadów.',story:'Wspólna historia testowa z jasno opisanym celem i budżetem. '.repeat(4),goal:'1000',category:'spolecznosc',location:'Radzymin',cover:'community',deadline:'',action:'submit'};
 assert.equal((await agent.post('/panel/nowa-zbiorka').type('form').send(body)).status,302);
 const campaign=db.prepare('SELECT * FROM campaigns').get();assert.equal(campaign.status,'pending');assert.equal((await request(app).get(`/zbiorka/${campaign.slug}`)).status,404);
 const operator=request.agent(app),adminCsrf=await login(operator,admin);assert.equal((await operator.get('/admin')).status,200);
 assert.equal((await operator.post(`/admin/zbiorka/${campaign.id}`).type('form').send({_csrf:adminCsrf,action:'publish'})).status,302);
 assert.equal((await request(app).get(`/zbiorka/${campaign.slug}`)).status,200);
 assert.equal((await agent.post(`/panel/zbiorki/${campaign.id}/edytuj`).type('form').send({...body,action:'draft'})).status,302);
 assert.equal(db.prepare('SELECT status FROM campaigns').get().status,'draft');db.close();
});
test('a verified organizer can add another active campaign on the same BLIK number', async t => {
  const { app, db, config } = setup();
  t.after(() => db.close());
  const owner = await addUser(db);
  const first = addCampaign(db, owner);
  const admin = enableMfa(db, await addUser(db, { role: 'admin' }));
  const organizer = request.agent(app);
  const organizerCsrf = await login(organizer, owner);
  const dashboard = await organizer.get('/panel');
  assert.match(dashboard.text, /href="\/panel\/nowa-zbiorka">Dodaj kolejną zbiórkę/);

  const title = 'Pomagamy wyposażyć świetlicę';
  await organizer.post('/panel/nowa-zbiorka').type('form').send({
    _csrf: organizerCsrf, title, action: 'submit', goal: '1000', category: 'spolecznosc',
    summary: 'Zbieramy środki na wyposażenie świetlicy dla dzieci.',
    story: 'Chcemy kupić stoły i krzesła do świetlicy, aby dzieci z naszej okolicy miały miejsce do nauki i zabawy po lekcjach.',
    location: 'Warszawa', cover: 'community',
  }).expect(302).expect('Location', '/panel?notice=submitted');
  const second = db.prepare('SELECT * FROM campaigns WHERE owner_id=? AND title=?').get(owner.id, title);
  assert.equal(second.status, 'pending');

  const operator = request.agent(app);
  const adminCsrf = await login(operator, admin);
  await operator.post(`/admin/zbiorka/${second.id}`).type('form').send({ _csrf: adminCsrf, action: 'publish' }).expect(302);

  const donor = request.agent(app);
  const donorCsrf = await csrf(donor, `/zbiorka/${first.slug}`);
  for (const campaign of [first, second]) {
    const response = await donor.post(`/zbiorka/${campaign.slug}/wesprzyj`).type('form').send({ _csrf: donorCsrf, amount: '50' }).expect(302);
    const payment = await donor.get(response.headers.location).expect(200);
    assert.ok(payment.text.includes(`data-copy="${owner.phone}"`));
  }

  const readDonation = db.prepare('SELECT * FROM donations WHERE campaign_id=?');
  const firstDonation = readDonation.get(first.id);
  const secondDonation = readDonation.get(second.id);
  assert.notEqual(firstDonation.code, secondDonation.code);

  const confirm = donation => ingestAuthenticatedMail(db, config, {
    fingerprint: crypto.randomUUID(), recipient: notificationAddress(owner, config),
    subject: 'Uznanie rachunku 96...0001 kwotą 50,00 PLN',
    body: `Uznanie kwotą 50,00 PLN\nNadawca: TEST\nTytuł zlecenia: ${donation.code}\n`,
    date: new Date().toISOString(),
  });
  assert.equal(confirm(secondDonation), 'matched');
  assert.equal(readDonation.get(first.id).status, 'pending');
  assert.equal(readDonation.get(second.id).status, 'confirmed');
  assert.equal(confirm(firstDonation), 'matched');
  assert.equal(readDonation.get(first.id).status, 'confirmed');
});
test('donation intent is pending; exact settlement is exclusively a bank-mail operation',async()=>{
 const {app,db}=setup();const owner=await addUser(db),campaign=addCampaign(db,owner),agent=request.agent(app);
 const _csrf=await csrf(agent,`/zbiorka/${campaign.slug}`);
 for(const amount of ['0','-1','10001','10.999','1e3'])assert.equal((await agent.post(`/zbiorka/${campaign.slug}/wesprzyj`).type('form').send({_csrf,amount})).status,422);
 const response=await agent.post(`/zbiorka/${campaign.slug}/wesprzyj`).type('form').send({_csrf,amount:'50.29',name:'<script>bad</script>',publishConsent:'on',status:'confirmed'});
 assert.equal(response.status,302);const donation=db.prepare('SELECT * FROM donations').get();assert.equal(donation.status,'pending');assert.equal(donation.amount,5029);
 assert.equal((await agent.get(response.headers.location)).status,200);
 assert.deepEqual((await agent.get(`/api/wplaty/${donation.id}`)).body,{status:'pending',amount:5029});
 assert.equal((await agent.post(`/api/wplaty/${donation.id}`).type('form').send({_csrf,status:'confirmed'})).status,404);
 db.prepare("UPDATE users SET verification_status='rejected' WHERE id=?").run(owner.id);
 assert.equal((await agent.post(`/zbiorka/${campaign.slug}/wesprzyj`).type('form').send({_csrf,amount:'50'})).status,409);
 assert.equal((await agent.get(`/api/wplaty/${donation.id}`)).status,404);db.close();
});
test('demo blocks real donation instructions and registrations',async()=>{
 const {app,db}=setup({demo:true});const owner=await addUser(db);const campaign=addCampaign(db,owner);const agent=request.agent(app);
 const _csrf=await csrf(agent,'/logowanie');
 assert.equal((await agent.post(`/zbiorka/${campaign.slug}/wesprzyj`).type('form').send({_csrf,amount:'50'})).status,409);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM donations').get().n,0);
 assert.equal((await agent.post('/rejestracja').type('form').send({_csrf,email:'demo@example.test'})).status,403);db.close();
});
test('password reset revokes all sessions and reset links cannot be reused',async()=>{
 const {app,db}=setup();const user=await addUser(db),agent=request.agent(app),_csrf=await login(agent,user);
 const raw=token();db.prepare("INSERT INTO tokens(hash,user_id,purpose,expires_at) VALUES (?,?,'reset',?)").run(hash(raw),user.id,Date.now()+60000);
 const response=await agent.post('/nowe-haslo').type('form').send({_csrf,token:raw,password:'nowe-dobre-haslo-123'});assert.equal(response.status,302);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions').get().n,0);assert.equal(db.prepare('SELECT COUNT(*) n FROM tokens').get().n,0);assert.equal((await agent.get('/panel')).status,302);db.close();
});
test('expired campaigns cannot accept new intents and archived pages remain readable',async()=>{
 const {app,db}=setup();const owner=await addUser(db),campaign=addCampaign(db,owner,{deadline:'2020-01-01'}),agent=request.agent(app);
 const response=await agent.get(`/zbiorka/${campaign.slug}`);assert.equal(response.status,200);assert.match(response.text,/nie przyjmuje teraz/);
 const _csrf=await csrf(agent,'/logowanie');assert.equal((await agent.post(`/zbiorka/${campaign.slug}/wesprzyj`).type('form').send({_csrf,amount:'50'})).status,409);db.close();
});

test('operator cannot approve without bank notification and suspension closes campaigns',async()=>{
 const {app,db}=setup();const admin=await addUser(db,{role:'admin'}),organizer=await addUser(db,{verification_status:'pending'});
 enableMfa(db,admin);
 db.prepare('UPDATE users SET bank_notification_seen=0 WHERE id=?').run(organizer.id);
 const agent=request.agent(app),_csrf=await login(agent,admin);
 assert.equal((await agent.post(`/admin/organizator/${organizer.id}`).type('form').send({_csrf,action:'verify',note:'Sprawdzono dane właściciela i numer BLIK.'})).status,409);
 db.prepare('UPDATE users SET bank_notification_seen=1 WHERE id=?').run(organizer.id);
 assert.equal((await agent.post(`/admin/organizator/${organizer.id}`).type('form').send({_csrf,action:'verify',note:'Sprawdzono dane właściciela i numer BLIK.'})).status,409);
 assert.equal((await agent.post(`/admin/organizator/${organizer.id}/potwierdzenie-telefoniczne`).type('form').send({_csrf})).status,302);
 assert.ok(db.prepare('SELECT phone_identity_confirmed_at v FROM users WHERE id=?').get(organizer.id).v);
 assert.match((await agent.get('/admin')).text,/weryfikator\.mobywatel\.gov\.pl\/verification-process/);
 assert.equal((await agent.post(`/admin/organizator/${organizer.id}`).type('form').send({_csrf,action:'verify',note:'Sprawdzono dane właściciela i numer BLIK.'})).status,302);
 const campaign=addCampaign(db,organizer);
 assert.equal((await agent.post(`/admin/organizator/${organizer.id}`).type('form').send({_csrf,action:'suspend',note:'Wstrzymano w celu wyjaśnienia rachunku.'})).status,302);
 assert.equal(db.prepare('SELECT status FROM campaigns WHERE id=?').get(campaign.id).status,'closed');
 assert.equal((await request(app).get(`/zbiorka/${campaign.slug}`)).status,404);db.close();
});
test('cross-origin forms and invalid UTF-8-length CSRF are rejected without a server error',async()=>{
 const {app,db}=setup();const agent=request.agent(app),_csrf=await csrf(agent);
 assert.equal((await agent.post('/logowanie').set('Origin','https://attacker.example').type('form').send({_csrf,email:'x@example.test',password:'x'})).status,403);
 assert.equal((await agent.post('/logowanie').type('form').send({_csrf:'ą'.repeat(64)})).status,403);db.close();
});
test('bank webhook requires fresh HMAC over exact raw bytes, persists rejection and exposes no CSRF bypass',async()=>{
 const {createHmac}=await import('node:crypto');
 const secret='a'.repeat(64),{app,db}=setup({bankWebhookSecret:secret});
 const raw='From: powiadomienia@alior.pl\r\nTo: alias@example.test\r\n\r\nSfałszowana treść';
 assert.equal((await request(app).post('/api/bank-mail').set('Content-Type','message/rfc822').send(raw)).status,401);
 const ts=String(Date.now()),sig=createHmac('sha256',secret).update(ts+'\n').update(raw).digest('hex');
 const response=await request(app).post('/api/bank-mail').set('Content-Type','message/rfc822').set('X-Bezreszty-Timestamp',ts).set('X-Bezreszty-Signature',sig).send(raw);
 assert.equal(response.status,204);assert.equal(db.prepare('SELECT status FROM bank_messages').get().status,'rejected');
 assert.equal(db.prepare('SELECT COUNT(*) n FROM donations').get().n,0);
 assert.equal((await request(app).post('/api/bank-mail').set('Content-Type','message/rfc822').set('X-Bezreszty-Timestamp',ts).set('X-Bezreszty-Signature',sig).send(raw+'zmiana')).status,401);db.close();
});
test('same-origin forms send a real Origin header, so the Origin check accepts them',async()=>{
 const {app,db,config}=setup();const agent=request.agent(app);
 const page=await agent.get('/rejestracja');
 // "no-referrer" makes browsers send "Origin: null" on same-origin POSTs, which the Origin check rejects
 assert.equal(page.headers['referrer-policy'],'same-origin');
 const _csrf=await csrf(agent,'/rejestracja');
 const result=await agent.post('/rejestracja').set('Origin',config.baseUrl).type('form').send({_csrf,email:'origin@example.test',name:'Organizator Origin',password:'bezpieczne-haslo-123',accept:'on'});
 assert.equal(result.status,302);db.close();
});
test('static assets are referenced with a content-hash version so deploys bust browser caches',async()=>{
 const {app,db}=setup();const page=await request(app).get('/');
 const css=page.text.match(/href="(\/assets\/style\.css\?v=[a-f0-9]{10})"/);assert.ok(css,'versioned stylesheet');
 assert.match(page.text,/src="\/brand\/mark\.svg\?v=[a-f0-9]{10}"/);
 assert.equal((await request(app).get(css[1])).status,200);db.close();
});

test('domain migration preserves paths and query strings and never replays an old-domain POST',async()=>{
 const {app,db}=setup({baseUrl:'https://bezreszty.org.pl',legacyDomains:['bezreszty.mleczki.pl','www.bezreszty.org.pl']});
 for(const host of ['bezreszty.mleczki.pl','www.bezreszty.org.pl']){
  const response=await request(app).get('/zbiorki?q=ogrod&kategoria=spolecznosc').set('Host',host);
  assert.equal(response.status,308);assert.equal(response.headers.location,'https://bezreszty.org.pl/zbiorki?q=ogrod&kategoria=spolecznosc');
 }
 assert.equal((await request(app).post('/logowanie').set('Host','bezreszty.mleczki.pl').send({password:'unused'})).status,409);
 assert.equal((await request(app).get('/healthz').set('Host','bezreszty.org.pl')).status,200);db.close();
});

test('operator shows an mObywatel QR code to the organizer for at most three minutes',async()=>{
 const {app,db}=setup();const admin=await addUser(db,{role:'admin'}),organizer=await addUser(db,{verification_status:'pending'});
 enableMfa(db,admin);
 const adminAgent=request.agent(app),adminCsrf=await login(adminAgent,admin);
 const orgAgent=request.agent(app);await login(orgAgent,organizer);
 const url=`/admin/organizator/${organizer.id}/kod-mobywatel`,now=Math.floor(Date.now()/1000);
 const payload=(from,until)=>`26;D;1;;;;;cc30a6d3-4445-4501-84b5-bce684d7115d;${from};${until};;0;8;;`;
 assert.match((await orgAgent.get('/panel')).text,/Czekamy na kod od operatora/);
 assert.equal((await adminAgent.post(url).type('form').send({_csrf:adminCsrf,code:''})).status,422);
 assert.equal((await adminAgent.post(url).type('form').send({_csrf:adminCsrf,code:payload(now-300,now-120)})).status,422);
 assert.equal((await adminAgent.post(url).type('form').send({_csrf:adminCsrf,code:payload(now,now+3600*24)})).status,302);
 assert.ok(db.prepare('SELECT mobywatel_code_expires_at e FROM users WHERE id=?').get(organizer.id).e<=Date.now()+180000);
 assert.equal((await adminAgent.post(url).type('form').send({_csrf:adminCsrf,code:payload(now,now+60),manualCode:'abc123'})).status,302);
 const expires=db.prepare('SELECT mobywatel_code_expires_at e FROM users WHERE id=?').get(organizer.id).e;assert.ok(expires<=(now+60)*1000);
 const page=await orgAgent.get('/panel');assert.match(page.text,/data:image\/png;base64/);assert.match(page.text,/ABC 123/);assert.match(page.text,/Zeskanuj kod QR/);assert.match(page.text,/Udostępnij dane/);
 assert.ok(!page.text.includes('cc30a6d3'));
 assert.match(page.text,/Kod do wpisania/);
 assert.equal((await adminAgent.post(url).type('form').send({_csrf:adminCsrf,manualCode:'12 34'})).status,422);
 assert.equal((await adminAgent.post(url).type('form').send({_csrf:adminCsrf,manualCode:'123 456'})).status,302);
 const manualOnly=(await orgAgent.get('/panel')).text;assert.match(manualOnly,/123 456/);assert.doesNotMatch(manualOnly,/data:image\/png/);
 const manualExpiry=db.prepare('SELECT mobywatel_code_expires_at e FROM users WHERE id=?').get(organizer.id).e;assert.ok(manualExpiry>Date.now()+170000&&manualExpiry<=Date.now()+180000);
 assert.equal((await adminAgent.post(url).type('form').send({_csrf:adminCsrf,code:payload(now,now+60),manualCode:'abc123'})).status,302);
 const status=(await orgAgent.get('/api/weryfikacja/status')).body;assert.equal(status.mobywatelExpiresAt,expires);
 assert.ok(!JSON.stringify(status).includes('cc30a6d3'));
 assert.ok(!db.prepare("SELECT note FROM audit WHERE action='organizer_mobywatel_code_shown' ORDER BY id DESC").get().note.includes('cc30a6d3'));
 db.prepare('UPDATE users SET mobywatel_code_expires_at=? WHERE id=?').run(Date.now()-1,organizer.id);
 assert.doesNotMatch((await orgAgent.get('/panel')).text,/ABC 123/);
 assert.equal(db.prepare('SELECT mobywatel_code c FROM users WHERE id=?').get(organizer.id).c,null);db.close();
});
