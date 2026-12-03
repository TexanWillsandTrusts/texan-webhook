import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildHandler, containmentHandler } from '../index.js';
import { makeHandler, readSettings, wordpressBridge } from '../messenger.js';

const now = Date.UTC(2026, 11, 3, 17);
const env = { META_APP_SECRET: 'fixture-signing', META_VERIFY_TOKEN: 'v'.repeat(45), MESSENGER_BRIDGE_LANE: 'production', META_PAGE_ID: '12345',
  WP_MESSENGER_SERVICE_TOKEN: 's'.repeat(45), FB_PAGE_ACCESS_TOKEN: 'fixture-page' };
const settings = readSettings(env);
const sign = bytes => 'sha256=' + createHmac('sha256', settings.appSecret).update(bytes).digest('hex');
const message = (mid = 'fixture-event', overrides = {}) => ({
  timestamp: now, sender: {id: 'fictional-person'}, recipient: {id: settings.pageId},
  message: {mid, text: 'synthetic message'}, ...overrides
});
const body = events => JSON.stringify({object: 'page', entry: [{id: settings.pageId, messaging: events}]}, null, 2);

async function fixture(t, { boundSettings = settings, records = new Map(), send, loseDraftResponse = false, loseSentAcknowledgment = false, failSettlement = false } = {}) {
  const calls = [], logs = [];
  const fetchImpl = async (url, request) => {
    const data = JSON.parse(request.body);
    calls.push({url, data, headers: request.headers, redirect: request.redirect});
    if (url.endsWith('/draft')) {
      if (records.has(data.digest)) return Response.json({state: records.get(data.digest)});
      records.set(data.digest, 'claimed');
      if (loseDraftResponse) throw Error('synthetic lost draft response');
      return Response.json({state: 'drafted', reply: 'synthetic reply'});
    }
    if (url.endsWith('/finish')) {
      if (failSettlement) throw Error('synthetic database interruption');
      if (records.get(data.digest) === 'claimed') records.set(data.digest, data.state);
      if (data.state === 'sent' && loseSentAcknowledgment) throw Error('synthetic lost settlement response');
      return Response.json({state: records.get(data.digest)});
    }
    return send ? send() : Response.json({message_id: 'confirmed'});
  };
  const bridge = wordpressBridge(boundSettings, fetchImpl);
  const server = createServer(makeHandler(boundSettings, bridge, {fetchImpl, log: line => logs.push(line), clock: () => now}));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/webhook';
  const post = (bytes, signature = sign(bytes), extra = {}) => fetch(base, {method: 'POST', body: bytes, headers: {
    'content-type': 'application/json', ...(signature === null ? {} : {'x-hub-signature-256': signature}), ...extra
  }});
  return {base, post, calls, records, logs};
}

test('quarantine is the default, including when enabled with incomplete configuration', () => {
  const logs = [];
  assert.equal(buildHandler(env), containmentHandler);
  assert.equal(buildHandler({...env, MESSENGER_PROCESSING_ENABLED: 'TRUE'}), containmentHandler);
  assert.equal(buildHandler({MESSENGER_PROCESSING_ENABLED: 'true'}, line => logs.push(line)), containmentHandler);
  assert.deepEqual(logs, ['messenger_activation_blocked']);
  assert.throws(() => readSettings({...env, META_PAGE_ID: 'not-a-page'}), /Invalid/);
  assert.throws(() => readSettings({...env, WP_MESSENGER_SERVICE_TOKEN: 'short'}), /Invalid/);
});

test('health stays available even when active with supplied synthetic config', async t => {
  const server = createServer(buildHandler({...env, MESSENGER_PROCESSING_ENABLED: 'true'}));
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/health');
  assert.equal(response.status, 200); assert.equal(await response.text(), 'ok\n');
});

test('challenge is exact, unauthorized check refuses', async t => {
  const f = await fixture(t), url = new URL(f.base);
  url.search = new URLSearchParams({'hub.mode': 'subscribe', 'hub.verify_token': settings.verifyToken, 'hub.challenge': '00042'}).toString();
  const ok = await fetch(url); assert.equal(ok.status, 200); assert.equal(await ok.text(), '00042');
  url.searchParams.set('hub.verify_token','synthetic-wrong'); assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(f.base)).status, 400); assert.equal(f.calls.length, 0);
});

test('unsigned, malformed, duplicate headers and altered bytes never reach a provider', async t => {
  const f = await fixture(t), bytes = body([message()]);
  for (const signature of [null,'sha1=00','sha256=00','sha256='+'0'.repeat(64),sign(bytes)+', '+sign(bytes)]) {
    assert.equal((await f.post(bytes,signature)).status,403);
  }
  assert.equal((await f.post(bytes+'\n',sign(bytes))).status,403);
  assert.equal((await f.post('{',null)).status,403); assert.equal((await f.post('{')).status,400);
  assert.equal((await f.post(bytes,sign(bytes),{'content-encoding':'gzip'})).status,415);
  assert.equal((await f.post('x'.repeat(1024*1024+1))).status,413);
  assert.deepEqual(f.calls,[]); assert.deepEqual(f.logs,[]);
});

test('only fixed-page active text messages may call the dedicated WordPress bridge and Page send API', async t => {
  const f = await fixture(t);
  const unwanted = [{id:'99999',messaging:[message('foreign')]},{id:settings.pageId,standby:[message('standby')]},
    {id:settings.pageId,messaging:[message('other-recipient',{recipient:{id:'99999'}}),message('echo',{message:{mid:'echo',text:'ignored',is_echo:true}})]}];
  assert.equal((await f.post(JSON.stringify({object:'page',entry:unwanted}))).status,200);
  assert.equal(f.calls.length,0);
  const response = await f.post(body([message()])); assert.equal(response.status,200);
  assert.equal(await response.text(),'EVENT_RECEIVED');
  assert.equal(f.calls.length,3);
  const [draft, send, finish] = f.calls;
  assert.deepEqual(Object.keys(draft.data).sort(), ['digest','message']);
  assert.equal(draft.data.digest.length,64); assert.equal(draft.headers.authorization,'Bearer '+settings.bridgeToken);
  assert.equal(new URL(send.url).pathname,'/v25.0/'+settings.pageId+'/messages');
  assert.equal(new URL(send.url).search,''); assert.equal(send.headers.authorization,'Bearer '+settings.pageToken);
  assert.deepEqual(send.data, {recipient:{id:'fictional-person'},message:{text:'synthetic reply'}});
  assert.equal(finish.data.state,'sent'); assert.equal(draft.redirect,'error');
});

test('concurrent retries and restart share the persistent bridge state', async t => {
  const records = new Map();
  let release, reached;
  const gate = new Promise(resolve => release=resolve), started = new Promise(resolve => reached=resolve);
  const f = await fixture(t,{records,send:async()=>{reached();await gate;return Response.json({message_id:'ok'});}});
  const bytes=body([message()]), first=f.post(bytes); await started;
  assert.equal((await f.post(bytes)).status,503); release(); assert.equal((await first).status,200);
  const restarted=await fixture(t,{records}); assert.equal((await restarted.post(bytes)).status,200);
  assert.equal(f.calls.filter(x=>x.url.includes('graph.facebook.com')).length,1);
  assert.equal(restarted.calls.filter(x=>x.url.includes('graph.facebook.com')).length,0);
});

test('uncertain sends are quarantined across retries; provider data never enters logs', async t => {
  const f = await fixture(t,{send:async()=>{throw Error('synthetic unrelated secret');}});
  const bytes=body([message()]); assert.equal((await f.post(bytes)).status,503); assert.equal((await f.post(bytes)).status,503);
  assert.equal(f.calls.filter(x=>x.url.includes('graph.facebook.com')).length,1);
  assert.deepEqual([...f.records.values()],['unconfirmed']); assert.deepEqual(f.logs,['messenger_delivery_unconfirmed']);
});

test('expired, missing-shape and irrelevant events do not reach the bridge', async t => {
  const f=await fixture(t);
  assert.equal((await f.post(JSON.stringify({object:'other',entry:[]}))).status,404);
  assert.equal((await f.post(JSON.stringify({object:'page',entry:0}))).status,400);
  assert.equal((await f.post(body([message('expired',{timestamp:now-8*86400000}),message('future',{timestamp:now+86400000}),message('missing',{sender:null})]))).status,200);
  assert.deepEqual(f.calls,[]);
});

test('draft-response loss leaves a durable claim and produces no second draft or send', async t => {
  const records = new Map(), f = await fixture(t, {records, loseDraftResponse: true});
  const bytes = body([message()]);
  assert.equal((await f.post(bytes)).status, 503);
  const restarted = await fixture(t, {records});
  assert.equal((await restarted.post(bytes)).status, 503);
  assert.deepEqual([...records.values()], ['claimed']);
  assert.equal([...f.calls, ...restarted.calls].filter(x => x.url.includes('graph.facebook.com')).length, 0);
});

test('lost settlement acknowledgment never reverses a confirmed send', async t => {
  const f = await fixture(t, {loseSentAcknowledgment: true}), bytes = body([message()]);
  assert.equal((await f.post(bytes)).status, 503);
  assert.equal((await f.post(bytes)).status, 200);
  assert.deepEqual([...f.records.values()], ['sent']);
  assert.equal(f.calls.filter(x => x.url.includes('graph.facebook.com')).length, 1);
});

test('complete settlement outage after a successful provider send holds the claim on next delivery', async t => {
  const records = new Map(), f = await fixture(t, {records, failSettlement: true}), bytes = body([message()]);
  assert.equal((await f.post(bytes)).status, 503);
  const restarted = await fixture(t, {records});
  assert.equal((await restarted.post(bytes)).status, 503);
  assert.deepEqual([...records.values()], ['claimed']);
  assert.equal([...f.calls, ...restarted.calls].filter(x => x.url.includes('graph.facebook.com')).length, 1);
});

test('activation requires an explicit lane and a fresh-length setup value', () => {
  for (const lane of [undefined, '', 'pr-preview']) {
    assert.throws(() => readSettings({...env, MESSENGER_BRIDGE_LANE: lane}));
  }
  assert.throws(() => readSettings({...env, META_VERIFY_TOKEN: 'short'}));
  for (const origin of ['', 'https://texanwillsandtrusts.com', 'https://other.mystagingwebsite.com']) {
    assert.throws(() => readSettings({...env, MESSENGER_BRIDGE_LANE: 'staging', WP_MESSENGER_STAGING_ORIGIN: origin, META_TEST_SENDER_ID: '123456'}));
  }
});

// The hosted staging origin is supplied privately by the release operator.
// These tests call only loopback and a simulated transport.
test('staging binds the verified origin, controlled sender and Page', {skip: !process.env.FIXTURE_STAGING_ORIGIN}, async t => {
  const stagingEnv = {...env, MESSENGER_BRIDGE_LANE: 'staging', WP_MESSENGER_STAGING_ORIGIN: process.env.FIXTURE_STAGING_ORIGIN};
  assert.throws(() => readSettings(stagingEnv));
  const stagingSenderEnv = {...stagingEnv, META_TEST_SENDER_ID: '234567'};
  assert.throws(() => readSettings(stagingSenderEnv));
  const authEnv = {...stagingSenderEnv, WP_MESSENGER_STAGING_HTTP_USER: 'stage', WP_MESSENGER_STAGING_HTTP_PASSWORD: 'fixture'};
  assert.throws(() => readSettings({...authEnv, WP_MESSENGER_STAGING_HTTP_USER: 'bad:user'}));
  const boundSettings = readSettings(authEnv);
  const f = await fixture(t, {boundSettings});
  assert.equal((await f.post(body([message('not-the-controlled-sender')]))).status, 200);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.post(body([message('controlled', {sender:{id:'234567'}})]))).status, 200);
  assert.equal(f.calls.length, 3);
  for (const call of [f.calls[0], f.calls[2]]) {
    assert.equal(new URL(call.url).origin, process.env.FIXTURE_STAGING_ORIGIN);
    assert.equal(call.headers.authorization, 'Basic ' + Buffer.from('stage:fixture').toString('base64'));
    assert.equal(call.headers['x-texan-messenger-authorization'], 'Bearer ' + boundSettings.bridgeToken);
    assert.equal(call.redirect, 'error');
  }
  assert.equal(f.calls[1].headers.authorization, 'Bearer ' + boundSettings.pageToken);
  assert.equal(f.calls[1].headers['x-texan-messenger-authorization'], undefined);
});
