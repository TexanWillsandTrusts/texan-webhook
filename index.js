import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const aiEndpoint = 'https://texanwillsandtrusts.com/wp-json/mwai-ui/v1/chats/submit';
const messengerEndpoint = 'https://graph.facebook.com/v25.0/me/messages';
const maxBodyBytes = 1024 * 1024;
const retentionMs = 7 * 24 * 60 * 60 * 1000;
const requiredSettings = ['META_APP_SECRET', 'META_VERIFY_TOKEN', 'AI_ENGINE_BEARER_TOKEN', 'FB_PAGE_ACCESS_TOKEN', 'WEBHOOK_RECEIPT_DIR'];

export function readSettings(env) {
  const missing = requiredSettings.filter(name => !env[name]?.trim());
  if (missing.length) throw new Error('Missing webhook settings: ' + missing.join(', '));
  if (!isAbsolute(env.WEBHOOK_RECEIPT_DIR)) throw new Error('Use an absolute receipt directory.');
  return {
    appSecret: env.META_APP_SECRET, verifyToken: env.META_VERIFY_TOKEN,
    aiToken: env.AI_ENGINE_BEARER_TOKEN, pageToken: env.FB_PAGE_ACCESS_TOKEN,
    receiptsDir: realpathSync(env.WEBHOOK_RECEIPT_DIR)
  };
}

export function openReceipts(databasePath) {
  const db = new DatabaseSync(databasePath);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS receipts (
      digest TEXT PRIMARY KEY, state TEXT NOT NULL,
      created INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS receipt_age ON receipts(created);`);
  const prune = db.prepare('DELETE FROM receipts WHERE created < ?');
  const claim = db.prepare("INSERT OR IGNORE INTO receipts VALUES (?, 'claimed', ?)");
  const state = db.prepare('SELECT state FROM receipts WHERE digest = ?');
  const finish = db.prepare('UPDATE receipts SET state = ? WHERE digest = ?');
  return {
    reserve(digest, now) {
      prune.run(now - retentionMs);
      if (claim.run(digest, now).changes) return 'new';
      return state.get(digest).state;
    },
    finish(digest, outcome) { finish.run(outcome, digest); },
    close() { db.close(); }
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

async function postJson(fetchImpl, url, token, body) {
  return fetchImpl(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify(body)
  });
}

export function makeHandler(settings, receipts, { fetchImpl = fetch, log = console.info, clock = Date.now } = {}) {
  async function processEvent(event) {
    if (!event?.message?.text || event.message.is_echo) return true;
    const { mid, text } = event.message;
    const sender = event.sender?.id;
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
    const reserved = receipts.reserve(digest, now);
    if (reserved === 'sent') return true;
    if (reserved !== 'new') return false;
    let reply;
    try {
      const result = await postJson(fetchImpl, aiEndpoint, settings.aiToken, { message: text, context: {} });
      const data = result.ok ? await result.json() : null;
      if (typeof data?.text === 'string' && data.text.trim()) reply = data.text;
      else {
        log('messenger_drafting_unavailable');
        reply = 'Lo siento, no entendí eso. ¿Podrías intentarlo de otra manera?';
      }
    } catch {
      log('messenger_drafting_unavailable');
      reply = 'Oops, hubo un error al procesar tu mensaje.';
    }
    try {
      const result = await postJson(fetchImpl, messengerEndpoint, settings.pageToken,
        { recipient: { id: sender }, message: { text: reply } });
      const data = result.ok ? await result.json() : null;
      if (!data?.message_id) throw new Error('delivery unconfirmed');
      receipts.finish(digest, 'sent');
      return true;
    } catch {
      // A timeout can happen after the provider accepted the reply. Do not send it twice.
      receipts.finish(digest, 'unconfirmed');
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
        for (const events of [entry?.messaging, entry?.standby]) {
          if (!Array.isArray(events)) continue;
          for (const event of events) if (!(await processEvent(event))) complete = false;
        }
      }
      return complete ? respond(response, 200, 'EVENT_RECEIVED') : respond(response, 503);
    } catch {
      log('messenger_handler_unavailable');
      if (!response.headersSent) respond(response, 503);
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const settings = readSettings(process.env);
  process.umask(0o077);
  const receipts = openReceipts(join(settings.receiptsDir, 'messenger-receipts.sqlite3'));
  const server = createServer(makeHandler(settings, receipts));
  server.listen(Number(process.env.PORT || 10000), () => console.info('messenger_webhook_started'));
}
