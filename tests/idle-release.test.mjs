/**
 * Idle release: a paired host holds a port only while it is being used.
 *
 * Spawns the real MCP server and plays a browser extension that keeps scanning
 * the port range, the way the real one does.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { DEFAULT_IDLE_MS, resolveIdleMs, WIRE } from '../kernel/shared/constants.js';

const ENTRY = join(fileURLToPath(import.meta.url), '..', '..', 'host', 'mcp-server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(predicate, what, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}
async function health(port) {
  try { return await (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(300) })).json(); } catch { return null; }
}
const open = async (ports) => (await Promise.all(ports.map(health))).filter(Boolean);

/** Scans `ports` forever, trusts everyone, answers tools after `delayMs`. */
function fakeExtension(t, ports, { delayMs = 0 } = {}) {
  const streams = new Map(); let stopped = false; const calls = [];
  async function attach(port) {
    const controller = new AbortController(); streams.set(port, controller);
    const b = `b-${port}-${Math.random()}`;
    const post = (frame) => fetch(`http://127.0.0.1:${port}/api/message`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ b, ...frame }) }).catch(() => {});
    try {
      const res = await fetch(`http://127.0.0.1:${port}/events?b=${b}`, { signal: controller.signal });
      const decoder = new TextDecoder(); let buf = '';
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true }); let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 2);
          if (!line.startsWith('data: ')) continue;
          const frame = JSON.parse(line.slice(6));
          if (frame.t === WIRE.HELLO) void post({ t: WIRE.GRANT, ok: true, name: frame.client.name, browser: { id: 'p1', label: 'p1' } });
          if (frame.t === WIRE.TOOL_CALL) { calls.push(frame.tool); setTimeout(() => post({ t: WIRE.TOOL_RESULT, tool_use_id: frame.tool_use_id, ok: true, result: { ok: true, port } }), delayMs); }
          if (frame.t === WIRE.AGENT_MESSAGE) calls.push(`say:${frame.text}`);
        }
      }
    } catch { /* host went away */ } finally { streams.delete(port); }
  }
  (async () => { while (!stopped) { for (const port of ports) if (!streams.has(port) && await health(port) && !stopped) void attach(port); await sleep(40); } })();
  t.after(() => { stopped = true; for (const c of streams.values()) c.abort(); });
  return calls;
}

function startHost(t, { home, ports, idleMs, name = 'Idle Test' }) {
  const child = spawn(process.execPath, [ENTRY], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, HOME: home, USERPROFILE: home,
    AGENTLIMB_CLIENT_NAME: name, AGENTLIMB_CLIENT_KIND: 'test', AGENTLIMB_BRIDGE_PORTS: ports.join(','), AGENTLIMB_IDLE_MS: String(idleMs) } });
  const pending = new Map(); let buf = ''; let id = 0;
  child.stdout.on('data', (chunk) => { buf += chunk; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); pending.get(m.id)?.(m); pending.delete(m.id); } });
  t.after(() => child.kill());
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    id += 1; pending.set(id, resolve); const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 12000); timer.unref();
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const call = async (tool, args = {}) => { const { result } = await request('tools/call', { name: tool, arguments: args }); return { error: !!result.isError, text: result.content[0].text }; };
  return { request, call, init: () => request('initialize', { clientInfo: { name } }) };
}

function home(t) { const dir = mkdtempSync(join(tmpdir(), 'agentlimb-idle-')); t.after(async () => { await sleep(100); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }); return dir; }
/** Pair once so that later hosts with this name start as a known AI. */
async function pair(t, options) {
  const host = startHost(t, { ...options, idleMs: 100 }); await host.init();
  assert.equal((await host.call('ping')).error, false);
  await until(async () => (await open(options.ports)).length === 0, 'the pairing host to release its port');
}

test('resolveIdleMs: default, off and invalid values', () => {
  assert.equal(resolveIdleMs(undefined), DEFAULT_IDLE_MS);
  assert.equal(resolveIdleMs(''), DEFAULT_IDLE_MS);
  assert.equal(resolveIdleMs('0'), 0);
  assert.equal(resolveIdleMs('5000'), 5000);
  assert.equal(resolveIdleMs('-1'), DEFAULT_IDLE_MS);
  assert.equal(resolveIdleMs('abc'), DEFAULT_IDLE_MS);
});

test('a paired host opens a port on first use, releases it when idle and reconnects by itself', async (t) => {
  const ports = [28901, 28902]; const dir = home(t); const calls = fakeExtension(t, ports);
  await pair(t, { home: dir, ports });
  const host = startHost(t, { home: dir, ports, idleMs: 400 });
  await host.init();
  assert.ok((await host.request('tools/list')).result.tools.length > 5, 'tools are listed without a connection');
  await sleep(200);
  assert.equal((await open(ports)).length, 0, 'an open chat that never used the browser holds no port');
  for (const round of [1, 2, 3]) {
    const answer = await host.call('ping');
    assert.equal(answer.error, false, `round ${round}: ${answer.text}`);
    assert.equal((await open(ports)).length, 1);
    await until(async () => (await open(ports)).length === 0, `release after round ${round}`);
  }
  const said = await host.call('say', { text: 'hello again' });
  assert.equal(said.error, false);
  await until(() => calls.includes('say:hello again'), 'the message to reach the panel after a reconnect');
});

test('more open chats than ports: they take turns instead of locking each other out', async (t) => {
  const ports = [28911]; const dir = home(t); fakeExtension(t, ports);
  await pair(t, { home: dir, ports });
  const hosts = [1, 2, 3, 4].map(() => startHost(t, { home: dir, ports, idleMs: 200 }));
  await Promise.all(hosts.map((h) => h.init()));
  for (const h of hosts) {
    assert.equal((await h.call('ping')).error, false);
    await until(async () => (await open(ports)).length === 0, 'release');
  }
});

test('a running call is never cut off by the idle timer', async (t) => {
  const ports = [28921]; const dir = home(t); fakeExtension(t, ports, { delayMs: 900 });
  await pair(t, { home: dir, ports });
  const host = startHost(t, { home: dir, ports, idleMs: 150 }); await host.init();
  const answer = await host.call('ping');
  assert.equal(answer.error, false, answer.text);
});

test('all ports taken: a clear error, and the next call recovers without a restart', async (t) => {
  const ports = [28931]; const dir = home(t); fakeExtension(t, ports);
  await pair(t, { home: dir, ports });
  const sockets = new Set(); const squatter = createServer((s) => { sockets.add(s); s.on('error', () => {}); }); await new Promise((r) => squatter.listen(ports[0], '127.0.0.1', r));
  const host = startHost(t, { home: dir, ports, idleMs: 300 }); await host.init();
  const blocked = await host.call('ping');
  assert.equal(blocked.error, true); assert.match(blocked.text, /no free port/);
  await new Promise((r) => { squatter.close(r); for (const s of sockets) s.destroy(); });
  assert.equal((await host.call('ping')).error, false);
});

test('an unpaired AI stays visible for pairing, and AGENTLIMB_IDLE_MS=0 keeps the port', async (t) => {
  const ports = [28941]; const fresh = home(t);
  const unknown = startHost(t, { home: fresh, ports, idleMs: 100 }); await unknown.init();
  await sleep(500);
  assert.equal((await open(ports)).length, 1, 'the browser must be able to find a new AI');
  const keepPorts = [28942]; const dir = home(t); fakeExtension(t, keepPorts);
  await pair(t, { home: dir, ports: keepPorts });
  const always = startHost(t, { home: dir, ports: keepPorts, idleMs: 0 }); await always.init();
  assert.equal((await open(keepPorts)).length, 1, 'opens at startup');
  await sleep(500);
  assert.equal((await open(keepPorts)).length, 1, 'never released');
});
