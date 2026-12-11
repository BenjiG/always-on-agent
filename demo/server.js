'use strict';
// Demo web app for the Always-On Ops Agent. Zero dependencies.
//   node demo/server.js        → http://127.0.0.1:4747
// Serves the dashboard, launches the two skills through headless Claude Code,
// and streams the agents' activity to the browser over SSE.
//
// Beyond "run the routine", the server can: keep watch and start triage by itself when a ticket
// arrives, drop a new ticket in issues/, record a human approval in a ticket, and replay the last
// recorded routine without calling a model.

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
const RUNBOOKS_DIR = path.join(ROOT, 'runbooks');
const RECORDING_FILE = path.join(__dirname, 'recordings', 'last-run.json');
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
let watching = false; // "veille": triage starts by itself when an untriaged ticket shows up
const attempted = new Set(); // tickets the watch already sent to triage: one the agent leaves untriaged is not retried forever
let recording = null; // the routine being recorded: { startedAt, base, last, events }
let replay = null; // { timers } while a recorded routine is being replayed
let canReplay = fs.existsSync(RECORDING_FILE);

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
  record({ type: 'activity', task, kind, code, args, text });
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
  const hours = (source) => Number(source?.match(/within (\d+) hours/)?.[1]) || null;
  return { breachHours: hours(text), baseBreachHours: hours(headPolicy), drifted: headPolicy !== null && text !== headPolicy };
}

async function readState() {
  const [issues, contracts, policy, deploysRaw, runbooks] = await Promise.all([
    readIssues(),
    readContracts(),
    readPolicy(),
    fsp.readFile(path.join(ROOT, 'deploys', 'recent.json'), 'utf8'),
    fsp.readdir(RUNBOOKS_DIR),
  ]);
  return {
    issues,
    contracts,
    policy,
    deploys: JSON.parse(deploysRaw).deploys,
    runbooks: runbooks.filter((f) => f.endsWith('.md')).sort(),
    runs,
    activity,
    activityEpoch,
    watching,
    replaying: Boolean(replay),
    canReplay,
  };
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

// `ids` narrows a triage run to the tickets that just arrived (the skill takes them as its argument).
function startRun(task, ids = []) {
  if (runs[task].status === 'running') return false;
  const startedAt = new Date();
  runs[task] = { status: 'running', startedAt: startedAt.toISOString() };
  record({ type: 'run', task, run: { status: 'running' } });
  pushActivity(task, 'start', 'start', { skill: TASKS[task].skill });
  broadcast({ type: 'state' });

  const scope = ids.length ? `with the argument \`${ids.join(' ')}\` and follow it for those issues only` : 'and follow it for every applicable item';
  const prompt =
    `Invoke the \`${TASKS[task].skill}\` skill ${scope}.\n` +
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
    record({ type: 'run', task, run: { status: run.status, durationMs: run.durationMs, costUsd: run.costUsd } });
    broadcast({ type: 'state' });
    afterRun(task).catch((err) => console.error(err));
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

async function afterRun(task) {
  if (!anyRunning()) await saveRecording();
  if (task === 'triage') await wake(); // tickets that arrived while the agent was busy
}

// ---------- watch: the agent wakes up by itself ----------

const needsTriage = (issue) =>
  /^PROD-/.test(issue.id) &&
  issue.status === 'open' &&
  issue.severity == null &&
  !(issue.labels || []).some((l) => l === 'triaged' || l === 'not-an-incident');

async function wake() {
  if (!watching || replay || busy || runs.triage.status === 'running') return;
  const fresh = (await readIssues()).filter(needsTriage).map((i) => i.id).filter((id) => !attempted.has(id));
  if (!fresh.length) return;
  for (const id of fresh) attempted.add(id);
  pushActivity('triage', 'wake', 'wake', { ids: fresh.join(', ') });
  startRun('triage', fresh);
}

// ---------- new incident ----------

// Ready-made tickets in the same fictional world as the rest of the repo. Each one is written so
// that the deploy log and the runbooks have something to say about it.
const INCIDENT_PRESETS = {
  sessions: {
    title: 'Users are logged out at random after about an hour',
    reporter: 'customer-support@bts-synthetic.example',
    body: 'Steady trickle of support tickets since the 14th: users are logged out mid-session, typically 50 to 70 minutes after signing in. Every tenant we checked is affected. Login itself works and shows no errors. The session dashboard shows Redis evictions climbing through the day.',
  },
  uploads: {
    title: 'Large file uploads fail with 403 for Umbra Retail',
    reporter: 'customer-success@bts-synthetic.example',
    body: 'Enterprise customer Umbra Retail (900 seats) reports that uploads above roughly 200 MB fail with a 403 from the storage endpoint after several minutes of progress. Smaller files go through. They first noticed it on 17 May around midday UTC. Their catalogue import is blocked.',
  },
  pricing: {
    title: 'Pricing page comparison table shows the old plan names',
    reporter: 'marketing@bts-synthetic.example',
    body: 'One prospect sent a screenshot: the comparison table on the pricing page still shows the old plan names while the header shows the new ones. Purely cosmetic, checkout uses the right plans. Not reproduced by anyone else so far.',
  },
  darkmode: {
    title: 'Add a dark mode to the admin console',
    reporter: 'priya.shah@bts-synthetic.example',
    body: 'Several on-call engineers asked for a dark theme in the admin console for night shifts. Proposal: follow the OS preference by default, with a manual toggle in the user menu.',
  },
};

const clean = (value, max) => String(value ?? '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, max);

async function createIncident(body) {
  const preset = INCIDENT_PRESETS[body.preset];
  const title = preset ? preset.title : clean(body.title, 140);
  const text = preset ? preset.body : clean(body.body, 1500);
  if (!title || !text) return null;

  const issues = await readIssues();
  const { deploys } = JSON.parse(await fsp.readFile(path.join(ROOT, 'deploys', 'recent.json'), 'utf8'));
  // The repo's "present" is the latest timestamp in the data, not the wall clock: the new ticket
  // opens a few minutes after it.
  const latest = Math.max(...issues.map((i) => Date.parse(i.opened_at)), ...deploys.map((d) => Date.parse(d.deployed_at)));
  const number = Math.max(4500, ...issues.map((i) => Number(/^PROD-(\d+)$/.exec(i.id)?.[1]) || 0)) + 7;
  const issue = {
    id: `PROD-${number}`,
    title,
    status: 'open',
    severity: null,
    labels: [],
    assignee: null,
    opened_at: new Date(latest + 9 * 60_000).toISOString().replace('.000Z', 'Z'),
    reporter: preset ? preset.reporter : 'demo-audience@bts-synthetic.example',
    body: text,
    comments: [],
  };
  await fsp.writeFile(path.join(ISSUES_DIR, `${issue.id}.json`), `${JSON.stringify(issue, null, 2)}\n`);
  pushActivity('triage', 'incident', 'incident', { id: issue.id });
  return issue;
}

// ---------- human approval ----------

// A ticket the agent flagged `needs-human` waits for a person. Approving it is recorded in the
// ticket itself, like everything else: a label and a comment.
async function approve(id) {
  if (!/^PROD-\d+$/.test(String(id))) return false;
  const file = path.join(ISSUES_DIR, `${id}.json`);
  const issue = JSON.parse(await fsp.readFile(file, 'utf8'));
  const labels = Array.isArray(issue.labels) ? issue.labels : [];
  if (!labels.includes('needs-human') || labels.includes('human-approved')) return false;
  issue.labels = [...labels, 'human-approved'];
  issue.comments = [...(issue.comments || []), { author: 'human-reviewer', at: new Date().toISOString(), body: 'Approved the recommended action.' }];
  await fsp.writeFile(file, `${JSON.stringify(issue, null, 2)}\n`);
  pushActivity('triage', 'approve', 'approve', { id });
  return true;
}

// ---------- recording and replay ----------

// A full routine is recorded as it happens: what the agents did (activity), what they wrote
// (ticket files, policy) and when. Replaying it writes the same files at the same pace, so the
// page behaves exactly as during the real run, without any call to a model.

async function snapshot() {
  const issues = {};
  for (const file of (await fsp.readdir(ISSUES_DIR)).filter((f) => f.endsWith('.json')).sort()) {
    issues[file] = await fsp.readFile(path.join(ISSUES_DIR, file), 'utf8');
  }
  return { issues, policy: await fsp.readFile(POLICY_FILE, 'utf8') };
}

function record(event) {
  if (recording) recording.events.push({ t: Date.now() - recording.startedAt, ...event });
}

async function beginRecording() {
  if (recording || replay) return;
  const base = await snapshot();
  recording = { startedAt: Date.now(), base, last: { issues: { ...base.issues }, policy: base.policy }, events: [] };
}

// Compares the files with what was last recorded and records the differences.
async function recordFileChanges() {
  if (!recording) return;
  const session = recording;
  const now = await snapshot();
  if (recording !== session) return;
  for (const [file, content] of Object.entries(now.issues)) {
    if (session.last.issues[file] === content) continue;
    try {
      JSON.parse(content); // a half-written file is picked up on the next change
    } catch {
      continue;
    }
    session.last.issues[file] = content;
    record({ type: 'issue', file, content });
  }
  for (const file of Object.keys(session.last.issues)) {
    if (file in now.issues) continue;
    delete session.last.issues[file];
    record({ type: 'remove', file });
  }
  if (now.policy !== session.last.policy) {
    session.last.policy = now.policy;
    record({ type: 'policy', content: now.policy });
  }
}

async function saveRecording() {
  if (!recording) return;
  await recordFileChanges();
  const { startedAt, base, events } = recording;
  recording = null;
  await fsp.mkdir(path.dirname(RECORDING_FILE), { recursive: true });
  await fsp.writeFile(RECORDING_FILE, JSON.stringify({ version: 1, recordedAt: new Date(startedAt).toISOString(), base, events }));
  canReplay = true;
  broadcast({ type: 'state' });
}

async function restore(base) {
  for (const file of (await fsp.readdir(ISSUES_DIR)).filter((f) => f.endsWith('.json'))) {
    if (!(file in base.issues)) await fsp.unlink(path.join(ISSUES_DIR, file));
  }
  for (const [file, content] of Object.entries(base.issues)) await fsp.writeFile(path.join(ISSUES_DIR, file), content);
  await fsp.writeFile(POLICY_FILE, base.policy);
}

const issueFile = (file) => (/^[\w.-]+\.json$/.test(file) ? path.join(ISSUES_DIR, file) : null);

function replayEvent(event) {
  if (event.type === 'activity') {
    pushActivity(event.task, event.kind, event.code, event.args, event.text);
  } else if (event.type === 'run' && Object.hasOwn(TASKS, event.task)) {
    const previous = runs[event.task];
    runs[event.task] = event.run.status === 'running'
      ? { status: 'running', startedAt: new Date().toISOString() }
      : { ...previous, ...event.run, endedAt: new Date().toISOString() };
    broadcast({ type: 'state' });
  } else if (event.type === 'issue' && issueFile(event.file)) {
    fsp.writeFile(issueFile(event.file), event.content).catch((err) => console.error(err));
  } else if (event.type === 'remove' && issueFile(event.file)) {
    fsp.unlink(issueFile(event.file)).catch(() => {});
  } else if (event.type === 'policy') {
    fsp.writeFile(POLICY_FILE, event.content).catch((err) => console.error(err));
  }
}

async function startReplay(speed) {
  const saved = JSON.parse(await fsp.readFile(RECORDING_FILE, 'utf8'));
  replay = { timers: [] };
  await restore(saved.base);
  clearRuns();
  broadcast({ type: 'state' });
  const lead = 1200; // let the page show the untriaged tickets before the agents start
  let end = lead;
  for (const event of saved.events) {
    const at = lead + event.t / speed;
    end = Math.max(end, at);
    replay.timers.push(setTimeout(() => replayEvent(event), at));
  }
  replay.timers.push(setTimeout(() => {
    replay = null;
    // Whatever the recording left untriaged stays that way: the watch must not start a real run for it.
    readIssues().then((issues) => { for (const issue of issues) attempted.add(issue.id); broadcast({ type: 'state' }); });
  }, end + 400));
}

function stopReplay() {
  if (!replay) return;
  for (const timer of replay.timers) clearTimeout(timer);
  replay = null;
}

function clearRuns() {
  for (const task of Object.keys(TASKS)) runs[task] = { status: 'idle' };
  activity = [];
  activityEpoch += 1;
  issueCache.clear();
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
  clearRuns();
  attempted.clear();
  recording = null;
}

// Serialises the state-changing endpoints: a run must not start while a reset is rewriting issues/.
async function exclusive(res, action) {
  if (busy || replay || anyRunning()) return sendJson(res, 409, { code: 'busy', error: 'A routine is already running.' });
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
        // Only the full routine is recorded: it is the one worth replaying.
        if (tasks.length === Object.keys(TASKS).length) await beginRecording();
        tasks.forEach((task) => startRun(task));
        return sendJson(res, 202, { started: tasks });
      });
    }
    if (url.pathname === '/api/watch') {
      watching = Boolean(body.on);
      broadcast({ type: 'state' });
      await wake();
      return sendJson(res, 200, { watching });
    }
    if (url.pathname === '/api/incident') {
      if (busy || replay) return sendJson(res, 409, { code: 'busy', error: 'A routine is already running.' });
      const issue = await createIncident(body);
      if (!issue) return sendJson(res, 400, { code: 'incidentEmpty', error: 'A title and a description are required.' });
      return sendJson(res, 201, { id: issue.id });
    }
    if (url.pathname === '/api/approve') {
      return exclusive(res, async () => {
        if (!(await approve(body.id).catch(() => false))) return sendJson(res, 409, { code: 'notAwaiting', error: 'This ticket is not waiting for approval.' });
        return sendJson(res, 200, { ok: true });
      });
    }
    if (url.pathname === '/api/replay') {
      if (!canReplay) return sendJson(res, 409, { code: 'noRecording', error: 'No recorded routine yet.' });
      return exclusive(res, async () => {
        await startReplay(Math.min(4, Math.max(0.5, Number(body.speed) || 1)));
        return sendJson(res, 202, { replaying: true });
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
      stopReplay(); // a replay can be cut short; a real run cannot
      if (!children.size) clearRuns(); // runs shown as "running" by a replay have no process behind them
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
    timer = setTimeout(() => {
      broadcast({ type: 'state' });
      recordFileChanges().then(wake).catch((err) => console.error(err));
    }, 150);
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
