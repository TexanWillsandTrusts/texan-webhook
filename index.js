import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { containmentHandler } from './containment.js';
import { makeHandler, readSettings, wordpressBridge } from './messenger.js';
export { containmentHandler } from './containment.js';

export function buildHandler(env, log = console.info) {
  if (env.MESSENGER_PROCESSING_ENABLED !== 'true') return containmentHandler;
  try {
    const settings = readSettings(env);
    const handleMessenger = makeHandler(settings, wordpressBridge(settings.bridgeToken), { log });
    return (request, response) => {
      if (request.url === '/health') return containmentHandler(request, response);
      return handleMessenger(request, response);
    };
  } catch {
    log('messenger_activation_blocked');
    return containmentHandler;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createServer(buildHandler(process.env)).listen(Number(process.env.PORT || 10000));
}
