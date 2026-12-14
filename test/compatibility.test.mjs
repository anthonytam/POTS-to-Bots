import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ari from 'ari-client';
import { parse } from 'yaml';
import { configSchema } from '../dist/config/schema.js';
import { interpolateEnv } from '../dist/util/env.js';

const require = createRequire(import.meta.url);
const example = () => parse(readFileSync(new URL('../config/pots-to-bots.example.yaml', import.meta.url), 'utf8'));

test('Zod 4 preserves config defaults and validation', () => {
  const input = example();
  delete input.app;
  delete input.audio;
  const config = configSchema.parse(input);
  assert.deepEqual(config.app, { name: 'POTS to Bots', stasisApp: 'pots-to-bots', logLevel: 'info' });
  assert.deepEqual(config.audio, { mode: 'rtp' });
  assert.equal(config.asterisk.externalMedia.format, 'ulaw');
  for (const mutate of [
    c => { c.asterisk.externalMedia.portEnd = c.asterisk.externalMedia.portStart - 1; },
    c => { c.asterisk.externalMedia.format = 'slin16'; },
    c => { c.channels = {}; },
    c => { c.audio = { mode: 'file' }; },
    c => { c.outbound.endpointTemplate = 'Local/missing-number'; },
  ]) {
    const invalid = example();
    mutate(invalid);
    const result = configSchema.safeParse(invalid);
    assert.equal(result.success, false);
    assert.ok(result.error.issues.length > 0);
  }
  const singlePort = example();
  singlePort.asterisk.externalMedia.portEnd = singlePort.asterisk.externalMedia.portStart;
  assert.equal(configSchema.safeParse(singlePort).success, true);
  assert.equal(interpolateEnv('Local/${number}@from-internal'), 'Local/${number}@from-internal');
});

test('Discord audio dependencies encode/decode Opus and encrypt audio', async () => {
  const OpusScript = require('opusscript');
  const codec = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  try {
    const packet = codec.encode(Buffer.alloc(3840), 960);
    assert.ok(packet.length > 0);
    assert.equal(codec.decode(packet).length, 3840);
  } finally {
    codec.delete();
  }
  // Match the CommonJS loading used by @discordjs/voice.
  const sodium = require('libsodium-wrappers');
  await sodium.ready;
  const message = Buffer.from('audio compatibility');
  const key = sodium.randombytes_buf(sodium.crypto_secretbox_KEYBYTES);
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const encrypted = sodium.crypto_secretbox_easy(message, nonce, key);
  assert.deepEqual(Buffer.from(sodium.crypto_secretbox_open_easy(encrypted, nonce, key)), message);
  const { generateDependencyReport } = await import('@discordjs/voice');
  assert.match(generateDependencyReport(), /opusscript: 0\.0\.8/);
});

// A small ARI Swagger fixture exercises the real client and its overridden
// request, UUID, cookie and WebSocket dependencies without contacting a PBX.
test('ARI dependency replacements preserve HTTP auth, resources and scoped events', { timeout: 10000 }, async t => {
  const { WebSocketServer } = require('ws');
  const requests = [];
  const operation = (nickname, httpMethod, responseClass, parameters = []) => ({ nickname, httpMethod, responseClass, parameters, summary: nickname });
  const parameter = (name, paramType = 'query') => ({ name, paramType, required: true, dataType: 'string', description: name });
  let base;
  const docs = name => ({
    apiVersion: '1.0.0', swaggerVersion: '1.1', basePath: base + '/ari', resourcePath: '/' + name,
    apis: name === 'channels' ? [
      { path: '/channels', operations: [operation('originate', 'POST', 'Channel', [parameter('endpoint'), parameter('app')])] },
      { path: '/channels/{channelId}/answer', operations: [operation('answer', 'POST', 'void', [parameter('channelId', 'path')])] },
    ] : name === 'playbacks' ? [{ path: '/playbacks/{playbackId}', operations: [operation('stop', 'DELETE', 'void', [parameter('playbackId', 'path')])] }] : [{ path: '/events', operations: [operation('eventWebsocket', 'GET', 'Message', [parameter('app')])] }],
    models: name === 'channels' ? { Channel: { id: 'Channel', properties: { id: { type: 'string' }, state: { type: 'string' } } } } : {
      StasisStart: { id: 'StasisStart', properties: { channel: { type: 'Channel' }, args: { type: 'List[string]' } } },
    },
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url, base);
    requests.push({ method: req.method, url, authorization: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    // Exercise response cookie parsing in the upgraded Swagger cookie jar.
    res.setHeader('Set-Cookie', 'ari-test=ok; Path=/');
    if (url.pathname === '/ari/api-docs/resources.json') {
      res.end(JSON.stringify({ apiVersion: '1.0.0', swaggerVersion: '1.1', basePath: base + '/ari', apis: ['channels', 'events', 'playbacks'].map(name => ({ path: '/api-docs/' + name + '.{format}', description: name })) }));
    } else if (url.pathname.startsWith('/ari/api-docs/')) {
      res.end(JSON.stringify(docs(url.pathname.split('/').at(-1).replace('.json', ''))));
    } else if (url.pathname === '/ari/channels') {
      res.end(JSON.stringify({ id: 'test-channel', state: 'Up' }));
    } else {
      res.statusCode = 204; res.end();
    }
  });
  const wss = new WebSocketServer({ server });
  let client;
  t.after(async () => {
    if (client?._ws) client.stop();
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  client = await ari.connect(base, 'test-user', 'test-password');
  assert.match(client.Playback().id, /^[0-9a-f-]{36}$/);
  const channel = await client.channels.originate({ endpoint: 'Local/123@from-internal/n', app: 'test-app' });
  assert.equal(channel.id, 'test-channel');
  await channel.answer();
  const call = requests.find(r => r.method === 'POST' && r.url.pathname === '/ari/channels');
  assert.equal(call.authorization, 'Basic ' + Buffer.from('test-user:test-password').toString('base64'));
  assert.equal(call.url.searchParams.get('endpoint'), 'Local/123@from-internal/n');
  assert.ok(requests.some(r => r.method === 'POST' && r.url.pathname === '/ari/channels/test-channel/answer'));
  const scoped = once(channel, 'StasisStart');
  const connected = once(wss, 'connection');
  await client.start('test-app');
  const [socket, request] = await connected;
  assert.equal(new URL(request.url, base).searchParams.get('app'), 'test-app');
  socket.send(JSON.stringify({ type: 'StasisStart', args: [], channel: { id: channel.id, state: 'Up' } }));
  const [event, received] = await scoped;
  assert.equal(event.type, 'StasisStart');
  assert.equal(received.id, channel.id);
});
