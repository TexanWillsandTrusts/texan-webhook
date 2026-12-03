import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const productionOrigin = 'https://texanwillsandtrusts.com';
// Independently verified origin of the dedicated Pressable staging site.
const stagingOriginHash = '44897689c0a1b16a6fa42f6d5cd18b9459ee016e73cf0a1c258d96b7b975df4e';
const maxBodyBytes = 1024 * 1024;
const retentionMs = 7 * 24 * 60 * 60 * 1000;
const requiredSettings = ['META_APP_SECRET', 'META_VERIFY_TOKEN', 'META_PAGE_ID', 'WP_MESSENGER_SERVICE_TOKEN', 'FB_PAGE_ACCESS_TOKEN'];

export function readSettings(env) {
  const missing = requiredSettings.filter(name => !env[name]?.trim());
  if (missing.length) throw new Error('Missing Messenger settings.');
  if (!/^[0-9]{5,30}$/.test(env.META_PAGE_ID) || env.WP_MESSENGER_SERVICE_TOKEN.length < 43) {
    throw new Error('Invalid Messenger settings.');
  }
  if (env.META_VERIFY_TOKEN.length < 43) throw new Error('Invalid verification token.');
  let origin;
  let stagingHttpAuth = null;
  if (env.MESSENGER_BRIDGE_LANE === 'production') {
    origin = productionOrigin;
  } else if (env.MESSENGER_BRIDGE_LANE === 'staging') {
    origin = env.WP_MESSENGER_STAGING_ORIGIN || '';
    if (createHash('sha256').update(origin).digest('hex') !== stagingOriginHash ||
        !/^[0-9]{5,30}$/.test(env.META_TEST_SENDER_ID || '')) {
      throw new Error('Invalid staging settings.');
    }
    const user = env.WP_MESSENGER_STAGING_HTTP_USER;
    const password = env.WP_MESSENGER_STAGING_HTTP_PASSWORD;
    if (typeof user !== 'string' || !user.length || /[:\r\n]/.test(user) ||
        typeof password !== 'string' || !password.length || /[\r\n]/.test(password)) {
      throw new Error('Missing or invalid staging HTTP credentials.');
    }
    stagingHttpAuth = 'Basic ' + Buffer.from(user + ':' + password, 'utf8').toString('base64');
  } else {
    throw new Error('Invalid deployment lane.');
  }
  return { stagingHttpAuth, bridgeEndpoint: origin + '/wp-json/twt-messenger/v1',
    testSenderId: env.MESSENGER_BRIDGE_LANE === 'staging' ? env.META_TEST_SENDER_ID : null,
    appSecret: env.META_APP_SECRET, verifyToken: env.META_VERIFY_TOKEN,
    pageId: env.META_PAGE_ID, bridgeToken: env.WP_MESSENGER_SERVICE_TOKEN, pageToken: env.FB_PAGE_ACCESS_TOKEN };
}

export function wordpressBridge(settings, fetchImpl = fetch) {
  async function call(route, body) {
    const auth = settings.stagingHttpAuth
      ? {authorization: settings.stagingHttpAuth, 'x-texan-messenger-authorization': 'Bearer ' + settings.bridgeToken}
      : {authorization: 'Bearer ' + settings.bridgeToken};
    const response = await postJson(fetchImpl, settings.bridgeEndpoint + '/' + route, auth, body);
    if (!response.ok) throw new Error('Bridge unavailable.');
    return response.json();
  }
  return {
    prepare: (digest, message) => call('draft', { digest, message }),
    finish: async (digest, state) => {
      const result = await call('finish', { digest, state });
      if (result.state !== state) throw new Error('Receipt settlement unconfirmed.');
    }
  };
}

function matchesToken(received, expected) {
  const digest = value => createHash('sha256').update(value).digest();
  return typeof received === 'string' && timingSafeEqual(digest(received), digest(expected));
}

function validSignature(header, bytes, secret) {
  if (typeof header !== 'string' || !/^sha256=[a-f0-9]{64}$/i.test(header)) return false;
  const expected = createHmac('sha256', secret).update(bytes).digest();
  return timingSafeEqual(expected, Buffer.from(header.slice(7), 'hex'));
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      request.resume();
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function respond(response, status, text = '') {
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  response.end(text);
}

async function postJson(fetchImpl, url, authentication, body) {
  return fetchImpl(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: { 'content-type': 'application/json', ...authentication },
    body: JSON.stringify(body)
  });
}

export function makeHandler(settings, bridge, { fetchImpl = fetch, log = console.info, clock = Date.now } = {}) {
  async function processEvent(event) {
    if (!event?.message?.text || event.message.is_echo) return true;
    const { mid, text } = event.message;
    const sender = event.sender?.id;
    if (settings.testSenderId && sender !== settings.testSenderId) return true;
    if (typeof mid !== 'string' || !mid || typeof text !== 'string' || typeof sender !== 'string' || !sender) {
      log('messenger_event_missing_fields');
      return true;
    }
    const now = clock();
    // Keep signed historical replays outside the receipt retention window from generating replies.
    if (!Number.isSafeInteger(event.timestamp) || event.timestamp < now - retentionMs || event.timestamp > now + 5 * 60 * 1000) {
      log('messenger_event_outside_window');
      return true;
    }
    const digest = createHash('sha256').update(mid).digest('hex');
    const prepared = await bridge.prepare(digest, text);
    if (prepared?.state === 'sent') return true;
    if (prepared?.state !== 'drafted' || typeof prepared.reply !== 'string' || !prepared.reply.trim()) return false;
    const messengerEndpoint = 'https://graph.facebook.com/v25.0/' + settings.pageId + '/messages';
    const reply = prepared.reply;
    try {
      const result = await postJson(fetchImpl, messengerEndpoint, {authorization: 'Bearer ' + settings.pageToken},
        { recipient: { id: sender }, message: { text: reply } });
      const data = result.ok ? await result.json() : null;
      if (!data?.message_id) throw new Error('delivery unconfirmed');
      await bridge.finish(digest, 'sent');
      return true;
    } catch {
      // A timeout can happen after the provider accepted the reply. Do not send it twice.
      await bridge.finish(digest, 'unconfirmed');
      log('messenger_delivery_unconfirmed');
      return false;
    }
  }

  return async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      if (url.pathname !== '/webhook') return respond(response, 404);
      if (request.method === 'GET') {
        const mode = url.searchParams.get('hub.mode');
        const token = url.searchParams.get('hub.verify_token');
        const challenge = url.searchParams.get('hub.challenge');
        if (!mode || !token || !challenge) return respond(response, 400);
        if (mode !== 'subscribe' || !matchesToken(token, settings.verifyToken)) return respond(response, 403);
        return respond(response, 200, challenge);
      }
      if (request.method !== 'POST') return respond(response, 405);
      if (request.headers['content-encoding'] && request.headers['content-encoding'] !== 'identity') return respond(response, 415);
      if (Number(request.headers['content-length']) > maxBodyBytes) return respond(response, 413);
      const body = await readBody(request);
      if (!body) return respond(response, 413);
      if (!validSignature(request.headers['x-hub-signature-256'], body, settings.appSecret)) return respond(response, 403);
      if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return respond(response, 415);
      let payload;
      try { payload = JSON.parse(body.toString('utf8')); }
      catch { return respond(response, 400); }
      if (payload?.object !== 'page') return respond(response, 404);
      if (!Array.isArray(payload.entry)) return respond(response, 400);
      let complete = true;
      for (const entry of payload.entry) {
        if (entry?.id !== settings.pageId || !Array.isArray(entry.messaging)) continue;
        // Standby events are delivered while another app owns the conversation.
        for (const event of entry.messaging) {
          if (event?.recipient?.id !== settings.pageId) continue;
          if (!(await processEvent(event))) complete = false;
        }
      }
      return complete ? respond(response, 200, 'EVENT_RECEIVED') : respond(response, 503);
    } catch {
      log('messenger_handler_unavailable');
      if (!response.headersSent) respond(response, 503);
    }
  };
}
