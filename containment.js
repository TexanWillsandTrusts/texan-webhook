export function containmentHandler(request, response) {
  request.resume();
  const health = request.url === '/health' && (request.method === 'GET' || request.method === 'HEAD');
  response.writeHead(health ? 200 : 503, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store'
  });
  response.end(health ? 'ok\n' : '');
}
