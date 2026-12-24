/**
 * AgentLimb MCP server (stdio)
 *
 * This is the process an AI agent spawns when its MCP config contains the
 * agentlimb entry (command: node, args: [<host>/mcp-server.mjs]). It embeds
 * the local bridge, speaks MCP over stdin/stdout, and forwards every tool
 * call to the paired browser extension over the local SSE/POST channel.
 *
 * stdout carries ONLY JSON-RPC. All diagnostics go to stderr / MCP logging
 * notifications.
 */

import readline from 'node:readline';

import { createBridge, loadOrCreateClientId } from './bridge-server.mjs';
import { HOST_TOOLS } from '../kernel/control/host/tools.js';
import { APP_NAME, APP_VERSION, APP_BUILD, MCP_PROTOCOL_VERSION, resolveIdleMs } from '../kernel/shared/constants.js';
import { formatStructuredError } from '../kernel/shared/fault-layer.js';

const CLIENT_NAME = process.env.AGENTLIMB_CLIENT_NAME || 'AI Agent';
const CLIENT_KIND = process.env.AGENTLIMB_CLIENT_KIND || 'generic';
// An explicit env name wins; otherwise we adopt initialize.clientInfo.name so
// the side panel can say exactly which software connected.
const EXPLICIT_CLIENT_NAME = !!process.env.AGENTLIMB_CLIENT_NAME;

// How long an unused host keeps its port. 0 = for the whole session.
const IDLE_MS = resolveIdleMs();

let bridge;
let starting;
let idleTimer = null;
let mcpInitialized = false;

/** Create the bridge. It holds no port until openBridge() is called. */
function prepareBridge(clientInfo) {
  const name = EXPLICIT_CLIENT_NAME ? CLIENT_NAME : String(clientInfo?.name || CLIENT_NAME).trim() || CLIENT_NAME;
  bridge = createBridge({
    clientId: loadOrCreateClientId(name, CLIENT_KIND),
    clientName: name,
    clientKind: CLIENT_KIND,
    onLog: (level, message) => {
      if (!mcpInitialized) {
        console.error(`[agentlimb] ${message}`);
        return;
      }
      notify('notifications/message', { level, logger: 'agentlimb', data: message });
    },
    onAuthorized: ({ client, at, status }) => {
      // The moment the browser grants trust. Without this the agent has no way
      // to learn it is connected except by calling a tool and guessing, which
      // is why it kept re-running installation after every restart even though
      // trust is persistent. Distinct logger + `CONNECTED` prefix so it stands
      // out from routine bridge logs.
      notify('notifications/message', {
        level: 'info',
        logger: 'agentlimb-status',
        data: [
          `CONNECTED — the browser authorized this AI as "${client}" at ${at}.`,
          'Trust is saved and will be reused automatically in every later session; nothing needs to be re-paired, restarted or approved.',
          'Call the ping tool once to confirm end-to-end. When it returns a pong, tell the user "Connected" and stop any setup steps.',
        ].join(' '),
      });
    },
    onUserMessage: (text, page, browser) => {
      // Panel chat → agent. Logged immediately AND attached to the next tool
      // result, so delivery is guaranteed even mid-turn.
      notify('notifications/message', {
        level: 'info',
        logger: 'agentlimb-chat',
        data: formatUserMessage({ text, at: new Date().toISOString(), page, browser }),
      });
    },
  });
  console.error(`[agentlimb] MCP server ready — client=${name} (${CLIENT_KIND}), idle release: ${IDLE_MS > 0 ? `${Math.round(IDLE_MS / 1000)}s` : 'off'}`);
  console.error(`[agentlimb] saved trust: ${bridge.isPaired() ? 'yes' : 'no'}; live browser authorization is verified by the GRANT reply and tools/call ping`);
  // A restart restores trust silently. If the browser is already there, the
  // agent should hear about it now rather than discovering it by accident.
  if (bridge.isPaired()) {
    notify('notifications/message', {
      level: 'info',
      logger: 'agentlimb-status',
      data: `Saved pairing found for "${name}". Trust is persistent — if the browser authorizes this session you will not need to pair again. Call ping to check the live connection state.`,
    });
  }
}

/**
 * Bind a port if this host does not hold one. Concurrent calls share one start,
 * and a failed start (every port taken) is retried by the next call instead of
 * disabling the tools for the rest of the session.
 */
async function openBridge() {
  if (bridge.isRunning()) return false;
  starting ||= bridge.start().finally(() => { starting = null; });
  const port = await starting;
  console.error(`[agentlimb] bridge open on 127.0.0.1:${port}`);
  scheduleIdleCheck();
  return true;
}

/**
 * Give the port back after IDLE_MS without activity. An AI that is not paired
 * yet stays reachable: the browser has to find it before it can be authorized.
 */
function scheduleIdleCheck() {
  clearTimeout(idleTimer);
  if (!(IDLE_MS > 0) || !bridge.isRunning()) return;
  const idle = bridge.isPaired() ? bridge.idleForMs() : 0;
  if (idle >= IDLE_MS) {
    bridge.stop();
    console.error(`[agentlimb] idle for ${Math.round(idle / 1000)}s — port released, the next tool call reconnects`);
    return;
  }
  idleTimer = setTimeout(scheduleIdleCheck, Math.max(50, IDLE_MS - idle));
  idleTimer.unref?.();
}

// ── MCP stdio plumbing ────────────────────────────────────────────────────────
/**
 * A panel message always carries the page the user was looking at, so the agent
 * can answer "translate this" / "what is this" without a single round trip.
 */
function formatUserMessage(msg) {
  const browserTag = msg.browser?.label ? ` [browser: ${msg.browser.label} (${msg.browser.id})]` : '';
  const lines = [`User message from the browser side panel (${msg.at || ''})${browserTag}: ${msg.text}`];
  const page = msg.page;
  if (page) {
    lines.push('');
    lines.push(`Current tab: ${page.title || '(untitled)'} — ${page.url}`);
    if (page.restricted) {
      lines.push('(Chrome does not allow reading or controlling this page type — chrome://, the Web Store, PDF viewer, etc. Answer from the url/title only.)');
    }
    if (page.image) lines.push('(a screenshot of this exact tab is attached to this message)');
    if (page.text) {
      lines.push('Visible page text (excerpt):');
      lines.push(page.text);
    }
    if (Array.isArray(page.interactive) && page.interactive.length) {
      lines.push('Interactive elements (these refs work with computer/form_input/upload_file):');
      for (const el of page.interactive) lines.push(`- ref=${el.ref} ${el.role} "${el.name}"`);
    }
  }
  return lines.join('\n');
}

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function buildInstructions() {
  const lines = [
    'AgentLimb controls the user\'s Chrome through a local bridge.',
    '',
    'Connection state — read this before anything else:',
    '- Trust is PERSISTENT. Once the user has paired this AI, every later session (including after a restart of your software) is authorized automatically. There is no approval page and no code to paste, ever.',
    '- Therefore: whenever you are unsure whether you are connected, or the user asks anything like "are you connected", "连接", "did it work", "is it ready" — call the `ping` tool FIRST. Do not read install docs, do not run a doctor command, do not re-do configuration. One ping answers it.',
    '- A pong means end-to-end success: you can control Chrome. Reply "Connected. You can now ask me directly, for example to summarize the current page or open a webpage." and stop. Never ask for another restart, approval, or re-pairing after a successful ping.',
    '- If ping reports not authorized, ask the user to click the copy-prompt button in the AgentLimb side panel and retry the same call. If it reports no browser, ask them to keep Chrome running with the extension enabled and open the side panel once.',
    '',
    'Using the tools:',
    '- On your first browser task in a session, call `ping` then `tabs_context` once to confirm the link, then get to work.',
    '- To upload local files, call `upload_file` with local file paths (supports absolute paths, `~`, `%USERPROFILE%`, and `file://` URLs) instead of clicking `<input type="file">` with `computer` — this runs silently in background tabs without triggering an OS file dialog.',
    '- Keep `javascript_eval` scripts short and non-blocking; never put long polling or sleep loops inside `javascript_eval` (use `wait` instead).',
    '- Reply to side-panel messages with `say`; finish every browser task with `say` so the panel shows your answer.',
    '- Panel messages arrive on your next tool result and already carry the user\'s current page context.',
    '- An unused connection is released after a while and reopened automatically by the next tool call, so the first call after a pause can take a few seconds. That is normal: do not reinstall, re-pair or restart anything.',
    '- If the user presses STOP, halt further browser actions and acknowledge with `say`.',
    '- Reply in the user\'s language.',
    '',
    'Multi-browser routing (when 2+ Chrome profiles are open):',
    '- ALWAYS call `tabs_context` or `ping` with NO `browser` argument first to inspect the exact `id` and `label` of all connected authorized profiles.',
    '- NEVER guess a `browser` name from email prefixes, usernames, or memory. Always pass the exact `label` or `id` returned by `tabs_context` / `ping`. Single-browser users never need this parameter.',
    '- When multiple Chrome profiles are connected, you can control multiple browsers simultaneously or sequentially by passing `browser` on each tool call.',
    '- If multiple browsers are connected and the user\'s instruction does not specify which browser/account to operate, ask the user which browser profile they want you to use before taking action.',
  ];
  return lines.join('\n');
}

async function handleRequest(request) {  if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    if (request && request.id != null) replyError(request.id, -32600, 'Invalid JSON-RPC request');
    return;
  }

  switch (request.method) {
    case 'initialize':
      // The agent software tells us its own name here — the side panel then shows
      // "正在与 <name> 驱动浏览器" with no user input. Identify the actual MCP
      // client BEFORE the extension sees the first HELLO.
      if (!bridge) prepareBridge(request.params?.clientInfo);
      // A paired AI connects on first use. A new one must be visible right away,
      // or the copy-prompt pairing would have nothing to find.
      if (!(IDLE_MS > 0) || !bridge.isPaired()) {
        await openBridge().catch((error) => console.error(`[agentlimb] ${error.message}`));
      }
      reply(request.id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {}, logging: {} },
        serverInfo: { name: 'agentlimb', version: `${APP_VERSION}-${APP_BUILD}` },
        instructions: buildInstructions(),
      });
      mcpInitialized = true;
      return;

    case 'notifications/initialized':
    case 'initialized':
      return; // notification — no response

    case 'ping':
      reply(request.id, {});
      return;

    case 'tools/list':
      reply(request.id, {
        tools: HOST_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      });
      return;

    case 'tools/call':
      await handleToolCall(request);
      return;

    default:
      if (request.id != null) replyError(request.id, -32601, `Unsupported method: ${request.method}`);
  }
}

async function handleToolCall(request) {
  if (!bridge) {
    replyError(request.id, -32002, 'Initialize MCP before calling tools.');
    return;
  }
  const name = request.params?.name;
  const args = request.params?.arguments || {};
  const tool = HOST_TOOLS.find((t) => t.name === name);
  if (!tool) {
    replyError(request.id, -32602, `Unknown tool: ${name}`);
    return;
  }

  // `say` never touches the browser — it writes into the side panel chat, which
  // is what makes the panel a real conversation with the agent.
  if (name === 'say') {
    try {
      // Reopened just for this message: wait for the panel, or it would be
      // broadcast to nobody.
      if (await openBridge() && bridge.isPaired()) await bridge.waitReady();
      const ok = bridge.sayToUser(args.text, args.browser);
      const content = [{ type: 'text', text: ok ? 'Delivered to the user\'s side panel.' : 'Empty message ignored.' }];
      reply(request.id, { content });
    } catch (error) {
      reply(request.id, { isError: true, content: [{ type: 'text', text: formatStructuredError(error, name) }] });
    }
    return;
  }

  try {
    await openBridge();
    const { result, userMessages, browser } = await bridge.callTool(name, args);
    const grantedBrowsers = bridge.listBrowsers().filter((b) => b.authorized);
    // `ping` is the connection self-check. The pong proves the round trip; the
    // host-side snapshot proves the pairing, so one call answers "am I
    // connected?" without the agent having to infer anything.
    if (name === 'ping' && result && typeof result === 'object') {
      result.connection = bridge.connectionStatus();
    }
    if (name === 'tabs_context' && result && typeof result === 'object') {
      result.browserProfile = browser || null;
      result.connectedBrowsers = grantedBrowsers;
    }
    const content = [];
    if (result && result.image && result.image.data) {
      content.push({ type: 'image', data: result.image.data, mimeType: result.image.mimeType });
      // Screenshots also get a tiny text anchor so the agent can label them.
      content.push({ type: 'text', text: `screenshot captured (${result.image.mimeType}, q=${result.image.quality ?? 'n/a'})` });
    } else {
      content.push({ type: 'text', text: JSON.stringify(result) });
    }
    if (grantedBrowsers.length > 1) {
      const activeLabel = browser ? `${browser.label} (${browser.id})` : 'default';
      const profilesList = grantedBrowsers.map((b) => `${b.label} [id: ${b.id}]${b.active ? ' (active)' : ''}`).join(', ');
      content.push({
        type: 'text',
        text: `MULTI-BROWSER (auto): ${grantedBrowsers.length} Chrome profiles connected — ${profilesList}. This call ran on: ${activeLabel}. Pass \`browser: "<label or id>"\` on any tool call to target a specific browser. If the user did not specify which browser to operate, ask them first.`,
      });
    }
    for (const msg of userMessages || []) {
      // Screenshot of the tab the user was looking at — worth more than any text.
      if (msg.page?.image) {
        content.push({ type: 'image', data: msg.page.image, mimeType: msg.page.imageMime || 'image/jpeg' });
      }
      content.push({ type: 'text', text: formatUserMessage(msg) });
    }
    reply(request.id, { content });
  } catch (error) {
    reply(request.id, {
      isError: true,
      content: [{ type: 'text', text: formatStructuredError(error, name) }],
    });
  }
}

// ── main ──────────────────────────────────────────────────────────────────────
async function main() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let request;
    try {
      request = JSON.parse(trimmed);
    } catch (_) {
      replyError(null, -32700, 'Parse error');
      return;
    }
    handleRequest(request).catch((error) => {
      if (request.id != null) {
        replyError(request.id, -32603, error instanceof Error ? error.message : String(error));
      }
    });
  });

  if (!process.env.AGENTLIMB_STANDALONE) {
    rl.on('close', () => {
      bridge?.stop();
      process.exit(0);
    });
    process.stdin.on('end', () => { bridge?.stop(); process.exit(0); });
  } else {
    setInterval(() => {}, 60000);
  }
  process.stdin.on('error', () => { bridge?.stop(); process.exit(0); });
  process.stdout.on('error', () => { bridge?.stop(); process.exit(0); });
  process.on('SIGINT', () => { bridge?.stop(); process.exit(0); });
  process.on('SIGTERM', () => { bridge?.stop(); process.exit(0); });
  if (process.platform !== 'win32') {
    process.on('SIGHUP', () => { bridge?.stop(); process.exit(0); });
  }
}

main().catch((error) => {
  console.error(`[agentlimb] fatal: ${error.message}`);
  process.exit(1);
});
