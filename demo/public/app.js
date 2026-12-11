'use strict';

const $ = (sel) => document.querySelector(sel);
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Every label shown to the user comes from i18n.js (`t`); these are the keys it is looked up by.
const RULES = ['data-residency', 'audit-rights', 'termination', 'liability-cap', 'subprocessors', 'breach-notification', 'governing-law'];
const CELL_ICON = { violation: '✕', ambiguous: '!', compliant: '✓', pending: '…', unknown: '–' };
const DAY = 86_400_000;

const taskLabel = (task) => (I18n.has(`task.${task}`) ? t(`task.${task}`) : task);
const severityLabel = (sev) => (I18n.has(`sev.${sev}`) ? t(`sev.${sev}`) : sev);
const ruleLabel = (rule) => (I18n.has(`rule.${rule}`) ? t(`rule.${rule}`) : rule);

let fmtDateTime;
let fmtDay;
let fmtClock;
function setLocale() {
  fmtDateTime = new Intl.DateTimeFormat(I18n.locale, { timeZone: 'UTC', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  fmtDay = new Intl.DateTimeFormat(I18n.locale, { timeZone: 'UTC', day: 'numeric', month: 'short' });
  fmtClock = new Intl.DateTimeFormat(I18n.locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
setLocale();
const when = (iso) => `${fmtDateTime.format(new Date(iso))} UTC`;

let state = null;
let view = null;
let firstRender = true;
let selectedCell = null;
let bannerTimer = null;
const signatures = {};
const issueHashes = new Map();
const cellKinds = new Map();
const seenLinks = new Set();
const openTickets = new Set();
const tileValues = new Map();

// ---------- derive ----------

function parseFields(body) {
  const fields = [];
  const re = /\*\*([^*\n]+?):\*\*[ \t]*([\s\S]*?)(?=\n\s*\*\*[^*\n]+?:\*\*|$)/g;
  let m;
  while ((m = re.exec(body))) fields.push({ key: m[1].trim(), value: m[2].trim() });
  return fields.length ? fields : [{ key: t('tk.analysis'), value: body.trim() }];
}

// The triage skill writes deploys as "<service> <version> (<note>)" entries separated by ";", both
// for the ones it suspects and for the ones it ruled out. Returns the deploys named, with their note.
function deploysNamed(text, deploys) {
  const named = [];
  for (const entry of text.split(';')) {
    const e = entry.trim();
    const deploy = deploys.find((d) => {
      const prefix = `${d.service} ${d.version}`;
      return e.startsWith(prefix) && !/^(\d|\.\d)/.test(e.slice(prefix.length));
    });
    if (deploy && !named.some((n) => n.deploy === deploy)) named.push({ deploy, note: e.match(/\(([^)]*)\)/)?.[1].trim() || '' });
  }
  return named;
}

// The agent's analysis is its last comment written with `**Key:**` fields. A later comment (a human
// approval, for instance) does not replace it.
function lastAnalysis(issue) {
  const comments = [...(issue.comments || [])].reverse().filter((c) => c && typeof c.body === 'string');
  const comment = comments.find((c) => /\*\*[^*\n]+?:\*\*/.test(c.body)) || comments.find((c) => c.author !== 'human-reviewer') || comments[0];
  return comment ? parseFields(comment.body) : [];
}

function derive(s) {
  const prod = s.issues.filter((i) => /^PROD-/.test(i.id));
  const comp = s.issues.filter((i) => /^COMP-/.test(i.id));

  const tickets = prod.map((issue) => {
    const labels = Array.isArray(issue.labels) ? issue.labels : [];
    const fields = lastAnalysis(issue);
    const field = (name) => fields.find((f) => f.key.toLowerCase() === name)?.value || '';
    const suspected = deploysNamed(field('suspected deploy'), s.deploys);
    return {
      issue,
      labels,
      fields,
      triaged: issue.severity != null || labels.includes('triaged') || labels.includes('not-an-incident'),
      suspects: suspected.map((n) => n.deploy),
      suspected,
      ruledOut: deploysNamed(field('ruled out'), s.deploys).filter((n) => !suspected.some((x) => x.deploy === n.deploy)),
      runbook: field('runbook').match(/runbooks\/([\w.-]+\.md)/)?.[1] || null,
      // Flagged for a person by the agent, and not approved yet.
      awaiting: labels.includes('needs-human') && !labels.includes('human-approved'),
      lowConfidence: /^low/i.test(field('confidence')),
      customerDraft: field('customer update draft'),
      related: (field('related').match(/PROD-\d+/g) || []).filter((id) => id !== issue.id && prod.some((p) => p.id === id)),
    };
  });

  const relatedPairs = new Map();
  for (const tk of tickets) {
    for (const other of tk.related) relatedPairs.set([tk.issue.id, other].sort().join('|'), [tk.issue.id, other].sort());
  }

  const cells = new Map();
  for (const issue of comp) {
    if (issue.status !== 'open') continue;
    const labels = Array.isArray(issue.labels) ? issue.labels : [];
    const file = String(issue.body || '').match(/contracts\/([\w.-]+\.md)/)?.[1];
    const rule = labels.find((l) => l.startsWith('rule:'))?.slice(5);
    if (!file || !rule) continue;
    const key = `${file}|${rule}`;
    const kind = labels.includes('needs-human') ? 'ambiguous' : 'violation';
    if (!cells.has(key) || kind === 'violation') cells.set(key, { kind, issue });
  }
  const scanStatus = s.runs.compliance.status;
  // "Conforme" is only claimed for a scan that ran to completion in this server session.
  const fallback = scanStatus === 'running' ? 'pending' : scanStatus === 'done' ? 'compliant' : 'unknown';

  return { tickets, relatedPairs: [...relatedPairs.values()], cells, fallback, comp };
}

// ---------- rendering helpers ----------

function setSection(name, signature, render) {
  if (signatures[name] === signature) return;
  signatures[name] = signature;
  render();
}

const stateLabel = (tk) => t(tk.triaged ? 'state.other' : 'state.untriaged');
const th = (...keys) => keys.map((key) => `<th>${esc(t(`th.${key}`))}</th>`).join('');

function inline(text) {
  return esc(text)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\n/g, '<br>');
}

function fieldList(fields) {
  return `<dl>${fields.map((f) => `<dt>${esc(f.key)}</dt><dd>${inline(f.value)}</dd>`).join('')}</dl>`;
}

function duration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function showBanner(message) {
  const el = $('#banner');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => (el.hidden = true), 7000);
}

// ---------- header & tiles ----------

function renderHeader() {
  const runs = state.runs;
  const running = Object.values(runs).some((r) => r.status === 'running');
  const parts = Object.entries(runs)
    .filter(([, r]) => r.status !== 'idle')
    .map(([task, r]) => {
      if (r.status === 'running') return t('status.running', { task: taskLabel(task), time: duration(Date.now() - new Date(r.startedAt)) });
      if (r.status === 'error') return t('status.error', { task: taskLabel(task) });
      return t('status.done', { task: taskLabel(task), time: duration(r.durationMs) });
    });
  if (state.replaying) parts.unshift(t('status.replay'));
  $('#status-line').textContent = parts.length ? parts.join('  ·  ') : t(state.watching ? 'status.watching' : 'status.idle');
  $('#btn-watch').setAttribute('aria-pressed', String(state.watching));
  $('#btn-replay').disabled = running || state.replaying || !state.canReplay;
  $('#btn-incident').disabled = state.replaying;
  $('#pulse').classList.toggle('watch', state.watching && !running);
  $('#pulse').classList.toggle('on', running);
  $('#btn-run').disabled = running;
  $('#btn-reset').disabled = running;
  $('#btn-drift').disabled = running || state.policy.drifted;
  $('#activity-sub').textContent = t(running
    ? 'act.sub.running'
    : Object.values(runs).some((r) => r.status === 'error')
      ? 'act.sub.error'
      : parts.length
      ? 'act.sub.done'
      : 'act.sub.none');
}

function renderTiles() {
  const { tickets, relatedPairs, cells, comp } = view;
  const triaged = tickets.filter((tk) => tk.triaged).length;
  const linked = tickets.filter((tk) => tk.suspects.length).length;
  const violations = [...cells.values()].filter((c) => c.kind === 'violation').length;
  const human =
    tickets.filter((tk) => tk.labels.includes('needs-human')).length +
    comp.filter((i) => i.status === 'open' && (i.labels || []).includes('needs-human')).length;
  const checks = state.contracts.length * RULES.length;
  const others = tickets.filter((x) => x.labels.includes('not-an-incident')).length;
  const tiles = [
    ['triaged', `${triaged}<small> / ${tickets.length}</small>`, triaged ? t('tile.triaged.hint', { n: others }) : t('tile.triaged.wait')],
    ['linked', linked, relatedPairs.length ? t('tile.linked.hint', { n: relatedPairs.length }) : ''],
    ['violations', violations, view.fallback === 'unknown' ? t(cells.size ? 'tile.violations.stale' : 'tile.violations.none') : view.fallback === 'pending' ? t('tile.violations.pending') : t('tile.violations.of', { n: checks })],
    ['human', human, human ? t('tile.human.hint') : ''],
  ];
  $('#tiles').innerHTML = tiles
    .map(([id, value, hint]) => {
      // A figure that just changed pops, so the eye catches what the agents moved.
      const bump = !firstRender && tileValues.has(id) && tileValues.get(id) !== String(value);
      tileValues.set(id, String(value));
      return `<div class="tile"><div class="label">${esc(t(`tile.${id}`))}</div><div class="value${bump ? ' bump' : ''}">${value}</div><div class="hint">${esc(hint)}</div></div>`;
    })
    .join('');
}

// ---------- centre de tri ----------

// The 3D scene is an ES module (triage-view.js): it reads this model and listens for the event.
function publishTriage() {
  const key = (d) => `${d.service} ${d.version}`;
  window.triageModel = {
    tickets: [...view.tickets]
      .sort((a, b) => new Date(a.issue.opened_at) - new Date(b.issue.opened_at))
      .map((tk) => ({
        id: tk.issue.id,
        kind: tk.labels.includes('not-an-incident') ? 'other' : 'incident',
        severity: tk.issue.severity,
        triaged: tk.triaged,
        hold: tk.awaiting,
        labels: tk.labels,
        deploys: tk.suspected.map((n) => ({ key: key(n.deploy), note: n.note })),
        ruledOut: tk.ruledOut.map((n) => ({ key: key(n.deploy), note: n.note })),
        runbook: tk.runbook,
      })),
    deploys: [...state.deploys]
      .sort((a, b) => new Date(a.deployed_at) - new Date(b.deployed_at))
      .map((d) => ({ key: key(d), service: d.service, version: d.version, deployedAt: d.deployed_at })),
    runbooks: state.runbooks.map((file) => ({ key: file, label: file.replace(/\.md$/, '') })),
    pairs: view.relatedPairs,
    agent: { active: state.runs.triage.status === 'running', watching: state.watching },
    text: { other: t('sticker.other'), sameCause: t('scene.sameCause'), awaiting: t('scene.awaiting') },
  };
  document.dispatchEvent(new Event('triage-model'));
}

// What the agent is doing right now, for the 3D scene: it flies to the file it reads or writes.
function publishActivity(entry) {
  if (entry.task !== 'triage' || !['read', 'write', 'search', 'list'].includes(entry.code)) return;
  document.dispatchEvent(new CustomEvent('triage-activity', { detail: { code: entry.code, path: entry.args?.path || entry.args?.pattern || '' } }));
}

// ---------- overlays on the 3D stage: ticket detail, approvals, end-of-run summary ----------

let selected = null; // { type: 'ticket' | 'deploy', key } picked in the 3D scene
let slateDismissed = false;

function approveButton(tk, label) {
  return `<button class="btn primary small" data-approve="${esc(tk.issue.id)}">${esc(label)}</button>`;
}

function renderInfo() {
  const el = $('#triage-info');
  const tk = selected?.type === 'ticket' && view.tickets.find((x) => x.issue.id === selected.key);
  const deploy = selected?.type === 'deploy' && state.deploys.find((d) => `${d.service} ${d.version}` === selected.key);
  el.hidden = !tk && !deploy;
  if (tk) {
    const { issue } = tk;
    const sev = issue.severity;
    const wanted = ['assessment', 'suspected deploy', 'ruled out', 'runbook', 'recommended action', 'confidence'];
    const fields = tk.fields.filter((f) => wanted.includes(f.key.toLowerCase()));
    el.innerHTML = `<button class="info-close" data-close aria-label="${esc(t('info.close'))}">✕</button>
      <div class="ticket-top"><span class="ticket-id">${esc(issue.id)}</span>${
        sev ? `<span class="badge"><span class="dot sev-${esc(sev)}"></span>${esc(severityLabel(sev))}</span>` : `<span class="badge pending">${esc(t(tk.triaged ? 'tk.other' : 'tk.untriaged'))}</span>`
      }</div>
      <h3>${esc(issue.title)}</h3>
      ${tk.triaged ? fieldList(fields.length ? fields : tk.fields) : `<p class="sub">${esc(t('info.untriaged'))}</p>`}
      ${tk.awaiting ? approveButton(tk, t('tk.approve')) : ''}`;
  } else if (deploy) {
    el.innerHTML = `<button class="info-close" data-close aria-label="${esc(t('info.close'))}">✕</button>
      <div class="ticket-top"><span class="ticket-id">${esc(t('info.deploy'))}</span></div>
      <h3>${esc(`${deploy.service} ${deploy.version}`)}</h3>
      ${fieldList([
        { key: t('th.deployed'), value: when(deploy.deployed_at) },
        { key: t('th.summary'), value: deploy.summary },
        { key: t('info.files'), value: (deploy.files_changed || []).join(', ') },
        { key: t('th.rollback'), value: deploy.rollback_available ? t('tl.rollback.yes', { version: deploy.last_known_good }) : t('tl.rollback.no') },
      ])}`;
  }
}

function renderAwaiting() {
  const waiting = view.tickets.filter((tk) => tk.awaiting);
  const el = $('#triage-await');
  el.hidden = waiting.length === 0;
  el.innerHTML = `<span>${esc(t('await.prompt', { n: waiting.length }))}</span>${waiting.map((tk) => approveButton(tk, t('await.approve', { id: tk.issue.id }))).join('')}`;
}

// The run in figures, once the agents are done.
function renderSlate() {
  const el = $('#triage-slate');
  const runs = Object.values(state.runs);
  const finished = runs.filter((r) => r.status === 'done' || r.status === 'error');
  const running = runs.some((r) => r.status === 'running');
  if (running) slateDismissed = false;
  el.hidden = running || !finished.length || slateDismissed;
  if (el.hidden) return;
  const { tickets, relatedPairs, cells } = view;
  const cost = finished.reduce((sum, r) => sum + (r.costUsd || 0), 0);
  const wall = Math.max(...finished.map((r) => +new Date(r.endedAt))) - Math.min(...finished.map((r) => +new Date(r.startedAt)));
  const facts = [
    t('slate.triaged', { n: tickets.filter((tk) => tk.triaged).length, total: tickets.length }),
    t('slate.linked', { n: tickets.filter((tk) => tk.suspects.length).length }),
    relatedPairs.length ? t('slate.pairs', { n: relatedPairs.length }) : '',
    cells.size ? t('slate.findings', { n: cells.size }) : '',
    Number.isFinite(wall) ? t('slate.duration', { time: duration(wall) }) : '',
    cost > 0 ? t('slate.cost', { cost: new Intl.NumberFormat(I18n.locale, { style: 'currency', currency: 'USD' }).format(cost) }) : '',
  ].filter(Boolean);
  el.innerHTML = `<strong>${esc(t('slate.title'))}</strong>${facts.map((f) => `<span>${esc(f)}</span>`).join('')}<button class="info-close" data-close aria-label="${esc(t('info.close'))}">✕</button>`;
}

// ---------- timeline ----------

function renderTimeline() {
  const el = $('#timeline');
  const { tickets, relatedPairs } = view;
  const W = Math.max(el.clientWidth, 560);
  const M = { l: 172, r: 30, t: 64, b: 30 };
  const RH = 38;

  const deploys = [...state.deploys].sort((a, b) => new Date(b.deployed_at) - new Date(a.deployed_at));
  const services = [...new Set(deploys.map((d) => d.service))];
  const times = [...deploys.map((d) => +new Date(d.deployed_at)), ...tickets.map((tk) => +new Date(tk.issue.opened_at))];
  if (!times.length) {
    el.innerHTML = `<p class="sub">${esc(t('tl.empty'))}</p>`;
    return;
  }
  const t0 = Math.floor(Math.min(...times) / DAY) * DAY;
  const t1 = (Math.floor(Math.max(...times) / DAY) + 1) * DAY;
  const days = Math.round((t1 - t0) / DAY);
  const plotW = W - M.l - M.r;
  const x = (iso) => M.l + ((new Date(iso) - t0) / (t1 - t0)) * plotW;
  const rowY = (i) => M.t + i * RH;
  const ticketY = rowY(0);
  const bottom = rowY(services.length) + RH / 2;
  const H = bottom + M.b;
  const dayW = plotW / days;
  const shortIds = dayW * 0.7 < 100;
  const suspectKeys = new Set(tickets.flatMap((tk) => tk.suspects.map((d) => `${d.service} ${d.version}`)));
  const ticketX = new Map(tickets.map((tk) => [tk.issue.id, x(tk.issue.opened_at)]));

  let svg = `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="group" aria-label="${esc(t('tl.aria'))}">`;

  // grid, axis, row labels
  const tickEvery = dayW < 46 ? 2 : 1;
  for (let d = 0; d <= days; d++) {
    const gx = M.l + d * dayW;
    svg += `<line class="tl-grid" x1="${gx}" x2="${gx}" y1="${ticketY - RH / 2}" y2="${bottom}"/>`;
    if (d % tickEvery === 0) svg += `<text class="tl-tick" x="${gx}" y="${bottom + 18}" text-anchor="middle">${esc(fmtDay.format(new Date(t0 + d * DAY)))}</text>`;
  }
  svg += `<line class="tl-axis" x1="${M.l}" x2="${W - M.r}" y1="${bottom}" y2="${bottom}"/>`;
  svg += `<line class="tl-row" x1="0" x2="${W - M.r}" y1="${ticketY + RH / 2}" y2="${ticketY + RH / 2}"/>`;
  svg += `<text class="tl-rowlabel strong" x="0" y="${ticketY + 4}">${esc(t('tl.tickets'))}</text>`;
  services.forEach((service, i) => {
    svg += `<text class="tl-rowlabel" x="0" y="${rowY(i + 1) + 4}">${esc(service)}</text>`;
  });

  // links (under the marks)
  const linkClass = (key, base) => {
    const fresh = !seenLinks.has(key) && !firstRender;
    seenLinks.add(key);
    return fresh ? `${base} draw` : base;
  };
  for (const tk of tickets) {
    for (const d of tk.suspects) {
      const tx = ticketX.get(tk.issue.id);
      const dx = x(d.deployed_at);
      const dy = rowY(services.indexOf(d.service) + 1);
      const mid = (ticketY + dy) / 2;
      svg += `<path class="${linkClass(`c|${tk.issue.id}|${d.service}`, tk.lowConfidence ? 'tl-cause weak' : 'tl-cause')}" pathLength="1" d="M${tx} ${ticketY + 9}C${tx} ${mid} ${dx} ${mid} ${dx} ${dy - 8}"/>`;
    }
  }
  for (const [a, b] of relatedPairs) {
    const xa = ticketX.get(a);
    const xb = ticketX.get(b);
    const y = ticketY - 27;
    svg += `<path class="${linkClass(`r|${a}|${b}`, 'tl-related')}" pathLength="1" d="M${xa} ${y}Q${(xa + xb) / 2} ${y - 28} ${xb} ${y}"/>`;
    svg += `<text class="tl-related-label" x="${(xa + xb) / 2}" y="${y - 19}" text-anchor="middle">${esc(t('tl.sameLabel'))}</text>`;
  }

  // deploy marks
  for (const d of deploys) {
    const dx = x(d.deployed_at);
    const dy = rowY(services.indexOf(d.service) + 1);
    const suspect = suspectKeys.has(`${d.service} ${d.version}`);
    const left = dx + 13 + d.version.length * 6.5 > W - 4; // flip the label only when it would overflow the chart
    const body = `${when(d.deployed_at)}\n${d.summary}\n${d.rollback_available ? t('tl.rollback.yes', { version: d.last_known_good }) : t('tl.rollback.no')}`;
    svg += `<rect class="tl-deploy${suspect ? ' suspect' : ''}" x="${dx - 6}" y="${dy - 6}" width="12" height="12" rx="1.5" transform="rotate(45 ${dx} ${dy})"/>`;
    svg += `<text class="tl-label${suspect ? '' : ' muted'}" x="${left ? dx - 13 : dx + 13}" y="${dy + 4}" text-anchor="${left ? 'end' : 'start'}">${esc(d.version)}</text>`;
    svg += `<circle class="tl-hit" cx="${dx}" cy="${dy}" r="14" tabindex="0" role="img" aria-label="${esc(`${t('tl.deployTip', { name: `${d.service} ${d.version}` })}, ${body}`)}" data-title="${esc(`${d.service} ${d.version}`)}" data-body="${esc(body)}"/><circle class="tl-focus" cx="${dx}" cy="${dy}" r="12"/>`;
  }

  // ticket marks — neighbouring labels that would overlap are pushed apart
  const ticketLabel = (tk) => {
    const id = shortIds ? tk.issue.id.replace('PROD-', '') : tk.issue.id;
    return tk.issue.severity ? `${id} · ${tk.issue.severity}` : id;
  };
  const byX = [...tickets].sort((a, b) => ticketX.get(a.issue.id) - ticketX.get(b.issue.id));
  const anchors = new Map();
  byX.forEach((tk, i) => {
    const next = byX[i + 1];
    if (!next) return;
    const gap = ticketX.get(next.issue.id) - ticketX.get(tk.issue.id);
    if (gap < (ticketLabel(tk).length + ticketLabel(next).length) * 3.2 + 8) {
      anchors.set(tk.issue.id, ['end', 9]);
      anchors.set(next.issue.id, ['start', -9]);
    }
  });
  for (const tk of tickets) {
    const { issue } = tk;
    const tx = ticketX.get(issue.id);
    const sev = issue.severity;
    const [anchor, shift] = anchors.get(issue.id) || ['middle', 0];
    const status = sev ? severityLabel(sev) : stateLabel(tk);
    const body = `${issue.title}\n${t('tl.opened', { when: when(issue.opened_at) })}\n${t('tl.severity', { status })}`;
    svg += `<circle class="tl-ticket ${sev ? `sev-${esc(sev)}` : 'untriaged'}" cx="${tx}" cy="${ticketY}" r="7"/>`;
    svg += `<text class="tl-label" x="${tx + shift}" y="${ticketY - 13}" text-anchor="${anchor}">${esc(ticketLabel(tk))}</text>`;
    svg += `<circle class="tl-hit" cx="${tx}" cy="${ticketY}" r="14" tabindex="0" role="img" aria-label="${esc(`${t('tl.ticketTip', { id: issue.id })}, ${body}`)}" data-title="${esc(issue.id)}" data-body="${esc(body)}" data-ticket="${esc(issue.id)}"/><circle class="tl-focus" cx="${tx}" cy="${ticketY}" r="12"/>`;
  }

  el.innerHTML = `${svg}</svg>`;

  $('#timeline-table').innerHTML =
    `<table><thead><tr>${th('ticket', 'opened', 'severity', 'suspect', 'confidence', 'sameAs')}</tr></thead><tbody>${tickets
      .map(
        (tk) =>
          `<tr><td>${esc(tk.issue.id)}</td><td class="num">${esc(when(tk.issue.opened_at))}</td><td>${esc(tk.issue.severity || stateLabel(tk))}</td><td>${esc(tk.suspects.map((d) => `${d.service} ${d.version}`).join(', ') || '—')}</td><td>${esc(tk.fields.find((f) => f.key.toLowerCase() === 'confidence')?.value || '—')}</td><td>${esc(tk.related.join(', ') || '—')}</td></tr>`,
      )
      .join('')}</tbody></table>` +
    `<table><thead><tr>${th('service', 'version', 'deployed', 'rollback', 'summary')}</tr></thead><tbody>${deploys
      .map(
        (d) =>
          `<tr><td>${esc(d.service)}</td><td>${esc(d.version)}</td><td class="num">${esc(when(d.deployed_at))}</td><td>${d.rollback_available ? `${esc(t('yes'))} (${esc(d.last_known_good)})` : esc(t('no'))}</td><td>${esc(d.summary)}</td></tr>`,
      )
      .join('')}</tbody></table>`;
}

// ---------- tickets ----------

function renderTickets() {
  $('#tickets').innerHTML = view.tickets
    .map((tk) => {
      const { issue } = tk;
      const hash = JSON.stringify(issue);
      const changed = !firstRender && issueHashes.has(issue.id) && issueHashes.get(issue.id) !== hash;
      issueHashes.set(issue.id, hash);
      const sev = issue.severity;
      const badge = sev
        ? `<span class="badge"><span class="dot sev-${esc(sev)}"></span>${esc(severityLabel(sev))}</span>`
        : `<span class="badge pending">${esc(t(tk.triaged ? 'tk.other' : 'tk.untriaged'))}</span>`;
      const chips = tk.labels
        .map((l) => `<span class="chip${l === 'needs-human' ? ' human' : l === 'human-approved' ? ' approved' : ''}">${esc(l)}</span>`)
        .join('');
      const approval = tk.awaiting ? `<div class="approval"><span>${esc(t('tk.awaiting'))}</span>${approveButton(tk, t('tk.approve'))}</div>` : '';
      const head = tk.fields[0];
      const analysis = tk.fields.length
        ? `<div class="analysis"><p class="excerpt">${inline(head.value)}</p>${
            tk.customerDraft ? `<div class="draft"><strong>${esc(t('tk.draft'))}</strong><p>${inline(tk.customerDraft)}</p></div>` : ''
          }<details data-id="${esc(issue.id)}"${openTickets.has(issue.id) ? ' open' : ''}><summary>${esc(t('tk.full'))}</summary>${fieldList(tk.fields)}</details></div>`
        : '';
      return `<article class="ticket${changed ? ' changed' : ''}" id="card-${esc(issue.id)}">
        <div class="ticket-top"><span class="ticket-id">${esc(issue.id)}</span>${badge}</div>
        <h3>${esc(issue.title)}</h3>
        <div class="meta">${esc(t('tl.opened', { when: when(issue.opened_at) }))}${issue.assignee ? ` · ${esc(issue.assignee)}` : ''}</div>
        ${chips ? `<div class="chips">${chips}</div>` : ''}
        ${analysis}
        ${approval}
      </article>`;
    })
    .join('');
}

// ---------- compliance matrix ----------

function cellFor(file, rule) {
  return view.cells.get(`${file}|${rule}`) || { kind: view.fallback, issue: null };
}

function renderMatrix() {
  const { policy, contracts } = state;
  $('#matrix-sub').innerHTML =
    t('cp.sub', { contracts: contracts.length, rules: RULES.length }) +
    (policy.drifted ? ` · <strong>${esc(t('cp.drifted'))}</strong>` : '') +
    (policy.drifted && policy.baseBreachHours && policy.baseBreachHours !== policy.breachHours
      ? `<span class="policy-diff">${esc(t('cp.diff'))} <s>${policy.baseBreachHours} h</s> → <strong>${policy.breachHours} h</strong></span>`
      : '');
  let flips = 0;

  const head = contracts
    .map((c) => `<th class="vendor" scope="col">${esc(c.vendor)}<small>${esc(c.file)}</small></th>`)
    .join('');
  const rows = RULES.map((rule) => {
    const hint =
      rule === 'breach-notification' && policy.breachHours
        ? `<small class="${policy.drifted ? 'drift' : ''}">${esc(t('cp.maxDelay', { hours: policy.breachHours }))}</small>`
        : '';
    const tds = contracts
      .map((c) => {
        const key = `${c.file}|${rule}`;
        const { kind } = cellFor(c.file, rule);
        const changed = !firstRender && cellKinds.has(key) && cellKinds.get(key) !== kind && kind !== 'pending';
        cellKinds.set(key, kind);
        const [icon, text] = [CELL_ICON[kind], esc(t(`cell.${kind}`))];
        const cls = kind === 'pending' ? 'unknown' : kind;
        const inert = kind === 'unknown' || kind === 'pending';
        // A cell that turns into a finding flips in, one after another: that is the drift made visible.
        const flip = changed && (kind === 'violation' || kind === 'ambiguous');
        const delay = flip ? ` style="animation-delay:${flips++ * 170}ms"` : '';
        return `<td><button class="cell ${cls}${changed ? ' changed' : ''}${flip ? ' flip' : ''}"${delay} data-key="${esc(key)}" aria-pressed="${selectedCell === key}"${inert ? ' disabled' : ''}><span class="ico" aria-hidden="true">${icon}</span>${text}</button></td>`;
      })
      .join('');
    return `<tr><th class="rule" scope="row">${esc(ruleLabel(rule))}${hint}</th>${tds}</tr>`;
  }).join('');
  $('#matrix').innerHTML = `<table class="matrix"><thead><tr><th scope="col">${esc(t('cp.rule'))}</th>${head}</tr></thead><tbody>${rows}</tbody></table>`;
  renderMatrixDetail();
  if (flips) Fun.cascade(flips, 170);
}

function renderMatrixDetail() {
  const el = $('#matrix-detail');
  if (!selectedCell) {
    el.hidden = true;
    return;
  }
  const [file, rule] = selectedCell.split('|');
  const { kind, issue } = cellFor(file, rule);
  el.hidden = false;
  el.innerHTML = issue
    ? `<h3>${esc(issue.id)} — ${esc(issue.title)}</h3>${fieldList(parseFields(String(issue.body || '')))}`
    : `<h3>${esc(ruleLabel(rule))} — ${esc(file)}</h3><p>${esc(t(kind === 'compliant' ? 'cp.none' : 'cp.notYet'))}</p>`;
}

// ---------- activity ----------

// The server sends what happened as a code and its arguments; the sentence is built here, in the
// page's language. Only the agents' own words (`text`) arrive as written.
function activityItem(entry) {
  const what = entry.code ? t(`act.${entry.code}`, entry.args) : entry.text;
  return `<li class="k-${esc(entry.kind)}"><span class="who">${esc(taskLabel(entry.task))}</span><span class="when">${esc(fmtClock.format(new Date(entry.at)))}</span><span class="what">${esc(what)}</span></li>`;
}

const activitySignature = () => `${state.activityEpoch}|${state.activity.length}|${state.activity.at(-1)?.seq ?? 0}`;
const isPinned = (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 60;

function renderActivity() {
  const el = $('#activity');
  const pinned = isPinned(el);
  el.innerHTML = state.activity.length
    ? state.activity.map(activityItem).join('')
    : `<li class="empty">${esc(t('act.empty'))}</li>`;
  if (pinned) el.scrollTop = el.scrollHeight;
}

function appendActivity(entry) {
  if (!state || state.activity.some((e) => e.seq === entry.seq)) return;
  state.activity.push(entry);
  signatures.activity = activitySignature(); // the list is already up to date: no rebuild on next render
  const el = $('#activity');
  const pinned = isPinned(el);
  el.querySelector('.empty')?.remove();
  el.insertAdjacentHTML('beforeend', activityItem(entry));
  if (pinned) el.scrollTop = el.scrollHeight;
  publishActivity(entry);
}

// A state snapshot can be older than entries already received over SSE: keep those.
function keepLiveActivity(previous) {
  if (!previous || previous.activityEpoch !== state.activityEpoch) return;
  const last = state.activity.at(-1)?.seq ?? 0;
  state.activity.push(...previous.activity.filter((e) => e.seq > last));
}

// ---------- orchestration ----------

function render() {
  view = derive(state);
  const issuesSig = JSON.stringify(state.issues);
  const scan = state.runs.compliance.status;
  renderHeader();
  setSection('tiles', issuesSig + scan + state.contracts.length, renderTiles);
  const agentSig = state.runs.triage.status + state.watching;
  setSection('triage', issuesSig + JSON.stringify(state.deploys) + state.runbooks.join() + agentSig + I18n.lang, publishTriage);
  setSection('info', JSON.stringify(selected) + issuesSig + I18n.lang, renderInfo);
  setSection('await', JSON.stringify(view.tickets.filter((tk) => tk.awaiting).map((tk) => tk.issue.id)) + I18n.lang, renderAwaiting);
  setSection('slate', issuesSig + JSON.stringify(state.runs) + slateDismissed + I18n.lang, renderSlate);
  setSection('timeline', issuesSig + JSON.stringify(state.deploys) + $('#timeline').clientWidth, renderTimeline);
  setSection('tickets', JSON.stringify(view.tickets.map((tk) => tk.issue)), renderTickets);
  setSection('matrix', JSON.stringify(view.comp) + scan + JSON.stringify(state.policy) + JSON.stringify(state.contracts) + selectedCell, renderMatrix);
  setSection('activity', activitySignature(), renderActivity);
  Fun.update(view, state, firstRender);
  firstRender = false;
}

let refreshing = null;
let refreshAgain = false;
async function refresh() {
  if (refreshing) {
    refreshAgain = true;
    return refreshing;
  }
  refreshing = (async () => {
    try {
      const res = await fetch('/api/state');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const previous = state;
      state = await res.json();
      keepLiveActivity(previous);
      render();
    } catch (err) {
      showBanner(t('err.state', { message: err.message }));
    } finally {
      refreshing = null;
      if (refreshAgain) {
        refreshAgain = false;
        refresh();
      }
    }
  })();
  return refreshing;
}

async function post(path, body = {}) {
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-demo': '1' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      showBanner(I18n.has(`err.${data.code}`) ? t(`err.${data.code}`) : data.error || t('err.http', { status: res.status }));
    }
  } catch (err) {
    showBanner(t('err.server', { message: err.message }));
  }
  refresh();
}

// ---------- tooltip ----------

function showTip(target) {
  const tip = $('#tooltip');
  tip.innerHTML = `<strong>${esc(target.dataset.title)}</strong>${esc(target.dataset.body)}`;
  tip.hidden = false;
  const box = target.getBoundingClientRect();
  const tb = tip.getBoundingClientRect();
  const left = Math.min(Math.max(8, box.left + box.width / 2 - tb.width / 2), window.innerWidth - tb.width - 8);
  const above = box.top - tb.height - 8;
  tip.style.left = `${left}px`;
  tip.style.top = `${above < 8 ? box.bottom + 8 : above}px`;
}
const hideTip = () => ($('#tooltip').hidden = true);

// ---------- events ----------

function bind() {
  I18n.apply();
  Fun.init();
  for (const button of document.querySelectorAll('[data-lang]')) {
    button.addEventListener('click', () => I18n.set(button.dataset.lang));
  }
  // Everything is rendered from `state`: forget what was drawn and draw it again in the new language.
  I18n.onChange(() => {
    setLocale();
    for (const name of Object.keys(signatures)) delete signatures[name];
    if (state) render();
  });

  const run = () => post('/api/run', { tasks: ['triage', 'compliance'] });
  const toggleWatch = () => post('/api/watch', { on: !state?.watching });
  const replay = () => post('/api/replay');
  const incident = (body) => post('/api/incident', body);
  $('#btn-run').addEventListener('click', run);
  $('#btn-watch').addEventListener('click', toggleWatch);
  $('#btn-replay').addEventListener('click', replay);
  $('#btn-drift').addEventListener('click', () => {
    post('/api/drift');
    $('#matrix').closest('.card').scrollIntoView({ behavior: 'smooth', block: 'center' }); // where the change will show
  });

  // New incident: ready-made scenarios, or a ticket typed on the spot.
  const dialog = $('#incident-dialog');
  $('#btn-incident').addEventListener('click', () => dialog.showModal());
  dialog.addEventListener('click', (e) => {
    const preset = e.target.closest('[data-preset]')?.dataset.preset;
    if (preset) incident({ preset });
    if (preset || e.target === dialog || e.target.closest('[data-close]')) dialog.close();
  });
  $('#incident-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = new FormData(e.target);
    incident({ title: form.get('title'), body: form.get('body') });
    e.target.reset();
    dialog.close();
  });

  // Approvals can be given from a ticket card or from the overlays on the 3D stage.
  document.addEventListener('click', (e) => {
    const id = e.target.closest?.('[data-approve]')?.dataset.approve;
    if (id) post('/api/approve', { id });
  });
  $('#triage-info').addEventListener('click', (e) => {
    if (!e.target.closest('[data-close]')) return;
    selected = null;
    render();
  });
  $('#triage-slate').addEventListener('click', (e) => {
    if (!e.target.closest('[data-close]')) return;
    slateDismissed = true;
    render();
  });
  document.addEventListener('triage-fx', ({ detail }) => {
    if (detail.type !== 'select') return;
    selected = detail.target;
    if (state) render();
  });

  // Presenter shortcuts, also usable in full screen where the header is out of sight.
  const PRESETS = ['sessions', 'uploads', 'pricing', 'darkmode'];
  let nextPreset = 0;
  const SHORTCUTS = {
    r: run,
    v: toggleWatch,
    p: replay,
    n: () => incident({ preset: PRESETS[nextPreset++ % PRESETS.length] }),
    a: () => { const tk = view?.tickets.find((x) => x.awaiting); if (tk) post('/api/approve', { id: tk.issue.id }); },
  };
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.('input, textarea, dialog[open]')) return;
    if (e.key === 'Escape' && selected) { selected = null; render(); }
    SHORTCUTS[e.key.toLowerCase()]?.();
  });
  $('#btn-reset').addEventListener('click', () => {
    selectedCell = null;
    selected = null;
    seenLinks.clear();
    openTickets.clear();
    post('/api/reset');
  });
  $('#btn-theme').addEventListener('click', () => {
    const root = document.documentElement;
    const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    root.dataset.theme = dark ? 'light' : 'dark';
  });

  const timeline = $('#timeline');
  for (const type of ['mouseover', 'focusin']) {
    timeline.addEventListener(type, (e) => e.target.matches?.('.tl-hit') && showTip(e.target));
  }
  for (const type of ['mouseout', 'focusout']) timeline.addEventListener(type, hideTip);
  const openTicket = (e) => {
    const id = e.target.dataset?.ticket;
    if (!id || (e.type === 'keydown' && e.key !== 'Enter')) return;
    const card = document.getElementById(`card-${id}`);
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.remove('changed');
    void card.offsetWidth;
    card.classList.add('changed');
  };
  timeline.addEventListener('click', openTicket);
  timeline.addEventListener('keydown', openTicket);

  $('#tickets').addEventListener(
    'toggle',
    (e) => {
      const id = e.target.dataset?.id;
      if (!id) return;
      if (e.target.open) openTickets.add(id);
      else openTickets.delete(id);
    },
    true,
  );

  $('#matrix').addEventListener('click', (e) => {
    const cell = e.target.closest('.cell');
    if (!cell || cell.disabled) return;
    selectedCell = selectedCell === cell.dataset.key ? null : cell.dataset.key;
    render();
  });

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => state && render(), 120);
  });
  window.addEventListener('scroll', hideTip, { passive: true });

  const events = new EventSource('/api/events');
  events.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'activity') appendActivity(msg.entry);
    else if (msg.type === 'state') refresh();
  };
  events.onopen = () => refresh();

  setInterval(() => state && renderHeader(), 1000);
}

bind();
refresh();
