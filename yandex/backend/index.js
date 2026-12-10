'use strict';
const crypto = require('node:crypto');

const MAX_BODY=16*1024, MAX_PLAYERS=5000, MAX_DROPS=200;
const PRUNE_AFTER_MS=3*24*60*60*1000, RATE_LIMIT=240;
const BURST=10e6, FIRST=30e6, REFILL=1e6, MAX_DROP_PRICE=2_000_000;
const CATEGORIES=new Set(['earned','ads','lost','wins','balance','rogue','daily','weekly','depth']);
const REF_TH=[500,5000,50000,500000,1200000], REF_RW=[500,5000,25000,250000,600000], REF_AGE=[0,5,30,60,120];
const TIERS=[['Ширпотреб','#8f9aa6'],['Обычный','#6fb1e0'],['Армейский','#4a7cff'],['Редкий','#9a68ff'],['Мистический','#d84fe0'],['Легендарный','#ff4d6a'],['Тайный','#ff8a3a'],['Золотой','#ffc83a'],['Космический','#37e0cf'],['Запредельный','#f2f6ff']];
const CAT=require('./catalog.json');
let dbPromise;
const ipHits=new Map(), newByIp=new Map(), dropHits=new Map();
let newGlobal=[];
const sha=v=>crypto.createHash('sha256').update(String(v)).digest('hex');
const pidOf=id=>sha('pid:'+id).slice(0,12);
const utcDay=()=>new Date().toISOString().slice(0,10);
function num(v,max=1e12){const n=Number(v);return Number.isFinite(n)?Math.max(0,Math.min(max,Math.floor(n))):0;}
function cleanText(v,fallback,max){const t=String(v==null?'':v).replace(/[<>\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202f]/g,'').replace(/\s+/g,' ').trim().slice(0,max);return t||fallback;}
function parseJson(v,fallback){try{return JSON.parse(v);}catch{return fallback;}}
function rowsOf(r){return Array.isArray(r)&&Array.isArray(r[0])?r[0]:[];}
function tag(sqlTag, text, ...values){const parts=text.split('?');if(parts.length!==values.length+1)throw new Error('SQL parameter mismatch');parts.raw=[...parts];return sqlTag(parts,...values);}
async function database(){
 if(!dbPromise){
  dbPromise=(async()=>{
   if(!process.env.YDB_CONNECTION_STRING)throw new Error('YDB_CONNECTION_STRING is not configured');
   const [{Driver},{query},{MetadataCredentialsProvider}]=await Promise.all([import('@ydbjs/core'),import('@ydbjs/query'),import('@ydbjs/auth/metadata')]);
   const driver=new Driver(process.env.YDB_CONNECTION_STRING,{credentialsProvider:new MetadataCredentialsProvider()});
   await driver.ready();const sql=query(driver);
   await tag(sql,'CREATE TABLE IF NOT EXISTS players (id Utf8, profile Utf8, PRIMARY KEY (id))');
   await tag(sql,'CREATE TABLE IF NOT EXISTS drops (id Utf8, payload Utf8, PRIMARY KEY (id))');
   await tag(sql,'CREATE TABLE IF NOT EXISTS referrals (id Utf8, payload Utf8, PRIMARY KEY (id))');
   return {driver,sql};
  })().catch(e=>{dbPromise=null;throw e;});
 }
 return dbPromise;
}
async function getPlayer(id){const {sql}=await database();const r=rowsOf(await tag(sql,'SELECT profile FROM players WHERE id = ?',id));return r.length?parseJson(r[0].profile,null):null;}
async function putPlayer(p){const {sql}=await database();await tag(sql,'UPSERT INTO players (id, profile) VALUES (?, ?)',p.id,JSON.stringify(p));}
async function getAllPlayers(){const {sql}=await database();return rowsOf(await tag(sql,'SELECT profile FROM players')).map(x=>parseJson(x.profile,null)).filter(Boolean);}
async function getReferral(id){const {sql}=await database();const r=rowsOf(await tag(sql,'SELECT payload FROM referrals WHERE id = ?',id));return r.length?parseJson(r[0].payload,null):null;}
async function putReferral(id,v){const {sql}=await database();await tag(sql,'UPSERT INTO referrals (id, payload) VALUES (?, ?)',id,JSON.stringify(v));}
async function getAllReferrals(){const {sql}=await database();return rowsOf(await tag(sql,'SELECT id, payload FROM referrals')).map(x=>({id:x.id,value:parseJson(x.payload,null)})).filter(x=>x.value);}
async function getAllDrops(){const {sql}=await database();return rowsOf(await tag(sql,'SELECT payload FROM drops')).map(x=>parseJson(x.payload,null)).filter(Boolean).sort((a,b)=>Number(b.createdAt)-Number(a.createdAt));}
async function putDrop(d){const {sql}=await database();await tag(sql,'UPSERT INTO drops (id, payload) VALUES (?, ?)',d.id,JSON.stringify(d));}
async function deleteDrop(id){const {sql}=await database();await tag(sql,'DELETE FROM drops WHERE id = ?',id);}

function clientIp(event){const h=event.headers||{},f=h['x-forwarded-for']||h['X-Forwarded-For']||'';return (String(f).split(',')[0].trim()||event.requestContext?.identity?.sourceIp||'unknown').slice(0,64);}
function rateLimited(event){const now=Date.now(),ip=clientIp(event);let x=ipHits.get(ip);if(!x||now-x.start>60000){x={start:now,count:0};ipHits.set(ip,x);}return ++x.count>RATE_LIMIT;}
function allowNewProfile(event){const now=Date.now(),ip=clientIp(event);newGlobal=newGlobal.filter(t=>now-t<3600000);const mine=(newByIp.get(ip)||[]).filter(t=>now-t<3600000);if(newGlobal.length>=150||mine.length>=6)return false;mine.push(now);newByIp.set(ip,mine);newGlobal.push(now);return true;}
async function authPlayer(id,token,event){
 if(!/^[a-zA-Z0-9_-]{6,100}$/.test(id))return {error:'Invalid profile id.'};
 if(typeof token!=='string'||token.length<16||token.length>200)return {error:'Missing player token.'};
 const h=sha('tok:'+token);let p=await getPlayer(id);
 if(!p){
  if(!allowNewProfile(event))return {error:'Too many new profiles from this network; try later.',code:429};
  if((await getAllPlayers()).length>=MAX_PLAYERS)return {error:'Server is full; try later.',code:503};
  p={id,h,name:'Игрок',balance:0,earned:0,ads:0,lost:0,wins:0,updatedAt:Date.now(),created:Date.now(),syncs:0,fresh:true};
  await putPlayer(p);
 }else if(!p.h){p.h=h;await putPlayer(p);}else if(p.h!==h)return {error:'Profile belongs to another player.',code:403};
 return {player:p};
}
function applyProfile(p,raw){
 const now=Date.now(),first=!!p.fresh,minutes=first?0:Math.max(0,(now-p.updatedAt)/60000);
 const budget=p.bk||(p.bk={balance:first?FIRST:BURST,earned:first?FIRST:BURST,lost:first?FIRST:BURST});
 const grow=(key,want)=>{budget[key]=Math.min(BURST,budget[key]+REFILL*minutes);const prev=first?0:p[key]||0,gain=Math.max(0,want-prev),ok=Math.min(gain,first?FIRST:budget[key]);if(!first)budget[key]-=ok;return want>=prev?prev+ok:want;};
 const next={balance:grow('balance',num(raw.balance)),earned:grow('earned',num(raw.earned)),lost:grow('lost',num(raw.lost)),ads:Math.min(num(raw.ads,1e7),first?50:p.ads+2+Math.floor(minutes/1.5)),wins:Math.min(num(raw.wins,1e9),first?500:p.wins+60+Math.floor(minutes*60)),rogue:Math.max(p.rogue||0,Math.min(num(raw.rogue,2000),2000)),depth:Math.max(p.depth||0,Math.min(num(raw.depth,200),200))};
 const today=utcDay(),rd=raw.rdd===today?Math.min(num(raw.rd,2000),2000):0;if(rd>0){next.rdd=today;next.rd=p.rdd===today?Math.max(p.rd||0,rd):rd;}
 const wk=String(Math.floor((Date.now()/864e5+3)/7)),rw=String(raw.rwk)===wk?Math.min(num(raw.rw,2000),2000):0;if(rw>0){next.rwk=wk;next.rw=p.rwk===wk?Math.max(p.rw||0,rw):rw;}
 Object.assign(p,next,{name:cleanText(raw.name,p.name||'Игрок',22),updatedAt:now,syncs:(p.syncs||0)+1});delete p.fresh;
}
const eligible=p=>!p.fresh&&(p.syncs===undefined||(p.syncs>=3&&Date.now()-(p.created||0)>=120000));
function response(statusCode,value){return {statusCode,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET, POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type, X-Player-Token','X-Content-Type-Options':'nosniff'},isBase64Encoded:false,body:JSON.stringify(value)};}
function bodyOf(event){if(!event.body)return {};const raw=event.isBase64Encoded?Buffer.from(event.body,'base64').toString('utf8'):event.body;if(raw&&typeof raw==='object')return raw;if(Buffer.byteLength(String(raw),'utf8')>MAX_BODY){const e=new Error('too large');e.statusCode=413;throw e;}try{return JSON.parse(String(raw));}catch{const e=new Error('bad json');e.statusCode=400;throw e;}}
function requestOf(event){const path=event.rawPath||event.path||event.url||event.requestContext?.path||'/',url=new URL(path,'https://case-arena.invalid');for(const [k,v] of Object.entries(event.queryStringParameters||{}))if(v!=null)url.searchParams.set(k,String(v));const method=event.httpMethod||event.method||event.requestContext?.http?.method||'GET',headers={};for(const [k,v] of Object.entries(event.headers||{}))headers[k.toLowerCase()]=v;return {path:url.pathname,url,method:String(method).toUpperCase(),headers};}
async function leaderboard(url){
 const category=url.searchParams.get('category')||'earned';if(!CATEGORIES.has(category))return response(400,{error:'Unknown leaderboard category.'});
 const now=Date.now(),today=utcDay(),wk=String(Math.floor((now/864e5+3)/7)),daily=category==='daily',weekly=category==='weekly';
 const val=p=>daily?(p.rdd===today?p.rd||0:0):weekly?(p.rwk===wk?p.rw||0:0):(p[category]||0);
 const all=await getAllPlayers(),entries=all.filter(p=>eligible(p)&&p.updatedAt>now-PRUNE_AFTER_MS&&((!daily&&!weekly)||val(p)>0)).sort((a,b)=>(val(b)-val(a))||(b.updatedAt-a.updatedAt)).slice(0,50).map(p=>({pid:pidOf(p.id),name:p.name,balance:p.balance,earned:p.earned,ads:p.ads,lost:p.lost,wins:p.wins,rogue:p.rogue||0,depth:p.depth||0,daily:val(p),weekly:val(p)}));
 return response(200,{category,entries,total:all.length});
}
async function publishDrops(raw,headers,event){
 const id=String(raw.id||'').trim(),auth=await authPlayer(id,headers['x-player-token'],event);if(auth.error)return response(auth.code||400,{error:auth.error});
 if(!Array.isArray(raw.drops)||raw.drops.length<1||raw.drops.length>6)return response(400,{error:'Provide between 1 and 6 drops.'});
 const now=Date.now(),pid=pidOf(id),name=cleanText(raw.name,'Игрок',22);
 let rate=dropHits.get(id);if(!rate||now-rate.start>60000){rate={start:now,count:0};dropHits.set(id,rate);}
 if(rate.count+raw.drops.length>24)return response(429,{error:'Too many drops.'});rate.count+=raw.drops.length;
 const fresh=raw.drops.map((e,i)=>{const item=e&&CAT.items[num(e.itemId,1e6)],caseName=e&&CAT.cases.includes(String(e.caseName))?String(e.caseName):'Кейс';if(!item)return null;const tier=Math.max(0,Math.min(TIERS.length-1,num(item[2],99)));return {id:now.toString(36)+'-'+crypto.randomBytes(4).toString('hex')+'-'+i,pid,playerName:name,caseName,itemName:cleanText(item[0],'Предмет',90),price:Math.min(num(item[1]),MAX_DROP_PRICE),tierName:TIERS[tier][0],tierColor:TIERS[tier][1],createdAt:now+i};}).filter(Boolean);
 if(!fresh.length)return response(400,{error:'No valid drops.'});
 const current=await getAllDrops();for(const d of fresh)await putDrop(d);const all=[...fresh,...current].sort((a,b)=>Number(b.createdAt)-Number(a.createdAt));for(const old of all.slice(MAX_DROPS))await deleteDrop(old.id);
 return response(201,{ok:true,added:fresh.length});
}
async function syncProfile(raw,headers,event){
 const id=String(raw.id||'').trim(),auth=await authPlayer(id,headers['x-player-token'],event);if(auth.error)return response(auth.code||400,{error:auth.error});
 const p=auth.player;applyProfile(p,raw);p.ip=sha('ip:'+clientIp(event)).slice(0,16);
 const ref=await getReferral(id);if(ref){ref.prog=Math.max(ref.prog,p.earned-ref.base);ref.name=p.name;await putReferral(id,ref);}
 await putPlayer(p);return response(200,{ok:true,pid:pidOf(id),cap:p.balance+12e6});
}
async function referralRequest(raw,headers,event){
 const id=String(raw.id||'').trim(),auth=await authPlayer(id,headers['x-player-token'],event);if(auth.error)return response(auth.code||400,{error:auth.error});
 const me=auth.player,myPid=pidOf(id),now=Date.now();me.ip=sha('ip:'+clientIp(event)).slice(0,16);let mine=await getReferral(id),joinError=null;
 if(raw.ref&&!mine){
  const code=String(raw.ref).toLowerCase();let inviter=null;
  if(/^[0-9a-f]{12}$/.test(code)&&code!==myPid)inviter=(await getAllPlayers()).find(p=>pidOf(p.id)===code)||null;
  const refs=await getAllReferrals();
  if(code===myPid)joinError='self';else if(!inviter||inviter.fresh)joinError='unknown';else if(me.fresh)joinError='retry';else if(me.earned>2000||me.ads>20)joinError='old';else if(inviter.ip&&inviter.ip===me.ip)joinError='same_network';else if(refs.length>=20000||refs.filter(x=>x.value.inv===code).length>=30)joinError='full';
  else{mine={inv:code,invName:inviter.name,base:me.earned,at:now,prog:0,name:me.name,a:REF_TH.map(()=>0),b:REF_TH.map(()=>0)};await putReferral(id,mine);}
 }
 const refs=await getAllReferrals(),invitees=refs.filter(x=>x.value.inv===myPid),ready=(r,i)=>r.prog>=REF_TH[i]&&now-r.at>=REF_AGE[i]*60000;
 let claimed=0;
 if(raw.claim){
  if(mine){REF_TH.forEach((t,i)=>{if(!mine.b[i]&&ready(mine,i)){mine.b[i]=1;claimed+=REF_RW[i];}});await putReferral(id,mine);}
  for(const row of invitees){REF_TH.forEach((t,i)=>{if(!row.value.a[i]&&ready(row.value,i)){row.value.a[i]=1;claimed+=REF_RW[i];}});await putReferral(row.id,row.value);}
 }
 let pending=0;if(mine)REF_TH.forEach((t,i)=>{if(!mine.b[i]&&ready(mine,i))pending+=REF_RW[i];});for(const row of invitees)REF_TH.forEach((t,i)=>{if(!row.value.a[i]&&ready(row.value,i))pending+=REF_RW[i];});
 const view=(r,got)=>({name:r.name,prog:r.prog,age:Math.floor((now-r.at)/60000),got:[...got],ready:REF_TH.map((t,i)=>ready(r,i))});
 return response(200,{ok:true,code:myPid,th:REF_TH,rw:REF_RW,minAge:REF_AGE,joinError,claimed,pending,me:mine?{...view(mine,mine.b),inviter:mine.invName}:null,invitees:invitees.map(x=>view(x.value,x.value.a))});
}
exports.handler=async function handler(event){
 try{
  const req=requestOf(event||{});
  if(req.method==='OPTIONS')return response(204,{});
  if(req.path==='/healthz'||req.path==='/api/health'){await database();return response(200,{ok:true,service:'case-arena-yandex-api',database:'connected'});}
  if(rateLimited(event||{}))return response(429,{error:'Too many requests; try again in a minute.'});
  if(req.method==='GET'&&req.path==='/api/leaderboard')return await leaderboard(req.url);
  if(req.method==='GET'&&req.path==='/api/drops'){
   const limit0=Number.parseInt(req.url.searchParams.get('limit')||'60',10),limit=Number.isFinite(limit0)?Math.max(1,Math.min(100,limit0)):60,all=await getAllDrops();
   return response(200,{entries:all.slice(0,limit).map(({pid,...d})=>d),total:all.length});
  }
  if(req.method==='POST'&&req.path==='/api/profile')return await syncProfile(bodyOf(event),req.headers,event);
  if(req.method==='POST'&&req.path==='/api/drops')return await publishDrops(bodyOf(event),req.headers,event);
  if(req.method==='POST'&&req.path==='/api/ref')return await referralRequest(bodyOf(event),req.headers,event);
  return response(404,{error:'Not found.'});
 }catch(error){console.error('[Case Arena Yandex API]',error);return response(error.statusCode||500,{error:error.statusCode===413?'Request too large.':error.statusCode===400?'Could not read request.':'Server error.'});}
};
