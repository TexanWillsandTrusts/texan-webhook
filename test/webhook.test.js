import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeHandler, openReceipts, readSettings } from '../index.js';

const now = Date.UTC(2026,11,3,17);
const settings = { appSecret:'fixture-signing-key', verifyToken:'fixture-check', aiToken:'fixture-ai', pageToken:'fixture-page' };
const signature = bytes => 'sha256=' + createHmac('sha256',settings.appSecret).update(bytes).digest('hex');
const message = (mid = 'fixture-event', overrides = {}) => ({
  timestamp: now, sender:{id:'fictional-sender'}, message:{mid,text:'synthetic family question'}, ...overrides
});
const body = events => JSON.stringify({object:'page',entry:[{messaging:events}]},null,2);

async function app(t, options = {}) {
  const outgoing = [], logs = [], receipts = options.receipts ?? openReceipts(':memory:');
  const fetchImpl = async (url, request) => {
    outgoing.push({url, request});
    if (options.send) return options.send(url,request);
    return Response.json(url.includes('facebook.com') ? {message_id:'synthetic-reply'} : {text:'synthetic-response'});
  };
  const server = createServer(makeHandler(settings, receipts, {fetchImpl, log: line=>logs.push(line), clock: ()=>now}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base = 'http://127.0.0.1:' + server.address().port + '/webhook';
  t.after(async()=>{ await new Promise(resolve=>server.close(resolve)); if(!options.receipts) receipts.close(); });
  const post = (bytes, sig = signature(bytes), extra = {}) => fetch(base, {
    method:'POST',headers:{'content-type':'application/json', ...(sig ? {'x-hub-signature-256':sig}:{}), ...extra},body:bytes
  });
  return {outgoing, logs, post, base};
}

test('fails closed when required configuration or durable receipt location is missing',()=>{
  assert.throws(()=>readSettings({}), /Missing webhook settings/);
  const env = {META_APP_SECRET:'abc',META_VERIFY_TOKEN:'def',AI_ENGINE_BEARER_TOKEN:'ghi',FB_PAGE_ACCESS_TOKEN:'jkl',WEBHOOK_RECEIPT_DIR:'relative'};
  assert.throws(()=>readSettings(env),/absolute/);
});

test('valid challenge returns exact text, invalid and incomplete refuse',async t=>{
  const a=await app(t);
  const url = new URL(a.base);
  url.search = new URLSearchParams({'hub.mode':'subscribe','hub.verify_token':settings.verifyToken,'hub.challenge':'00042'}).toString();
  const valid=await fetch(url);
  assert.equal(valid.status,200); assert.equal(await valid.text(),'00042');
  url.searchParams.set('hub.verify_token','incorrect-synthetic');
  assert.equal((await fetch(url)).status,403);
  assert.equal((await fetch(a.base)).status,400);
  assert.equal(a.outgoing.length,0);
});

test('invalid missing malformed repeated and altered-byte signatures cause no side effects',async t=>{
  const a=await app(t), bytes=body([message()]);
  for(const sig of [null,'sha1=00','sha256=00','sha256='+'0'.repeat(64),signature(bytes)+', '+signature(bytes)])
    assert.equal((await a.post(bytes,sig)).status,403);
  assert.equal((await a.post(bytes+'\n',signature(bytes))).status,403);
  assert.equal((await a.post('{',null)).status,403);
  assert.equal((await a.post('{')).status,400);
  assert.equal((await a.post(bytes,signature(bytes),{'content-encoding':'gzip'})).status,415);
  assert.equal((await a.post('x'.repeat(1024*1024+1))).status,413);
  assert.deepEqual(a.outgoing,[]); assert.deepEqual(a.logs,[]);
});

test('signed synthetic text uses correct private header and sends once across retries, echoes and batches',async t=>{
  const a=await app(t), events=[message(),message(),message('second'),message('echo',{message:{mid:'echo',text:'ignore',is_echo:true}})];
  const bytes=body(events);
  const first=await a.post(bytes); assert.equal(first.status,200); assert.equal(await first.text(),'EVENT_RECEIVED');
  assert.equal((await a.post(bytes)).status,200); assert.equal(a.outgoing.length,4);
  assert.equal(a.outgoing[0].request.headers.authorization,'Bearer '+settings.aiToken);
  assert.equal(a.outgoing[1].request.headers.authorization,'Bearer '+settings.pageToken);
  assert.equal(new URL(a.outgoing[1].url).search,''); assert.equal(a.outgoing[1].request.redirect,'error');
  assert.deepEqual(JSON.parse(a.outgoing[1].request.body), {recipient:{id:'fictional-sender'},message:{text:'synthetic-response'}});
  assert.deepEqual(a.logs,[]);
});

test('a concurrent notification cannot cause duplicate downstream requests',async t=>{
  let release, reached; const gate=new Promise(r=>release=r), started=new Promise(r=>reached=r);
  const a=await app(t,{send:async url=>{if(!url.includes('facebook.com')){reached(); await gate; return Response.json({text:'one'});} return Response.json({message_id:'two'});}});
  const bytes=body([message()]), first=a.post(bytes);
  await started; assert.equal((await a.post(bytes)).status,503); release();
  assert.equal((await first).status,200); assert.equal((await a.post(bytes)).status,200);
  assert.equal(a.outgoing.length,2);
});

test('receipts survive restart and only digest and state are used to suppress repeats',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'webhook-fixture-')), file=join(dir,'receipts.db');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const one=openReceipts(file); const a=await app(t,{receipts:one});
  assert.equal((await a.post(body([message()]))).status,200); one.close();
  const two=openReceipts(file); t.after(()=>two.close()); const b=await app(t,{receipts:two});
  assert.equal((await b.post(body([message()]))).status,200); assert.equal(b.outgoing.length,0);
});

test('unconfirmed sends are retained, sanitized, and never replayed automatically',async t=>{
  const a=await app(t,{send:async url=>{if(url.includes('facebook.com')) throw Error('fictional-sender synthetic-secret'); return Response.json({text:'draft'});}});
  const bytes=body([message()]); assert.equal((await a.post(bytes)).status,503); assert.equal((await a.post(bytes)).status,503);
  assert.equal(a.outgoing.length,2); assert.deepEqual(a.logs,['messenger_delivery_unconfirmed']);
});

test('malformed shapes and historical signed notifications never reach providers',async t=>{
  const a=await app(t);
  assert.equal((await a.post(JSON.stringify({object:'other',entry:[]}))).status,404);
  assert.equal((await a.post(JSON.stringify({object:'page',entry:0}))).status,400);
  const bytes=body([message('old',{timestamp:now-8*86400000}),message('future',{timestamp:now+86400000}),message('missing',{sender:null})]);
  assert.equal((await a.post(bytes)).status,200); assert.equal(a.outgoing.length,0);
  assert.deepEqual(a.logs,['messenger_event_outside_window','messenger_event_outside_window','messenger_event_missing_fields']);
});

test('draft service error logs contain no body or provider error details',async t=>{
  const a=await app(t,{send:async url=>url.includes('facebook.com')?Response.json({message_id:'ok'}):new Response('synthetic family message',{status:403})});
  assert.equal((await a.post(body([message()]))).status,200);
  assert.equal(a.outgoing.length,2); assert.deepEqual(a.logs,['messenger_drafting_unavailable']);
});

test('all matching standby messages follow the same authentication and receipt policy',async t=>{
  const a=await app(t), bytes=JSON.stringify({object:'page',entry:[{standby:[message('standby')]},{messaging:[message('standby')]}]});
  assert.equal((await a.post(bytes)).status,200); assert.equal(a.outgoing.length,2);
});
