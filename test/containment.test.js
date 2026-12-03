import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { containmentHandler } from '../index.js';

async function listen(t) {
  const server=createServer(containmentHandler);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('container health is available without configuration',async t=>{
  const origin=await listen(t);
  let response=await fetch(origin+'/health');
  assert.equal(response.status,200);
  assert.equal(await response.text(),'ok\n');
  response=await fetch(origin+'/health',{method:'HEAD'});
  assert.equal(response.status,200);
  assert.equal(await response.text(),'');
});

test('webhook verification, signed-looking messages and all other requests stay unavailable',async t=>{
  const origin=await listen(t);
  const calls=[
    ['/webhook?hub.mode=subscribe&hub.verify_token=synthetic&hub.challenge=123456',{}],
    ['/webhook',{method:'POST',headers:{'x-hub-signature-256':'sha256='+'f'.repeat(64)},body:'{"object":"page","entry":[]}'}],
    ['/webhook',{method:'POST',body:'not json'}], ['/webhook',{method:'OPTIONS'}],
    ['/health',{method:'POST',body:'arbitrary'}], ['/any-path',{}]
  ];
  for(const [path,init] of calls) {
    const response=await fetch(origin+path,init);
    assert.equal(response.status,503);
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.equal(await response.text(),'');
  }
});
