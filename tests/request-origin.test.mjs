/** The bridge answers the extension and local programs, and nobody else. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createBridge, isTrustedRequest } from '../host/bridge-server.mjs';

const EXTENSION = 'chrome-extension://hldldfepjhljhbcneojddjkkodkjglof';
const PORT = 28951;
const local = `127.0.0.1:${PORT}`;

test('isTrustedRequest: extension and local programs only', () => {
  const ok = (headers, path = '/health') => isTrustedRequest({ host: local, ...headers }, path);
  // What Chrome really sends for the extension: no Origin on GET, its own on POST.
  assert.equal(ok({ 'sec-fetch-site': 'none' }), true);
  assert.equal(ok({ 'sec-fetch-site': 'none' }, '/events'), true);
  assert.equal(ok({ origin: EXTENSION, 'sec-fetch-site': 'none' }, '/api/message'), true);
  // Local programs send neither label.
  assert.equal(ok({}, '/api/tool'), true);
  assert.equal(ok({ host: `localhost:${PORT}` }), true);
  // Web pages.
  for (const origin of ['https://example.com', 'http://localhost:3000', `http://${local}`, 'null', '', `${EXTENSION}.evil.com`]) assert.equal(ok({ origin }), false, origin);
  for (const site of ['cross-site', 'same-site', 'same-origin']) assert.equal(ok({ 'sec-fetch-site': site }), false, site);
  assert.equal(ok({ origin: EXTENSION }, '/api/tool'), false);
  for (const host of ['evil.example', `evil.example:${PORT}`, '', undefined]) assert.equal(ok({ host }), false, String(host));
});

test('every endpoint refuses web pages and never sends a wildcard CORS header', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agentlimb-origin-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home; process.env.USERPROFILE = home;
  const bridge = createBridge({ clientId: 'origin-test', ports: [PORT] }); await bridge.start();
  t.after(() => { bridge.stop(); for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; rmSync(home, { recursive: true, force: true }); });
  const send = (method, path, headers = {}, body) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: PORT, method, path, headers, agent: false }, (res) => {
      let text = ''; res.on('data', (c) => { text += c; if (path === '/events') { resolve({ status: res.statusCode, headers: res.headers, text }); req.destroy(); } });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject); req.end(body);
  });
  const web = { Origin: 'https://example.com', 'Content-Type': 'text/plain' };
  const say = JSON.stringify({ tool: 'say', arguments: { text: 'x' } });
  for (const [method, path, body] of [['GET', '/health'], ['GET', '/events'], ['POST', '/api/message', '{}'], ['POST', '/api/tool', say], ['OPTIONS', '/api/tool']]) {
    const res = await send(method, path, web, body);
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  }
  assert.equal((await send('GET', '/health')).status, 200);
  assert.equal(JSON.parse((await send('POST', '/api/tool', { 'Content-Type': 'application/json' }, say)).text).ok, true, 'local scripts keep working');
  assert.equal((await send('GET', '/events', { 'Sec-Fetch-Site': 'none' })).status, 200);
  const fromExtension = await send('POST', '/api/message', { Origin: EXTENSION, 'Sec-Fetch-Site': 'none' }, '{}');
  assert.equal(fromExtension.status, 200);
  assert.equal(fromExtension.headers['access-control-allow-origin'], EXTENSION);
});
