import { execFileSync } from 'node:child_process';
import { existsSync,readFileSync,writeFileSync,mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { ensureRedirectRule,redirectRule,REDIRECT_DESCRIPTION } from './lib/redirect-rule.mjs';
const root=resolve(import.meta.dirname,'..');
// Cloudflare half of the deployment (DNS, redirects, Email Routing, bank-mail Worker). The server half (release upload,
// docker compose, Cytrus check) is the Ansible playbook in deploy/ansible, which runs first.
const config=JSON.parse(readFileSync(resolve(root,process.argv[2] || 'deploy/production.json'),'utf8'));
for(const key of ['host','user','domain','zone','notificationDomain','worker'])if(!/^[A-Za-z0-9._-]+$/.test(config[key]))throw new Error('Nieprawidłowa konfiguracja: '+key);
for(const key of ['root','envFile'])if(!/^\/[A-Za-z0-9_./-]+$/.test(config[key]))throw new Error('Nieprawidłowa ścieżka: '+key);
// Cytrus' public IPv4 (the same value cargo.mleczki.pl uses for its proxied A record), supplied as the CYTRUS_IPV4 secret.
const cytrusIpv4=process.env.CYTRUS_IPV4 || '';
if(!/^(\d{1,3}\.){3}\d{1,3}$/.test(cytrusIpv4))throw new Error('Ustaw CYTRUS_IPV4 — adres IPv4 Cytrusa dla rekordu A.');
const workerDir=resolve(root,'email-worker');
const cfBin=resolve(workerDir,'node_modules/.bin/cf');
const run=(cmd,args,options={})=>execFileSync(cmd,args,{cwd:root,encoding:'utf8',stdio:options.capture?'pipe':'inherit',...options});
const cf=(args,capture=false)=>run(cfBin,args,{cwd:workerDir,capture,env:{...process.env,BEZRESZTY_DOMAIN:config.domain,BEZRESZTY_NOTIFICATION_DOMAIN:config.notificationDomain,BEZRESZTY_WORKER_NAME:config.worker}});
const json=args=>JSON.parse(cf(args,true));
const remote=script=>run('ssh',['-o','BatchMode=yes','-o','ConnectTimeout=15','-p',String(config.port),`${config.user}@${config.host}`,'python3','-'],{input:script,capture:true});
const q=JSON.stringify;
console.log('BezReszty: konfiguracja Cloudflare (DNS, przekierowania, Email Routing, Worker).');
// Secrets stay on the server and in a protected, short-lived file consumed by cf.
const secretResult=remote(`import pathlib,json\np=pathlib.Path(${q(config.envFile)})\nif not p.is_file(): raise SystemExit('Brak chronionego runtime.env na serwerze.')\nvalues=dict(line.split('=',1) for line in p.read_text().splitlines() if line and not line.startswith('#') and '=' in line)\ns=values.get('BANK_WEBHOOK_SECRET','')\nif len(s)<32: raise SystemExit('Brak BANK_WEBHOOK_SECRET w runtime.env.')\nprint(json.dumps({'BANK_WEBHOOK_SECRET':s}))\n`);
const workerSecrets=JSON.parse(secretResult);
const temp=mkdtempSync(join(tmpdir(),'bezreszty-deploy-'));
const secretsFile=join(temp,'worker-secrets.json');
writeFileSync(secretsFile,JSON.stringify(workerSecrets),{mode:0o600});
try {
 // Cytrus proxies the domain to [IPv6]:port on the server; Cloudflare only needs a proxied A record to Cytrus' IPv4.
 // The domain must already be added in the Cytrus panel for config.cytrus.port, otherwise the public /healthz check that ends the workflow fails.
 const oldTunnelTarget=config.migrateFromTunnelId?`${config.migrateFromTunnelId}.cfargotunnel.com`:null;
 const ensureCytrusRecord=hostname=>{
  if(!/^[a-z0-9.-]+$/.test(hostname))throw new Error('Nieprawidłowa domena.');
  const existing=json(['dns','records','list','-z',config.zone,'--name',hostname]).filter(record=>['A','AAAA','CNAME'].includes(record.type));
  const body=JSON.stringify({type:'A',name:hostname,content:cytrusIpv4,proxied:true,ttl:1,comment:'BezReszty — Cytrus'});
  if(!existing.length)cf(['dns','records','create','-z',config.zone,'--body',body]);
  else if(existing.length===1&&existing[0].type==='A'&&existing[0].content===cytrusIpv4)return;
  // Only the previous tunnel's CNAME is replaced; any other record is left untouched.
  else if(existing.length===1&&existing[0].type==='CNAME'&&oldTunnelTarget&&existing[0].content===oldTunnelTarget)cf(['dns','records','update',existing[0].id,'-z',config.zone,'--body',body]);
  else throw new Error(`${hostname} ma inny rekord DNS — nie nadpisano go.`);
 };
 ensureCytrusRecord(config.domain);
 // Hosts redirected to the main domain at the Cloudflare edge (e.g. www). They need only a proxied record: the redirect answers
 // before a request reaches Cytrus, so they are not registered there. Hosts in other zones (bezreszty.mleczki.pl) are done by hand.
 const redirectFrom=config.redirectFrom || [];
 for(const hostname of redirectFrom){
  if(!hostname.endsWith('.'+config.zone))throw new Error(`Przekierowanie ${hostname} musi leżeć w strefie ${config.zone}.`);
  ensureCytrusRecord(hostname);
 }
 if(redirectFrom.length){
  try{
   const outcome=ensureRedirectRule({cf,json,zone:config.zone,hosts:redirectFrom,domain:config.domain});
   if(outcome==='differs')console.log(`Uwaga: reguła „${REDIRECT_DESCRIPTION}” ma inne wyrażenie niż w konfiguracji — nie zmieniono jej.`);
  }catch(error){
   // Without the right token permissions the app is already deployed; report instead of failing after the DNS change.
   console.log(`::warning title=Przekierowania Cloudflare::Nie udało się dodać reguły (${String(error.message).split('\n')[0]}). Dodaj ręcznie Redirect Rule: ${redirectRule(redirectFrom,config.domain).expression} -> https://${config.domain} z zachowaniem ścieżki, 301.`);
  }
 }
 const routing=json(['email-routing','settings','get','-z',config.zone]);
 const configuredDomain=config.notificationDomain===config.zone ? routing.enabled : routing.subdomains?.some(domain=>domain.name===config.notificationDomain && domain.enabled);
 if(!configuredDomain)cf(['email-routing','enable','-z',config.zone,...(config.notificationDomain===config.zone ? [] : ['--name',config.notificationDomain])]);
 if(!routing.support_subaddress){
  if(config.enableSubaddressing && config.notificationDomain===config.zone)cf(['email-routing','settings','apply','-z',config.zone,'--support-subaddress']);
  else throw new Error('Email Routing wymaga support_subaddress=true. Ustaw je świadomie dla tej strefy przed wdrożeniem.');
 }
 if(existsSync(resolve(root,'deploy/mail-dns.json')))run(process.execPath,['scripts/sync-mail-dns.mjs']);
 console.log('Wdrożenie odseparowanego Workera bankowych powiadomień.');
 cf(['deploy','--secrets-file',secretsFile]);
 const rules=json(['email-routing','rules','list-account','-z',config.zone,'--per-page','100']);
 const address=`wplaty@${config.notificationDomain}`;
 const rule=rules.find(rule=>rule.matchers?.some(m=>m.type==='literal'&&m.value===address));
 if(!rule)cf(['email-routing','rules','create','-z',config.zone,'--name','BezReszty — powiadomienia bankowe','--matchers',JSON.stringify([{type:'literal',field:'to',value:address}]),'--actions',JSON.stringify([{type:'worker',value:[config.worker]}])]);
 else if(!rule.enabled||!rule.actions?.some(a=>a.type==='worker'&&a.value?.includes(config.worker)))throw new Error('Adres bankowych powiadomień ma inną regułę. Nie nadpisano jej.');
 console.log(`Cloudflare skonfigurowane dla https://${config.domain}`);
} finally { rmSync(temp,{recursive:true,force:true}); }
