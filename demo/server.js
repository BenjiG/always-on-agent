'use strict';
// Demo web app for the Always-On Ops Agent. Zero dependencies.
//   node demo/server.js        → http://127.0.0.1:4747
// Serves the dashboard, launches the two skills through headless Claude Code,
// and streams the agents' activity to the browser over SSE.

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileP = promisify(execFile);

const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(__dirname, 'public');
const ISSUES_DIR = path.join(ROOT, 'issues');
const POLICY_FILE = path.join(ROOT, 'compliance-policy.md');
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 4747;
const CLAUDE_BIN = process.env.DEMO_CLAUDE_BIN || 'claude';
const RUN_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_ACTIVITY = 400;

const TASKS = {
  triage: { skill: 'triage-incidents' },
  compliance: { skill: 'compliance-scan' },
};

// Everything under public/ with one of these extensions is served (page, 3D scene, vendored three.js).
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.glb': 'model/gltf-binary',
};

// ---------- state ----------

const runs = {};
for (const task of Object.keys(TASKS)) runs[task] = { status: 'idle' };
const children = new Map(); // task → ChildProcess
let activity = [];
let activitySeq = 0;
let activityEpoch = 0; // bumped on reset so clients drop the entries they hold
let busy = false;
const clients = new Set();
const issueCache = new Map(); // filename → last successfully parsed issue
let headPolicy = null;

const normalize = (text) => text.replace(/\r\n/g, '\n');
const anyRunning = () => Object.values(runs).some((r) => r.status === 'running');

function broadcast(event) {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) res.write(payload);
}

// The page speaks French or English: events go out as a code and its arguments, and the page
// builds the sentence (`act.<code>` in public/i18n.js). Only the agents' own words are sent as text.
function pushActivity(task, kind, code, args = {}, text = '') {
  const entry = { seq: ++activitySeq, at: new Date().toISOString(), task, kind, code, args, text };
  activity.push(entry);
  if (activity.length > MAX_ACTIVITY) activity = activity.slice(-MAX_ACTIVITY);
  broadcast({ type: 'activity', entry });
}

async function readIssues() {
  const files = (await fsp.readdir(ISSUES_DIR)).filter((f) => f.endsWith('.json')).sort();
  for (const cached of [...issueCache.keys()]) {
    if (!files.includes(cached)) issueCache.delete(cached);
  }
  for (const file of files) {
    try {
      issueCache.set(file, JSON.parse(await fsp.readFile(path.join(ISSUES_DIR, file), 'utf8')));
    } catch {
      // The agent may be mid-write: keep the last good copy until the file parses again.
    }
  }
  return files.filter((f) => issueCache.has(f)).map((f) => issueCache.get(f));
}

async function readContracts() {
  const dir = path.join(ROOT, 'contracts');
  const files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.md')).sort();
  return Promise.all(
    files.map(async (file) => {
      const text = await fsp.readFile(path.join(dir, file), 'utf8');
      const m = text.match(/\*\*Counterparty:\*\*\s*([^\r\n(]+)/);
      return { file, vendor: m ? m[1].trim() : file.replace(/\.md$/, '') };
    }),
  );
}

async function readPolicy() {
  const text = normalize(await fsp.readFile(POLICY_FILE, 'utf8'));
  const m = text.match(/within (\d+) hours/);
  return { breachHours: m ? Number(m[1]) : null, drifted: headPolicy !== null && text !== headPolicy };
}

async function readState() {
  const [issues, contracts, policy, deploysRaw] = await Promise.all([
    readIssues(),
    readContracts(),
    readPolicy(),
    fsp.readFile(path.join(ROOT, 'deploys', 'recent.json'), 'utf8'),
  ]);
  return { issues, contracts, policy, deploys: JSON.parse(deploysRaw).deploys, runs, activity, activityEpoch };
}

// ---------- agent runs ----------

function rel(p) {
  if (typeof p !== 'string') return '';
  const r = path.isAbsolute(p) ? path.relative(ROOT, p) : p;
  return r.split(path.sep).join('/');
}

function describeTool(name, input = {}) {
  switch (name) {
    case 'Read':
      return ['read', 'read', { path: rel(input.file_path) }];
    case 'Edit':
    case 'Write':
      return ['write', 'write', { path: rel(input.file_path) }];
    case 'Glob':
      return ['read', 'list', { pattern: input.pattern || '' }];
    case 'Grep':
      return ['read', 'search', { pattern: input.pattern || '' }];
    case 'Skill':
      return ['skill', 'skill', { skill: input.skill || '' }];
    default:
      return ['tool', 'tool', { name }];
  }
}

function handleStreamLine(task, line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
    for (const block of msg.message.content) {
      if (block?.type === 'tool_use') {
        pushActivity(task, ...describeTool(block.name, block.input || {}));
      } else if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        // Keep the feed readable: first paragraph only (final reports are long markdown).
        const text = block.text.trim().split(/\n\s*\n/)[0].replace(/[*`#]/g, '');
        pushActivity(task, 'text', null, {}, text.length > 280 ? `${text.slice(0, 280)}…` : text);
      }
    }
  } else if (msg.type === 'result') {
    const run = runs[task];
    run.costUsd = msg.total_cost_usd;
    run.summary = typeof msg.result === 'string' ? msg.result : '';
    run.agentError = Boolean(msg.is_error);
  }
}

function startRun(task) {
  if (runs[task].status === 'running') return false;
  const startedAt = new Date();
  runs[task] = { status: 'running', startedAt: startedAt.toISOString() };
  pushActivity(task, 'start', 'start', { skill: TASKS[task].skill });
  broadcast({ type: 'state' });

  const prompt =
    `Invoke the \`${TASKS[task].skill}\` skill and follow it for every applicable item.\n` +
    `Current UTC time: ${startedAt.toISOString()}.\n` +
    'This is an unattended routine run: do not ask questions, and do not run shell commands.';

  // Avoid the child believing it is nested inside the session that launched this server.
  const env = { ...process.env };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;

  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'default'];
  if (process.env.DEMO_MODEL) args.push('--model', process.env.DEMO_MODEL);

  let buffer = '';
  let stderr = '';
  let finished = false;
  let timer = null;

  const finish = (ok, code, args) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    children.delete(task);
    const run = runs[task];
    run.status = ok && !run.agentError ? 'done' : 'error';
    run.endedAt = new Date().toISOString();
    run.durationMs = Date.now() - startedAt.getTime();
    pushActivity(task, run.status === 'done' ? 'end' : 'error', code, args);
    broadcast({ type: 'state' });
  };

  let child;
  try {
    // No shell: the binary must be a real executable (not an npm .cmd shim on Windows).
    child = spawn(CLAUDE_BIN, args, { cwd: ROOT, env, windowsHide: true });
  } catch (err) {
    finish(false, 'launchError', { bin: CLAUDE_BIN, message: err.message });
    return true;
  }
  children.set(task, child);

  timer = setTimeout(() => {
    child.kill();
    finish(false, 'timeout');
  }, RUN_TIMEOUT_MS);

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) handleStreamLine(task, line);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-2000);
  });
  child.on('error', (err) => finish(false, 'launchError', { bin: CLAUDE_BIN, message: err.message }));
  child.on('close', (code) => {
    if (buffer.trim()) handleStreamLine(task, buffer.trim());
    if (code === 0) finish(true, 'done');
    else finish(false, 'failed', { code, detail: stderr.trim().slice(-300) });
  });
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  return true;
}

async function applyDrift() {
  const before = await fsp.readFile(POLICY_FILE, 'utf8');
  const after = before.replace('within 72 hours', 'within 12 hours').replace('>72 hours', '>12 hours');
  if (after === before) return false;
  await fsp.writeFile(POLICY_FILE, after);
  pushActivity('compliance', 'drift', 'drift');
  return true;
}

async function resetData() {
  await execFileP('git', ['checkout', 'HEAD', '--', 'issues', 'compliance-policy.md'], { cwd: ROOT });
  await execFileP('git', ['clean', '-f', '--', 'issues'], { cwd: ROOT });
  for (const task of Object.keys(TASKS)) runs[task] = { status: 'idle' };
  activity = [];
  activityEpoch += 1;
  issueCache.clear();
}

// Serialises the state-changing endpoints: a run must not start while a reset is rewriting issues/.
async function exclusive(res, action) {
  if (busy || anyRunning()) return sendJson(res, 409, { code: 'busy', error: 'A routine is already running.' });
  busy = true;
  try {
    return await action();
  } finally {
    busy = false;
  }
}

// ---------- http ----------

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 10_000) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function handle(req, res) {
  // Local-only tool: reject DNS-rebinding and cross-site requests.
  const host = (req.headers.host || '').replace(/:\d+$/, '');
  if (host !== '127.0.0.1' && host !== 'localhost') return sendJson(res, 403, { error: 'forbidden host' });
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET') {
    if (url.pathname === '/api/state') return sendJson(res, 200, await readState());
    if (url.pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    // Static files. path.join resolves any "..", so a path that leaves public/ fails the prefix test.
    const file = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname);
    const type = MIME[path.extname(file)];
    const body = type && file.startsWith(PUBLIC + path.sep) ? await fsp.readFile(file).catch(() => null) : null;
    if (!body) return sendJson(res, 404, { error: 'not found' });
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    return res.end(body);
  }

  if (req.method === 'POST') {
    // A custom header forces a CORS preflight, which this server never grants.
    if (req.headers['x-demo'] !== '1') return sendJson(res, 403, { error: 'missing x-demo header' });
    const body = await readBody(req);

    if (url.pathname === '/api/run') {
      const tasks = Array.isArray(body.tasks) ? body.tasks.filter((t) => Object.hasOwn(TASKS, t)) : [];
      if (!tasks.length) return sendJson(res, 400, { error: 'no valid task' });
      return exclusive(res, async () => {
        tasks.forEach(startRun);
        return sendJson(res, 202, { started: tasks });
      });
    }
    if (url.pathname === '/api/drift') {
      return exclusive(res, async () => {
        if (!(await applyDrift())) return sendJson(res, 409, { code: 'alreadyDrifted', error: 'The policy has already been changed.' });
        startRun('compliance');
        return sendJson(res, 202, { started: ['compliance'] });
      });
    }
    if (url.pathname === '/api/reset') {
      return exclusive(res, async () => {
        await resetData();
        broadcast({ type: 'state' });
        return sendJson(res, 200, { ok: true });
      });
    }
    return sendJson(res, 404, { error: 'not found' });
  }

  return sendJson(res, 405, { error: 'method not allowed' });
}

// ---------- boot ----------

function watch() {
  let timer = null;
  const notify = () => {
    clearTimeout(timer);
    timer = setTimeout(() => broadcast({ type: 'state' }), 150);
  };
  fs.watch(ISSUES_DIR, notify);
  fs.watch(ROOT, (_event, filename) => {
    if (filename === path.basename(POLICY_FILE)) notify();
  });
}

async function main() {
  try {
    const { stdout } = await execFileP('git', ['show', 'HEAD:compliance-policy.md'], { cwd: ROOT });
    headPolicy = normalize(stdout);
  } catch {
    headPolicy = null; // not a git checkout: drift detection is disabled
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!res.headersSent) sendJson(res, 500, { error: err.message });
      else res.end();
    });
  });
  const heartbeat = setInterval(() => {
    for (const res of clients) res.write(': ping\n\n');
  }, 25_000);

  const shutdown = () => {
    clearInterval(heartbeat);
    for (const child of children.values()) child.kill();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  server.on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? `Port ${PORT} déjà utilisé — relancez avec PORT=<autre port>.` : err);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    watch();
    console.log(`Always-On Ops Agent — démo : http://${HOST}:${PORT}`);
  });
}

main();
