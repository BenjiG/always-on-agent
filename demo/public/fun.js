'use strict';
// The playful layer: sounds, score, achievements and confetti.
// It keeps no state of its own. Score and achievements are recomputed from what the dashboard
// shows, so they survive a reload and go back to zero with "Réinitialiser".

const Fun = (() => {
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const el = (id) => document.getElementById(id);
  // In full screen only the full-screen element is drawn: toasts and confetti go inside it.
  const host = () => document.fullscreenElement ?? document.body;

  // ---------- sound: synthesised with WebAudio, no audio files ----------

  const MUTE_KEY = 'demo-muted';
  let muted = localStorage.getItem(MUTE_KEY) === '1';
  let audio = null;
  let master = null;

  // Browsers only let a page make sound after a user gesture; until then sounds are dropped.
  function unlockAudio() {
    if (!audio) {
      audio = new AudioContext();
      master = audio.createGain();
      master.gain.value = 0.22;
      master.connect(audio.destination);
    }
    if (audio.state === 'suspended') audio.resume();
  }

  function tone({ type = 'sine', from, to = from, at = 0, dur = 0.15, gain = 0.8 }) {
    const start = audio.currentTime + at;
    const osc = audio.createOscillator();
    const env = audio.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(from, start);
    osc.frequency.exponentialRampToValueAtTime(to, start + dur);
    env.gain.setValueAtTime(0.0001, start);
    env.gain.exponentialRampToValueAtTime(gain, start + 0.012);
    env.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    osc.connect(env).connect(master);
    osc.start(start);
    osc.stop(start + dur + 0.02);
  }

  function noise({ dur = 0.2, from = 800, to = 4000, gain = 0.5 }) {
    const start = audio.currentTime;
    const buffer = audio.createBuffer(1, Math.ceil(audio.sampleRate * dur), audio.sampleRate);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
    const source = audio.createBufferSource();
    source.buffer = buffer;
    const filter = audio.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(from, start);
    filter.frequency.exponentialRampToValueAtTime(to, start + dur);
    const env = audio.createGain();
    env.gain.setValueAtTime(0.0001, start);
    env.gain.exponentialRampToValueAtTime(gain, start + dur * 0.3);
    env.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    source.connect(filter).connect(env).connect(master);
    source.start(start);
  }

  const notes = (freqs, { step = 0.09, dur = 0.16, type = 'triangle', gain = 0.8 } = {}) =>
    freqs.forEach((from, i) => tone({ from, at: i * step, dur, type, gain }));

  const SOUNDS = {
    click: () => tone({ from: 1300, to: 900, dur: 0.04, gain: 0.35 }),
    start: () => notes([392, 523, 784], { step: 0.08 }),
    reset: () => tone({ type: 'triangle', from: 660, to: 160, dur: 0.35, gain: 0.6 }),
    error: () => notes([196, 147], { type: 'sawtooth', step: 0.16, dur: 0.22, gain: 0.5 }),
    // Triage center
    scan: () => { tone({ from: 320, to: 1250, dur: 0.85, gain: 0.35 }); noise({ dur: 0.85, from: 600, to: 5000, gain: 0.18 }); },
    stamp: () => { tone({ type: 'triangle', from: 190, to: 60, dur: 0.13, gain: 1 }); noise({ dur: 0.05, from: 2500, to: 900, gain: 0.4 }); },
    P0: () => notes([440, 440, 440], { type: 'square', step: 0.13, dur: 0.09, gain: 0.35 }),
    P1: () => notes([587, 494], { step: 0.11 }),
    P2: () => notes([659]),
    P3: () => notes([880], { type: 'sine', gain: 0.5 }),
    other: () => notes([523, 392], { type: 'sine', step: 0.1, gain: 0.5 }),
    divert: () => { noise({ dur: 0.07, from: 1800, to: 500, gain: 0.5 }); tone({ type: 'square', from: 240, to: 180, dur: 0.06, gain: 0.25 }); },
    link: () => notes([784, 1175], { type: 'sine', step: 0.07, dur: 0.22, gain: 0.6 }),
    reject: () => notes([440, 330], { type: 'sine', step: 0.09, dur: 0.14, gain: 0.4 }),
    inspect: () => tone({ from: 1500, to: 2100, dur: 0.06, gain: 0.18 }),
    incoming: () => notes([880, 660, 880, 660], { type: 'square', step: 0.12, dur: 0.1, gain: 0.3 }),
    wake: () => { tone({ from: 220, to: 880, dur: 0.5, gain: 0.4 }); notes([659, 988], { step: 0.14, dur: 0.2, gain: 0.5 }); },
    approve: () => notes([523, 784, 1047], { step: 0.07, dur: 0.24, gain: 0.7 }),
    // Dashboard
    violation: () => tone({ type: 'sawtooth', from: 150, to: 110, dur: 0.2, gain: 0.4 }),
    badge: () => notes([523, 659, 784, 1047], { step: 0.075, dur: 0.2 }),
    fanfare: () => { notes([523, 659, 784, 1047, 1319], { step: 0.1, dur: 0.3 }); notes([262, 330, 392], { type: 'sine', step: 0, dur: 0.9, gain: 0.35 }); },
  };

  function play(name) {
    if (muted || audio?.state !== 'running') return;
    SOUNDS[name]?.();
  }

  function renderSoundButton() {
    const button = el('btn-sound');
    button.textContent = muted ? '🔇' : '🔊';
    button.setAttribute('aria-label', t(muted ? 'btn.sound.unmute' : 'btn.sound.mute'));
    button.setAttribute('aria-pressed', String(!muted));
  }

  // ---------- score and levels ----------

  const POINTS = { severity: 100, notAnIncident: 50, deployLink: 150, sameCause: 200, finding: 40, ruledOut: 30, approval: 80 };
  const LEVELS = [0, 100, 500, 1100, 1700];   // score needed for level.0 … level.4

  function scoreOf(view) {
    const { tickets, relatedPairs, cells } = view;
    return tickets.filter((x) => x.issue.severity != null).length * POINTS.severity
      + tickets.filter((x) => x.labels.includes('not-an-incident')).length * POINTS.notAnIncident
      + tickets.filter((x) => x.suspects.length).length * POINTS.deployLink
      + relatedPairs.length * POINTS.sameCause
      + tickets.reduce((sum, x) => sum + x.ruledOut.length, 0) * POINTS.ruledOut
      + tickets.filter((x) => x.labels.includes('human-approved')).length * POINTS.approval
      + cells.size * POINTS.finding;
  }

  let score = 0;
  let shownScore = 0;
  let counting = false;

  function renderScore() {
    const level = LEVELS.findLastIndex((min) => score >= min);
    const next = LEVELS[level + 1];
    el('score-level').textContent = t(`level.${level}`);
    el('score-value').textContent = Math.round(shownScore);
    el('score-fill').style.width = next ? `${((score - LEVELS[level]) / (next - LEVELS[level])) * 100}%` : '100%';
  }

  function countUp() {
    if (counting) return;
    counting = true;
    const step = () => {
      const gap = score - shownScore;
      shownScore = Math.abs(gap) < 1 || reducedMotion.matches ? score : shownScore + gap * 0.14;
      renderScore();
      if (shownScore !== score) requestAnimationFrame(step);
      else counting = false;
    };
    requestAnimationFrame(step);
  }

  function floatGain(points) {
    if (reducedMotion.matches) return;
    const bubble = document.createElement('span');
    bubble.className = 'score-gain';
    bubble.textContent = `+${points}`;
    el('score').append(bubble);
    bubble.addEventListener('animationend', () => bubble.remove());
  }

  // ---------- achievements ----------

  const BADGES = [
    ['first', '🎯', (v) => v.tickets.some((x) => x.triaged)],
    ['detective', '🔍', (v) => v.tickets.some((x) => x.suspects.length)],
    ['root', '🧬', (v) => v.relatedPairs.length > 0],
    ['gatekeeper', '🚦', (v) => v.tickets.some((x) => x.labels.includes('not-an-incident'))],
    ['clear', '🏁', (v) => v.tickets.length > 0 && v.tickets.every((x) => x.triaged)],
    ['auditor', '🛡️', (v, s) => v.cells.size > 0 || s.runs.compliance.status === 'done'],
    ['drift', '⚡', (v, s) => s.policy.drifted && s.runs.compliance.status === 'done'],
    ['vigil', '👁️', (v, s) => s.activity.some((entry) => entry.code === 'wake')],
    ['greenlight', '✅', (v) => v.tickets.some((x) => x.labels.includes('human-approved'))],
  ];
  let unlocked = new Set();

  function renderBadges(fresh = []) {
    el('badges').replaceChildren(...BADGES.map(([id, icon]) => {
      const item = document.createElement('li');
      item.className = `trophy${unlocked.has(id) ? ' unlocked' : ''}${fresh.includes(id) ? ' fresh' : ''}`;
      item.title = t(`badge.${id}.desc`);
      const ico = document.createElement('span');
      ico.className = 'ico';
      ico.setAttribute('aria-hidden', 'true');
      ico.textContent = icon;
      item.append(ico, t(`badge.${id}.title`));
      return item;
    }));
  }

  function toast(id) {
    const [, icon] = BADGES.find(([badge]) => badge === id);
    const box = document.createElement('div');
    box.className = 'toast';
    box.setAttribute('role', 'status');
    const ico = document.createElement('span');
    ico.className = 'ico';
    ico.textContent = icon;
    const text = document.createElement('div');
    const kicker = document.createElement('small');
    kicker.textContent = t('toast.unlocked');
    const title = document.createElement('strong');
    title.textContent = t(`badge.${id}.title`);
    const desc = document.createElement('p');
    desc.textContent = t(`badge.${id}.desc`);
    text.append(kicker, title, desc);
    box.append(ico, text);
    host().append(el('toasts'));
    el('toasts').append(box);
    play('badge');
    setTimeout(() => box.classList.add('out'), 4200);
    setTimeout(() => box.remove(), 4700);
  }

  // ---------- celebration ----------

  function confetti() {
    if (reducedMotion.matches) return;
    const canvas = document.createElement('canvas');
    canvas.className = 'confetti';
    host().append(canvas);
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const ratio = Math.min(devicePixelRatio, 2);
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    const ctx = canvas.getContext('2d');
    ctx.scale(ratio, ratio);
    const colors = ['#ff2a3c', '#ff8a1c', '#ffd21f', '#2e8bff', '#9d6bff', '#0aac23'];
    // Two cannons, one in each bottom corner.
    const pieces = Array.from({ length: 170 }, (_, i) => {
      const fromLeft = i % 2 === 0;
      return {
        x: fromLeft ? 0 : width, y: height * 0.8,
        vx: (fromLeft ? 1 : -1) * (3 + Math.random() * 10), vy: -(8 + Math.random() * 11),
        w: 6 + Math.random() * 6, h: 8 + Math.random() * 8,
        spin: Math.random() * 6.3, vspin: (Math.random() - 0.5) * 0.4, color: colors[i % colors.length],
      };
    });
    const DURATION = 3200;
    const started = performance.now();
    let last = started;
    const frame = (now) => {
      const dt = Math.min((now - last) / 16.7, 3);
      last = now;
      ctx.clearRect(0, 0, width, height);
      ctx.globalAlpha = Math.max(0, 1 - (now - started) / DURATION);
      for (const p of pieces) {
        p.vy += 0.3 * dt;
        p.vx *= 0.99;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.spin += p.vspin * dt;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.spin);
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
        ctx.restore();
      }
      if (now - started < DURATION) requestAnimationFrame(frame);
      else canvas.remove();
    };
    requestAnimationFrame(frame);
  }

  // The last cube is still on the belt when the data says "all triaged": the party waits for the
  // 3D scene to come to rest, unless the scene is not animating (off screen, or unavailable).
  let sceneBusy = false;
  let celebration = null;

  function celebrate() {
    clearTimeout(celebration);
    celebration = null;
    play('fanfare');
    confetti();
  }

  function celebrateWhenSettled() {
    clearTimeout(celebration);
    celebration = setTimeout(() => {
      if (sceneBusy) celebration = setTimeout(celebrate, 20_000);
      else celebrate();
    }, 500);
  }

  function onSceneEvent({ detail }) {
    const { type, ticket } = detail;
    if (type === 'busy') sceneBusy = true;
    else if (type === 'settled') {
      sceneBusy = false;
      if (celebration) celebrate();
    } else if (type === 'scan') play('scan');
    else if (type === 'divert') play('divert');
    else if (type === 'link') play('link');
    else if (type === 'reject') play('reject');
    else if (type === 'inspect') play('inspect');
    else if (type === 'approve') play('approve');
    else if (type === 'label') {
      play('stamp');
      const chime = ticket.kind === 'incident' ? ticket.severity : 'other';
      setTimeout(() => play(chime), 140);
      if (chime === 'P0' && !reducedMotion.matches) {
        const stage = el('triage-stage');
        stage.classList.remove('alert');
        void stage.offsetWidth;   // restart the animation if two P0 land back to back
        stage.classList.add('alert');
      }
    }
  }

  // ---------- wiring ----------

  let running = false;
  let ticketCount = 0;
  let wakes = 0;

  // Contract cells flipping one after another: one buzz per cell, in step with the animation.
  function cascade(count, stepMs) {
    for (let i = 0; i < Math.min(count, 8); i++) setTimeout(() => play('violation'), i * stepMs);
  }

  // Called by app.js after each render. `first` is the page load: what is already there is shown
  // as it is, without sounds or toasts.
  function update(view, state, first) {
    const nextScore = scoreOf(view);
    const now = new Set(BADGES.filter(([, , test]) => test(view, state)).map(([id]) => id));
    const fresh = [...now].filter((id) => !unlocked.has(id));
    const nowRunning = Object.values(state.runs).some((run) => run.status === 'running');
    const failed = Object.values(state.runs).some((run) => run.status === 'error');
    const nowWakes = state.activity.filter((entry) => entry.code === 'wake').length;

    if (!first) {
      if (nextScore > score) floatGain(nextScore - score);
      if (nextScore === 0 && score > 0) play('reset');
      if (nowRunning && !running) play('start');
      if (running && !nowRunning && failed) play('error');
      if (view.tickets.length > ticketCount) play('incoming');
      if (nowWakes > wakes) setTimeout(() => play('wake'), 500);
      fresh.forEach((id, i) => setTimeout(() => toast(id), i * 650));
      if (fresh.includes('clear')) celebrateWhenSettled();
    }
    const badgesChanged = fresh.length > 0 || now.size !== unlocked.size;
    score = nextScore;
    unlocked = now;
    running = nowRunning;
    ticketCount = view.tickets.length;
    wakes = nowWakes;
    if (first) shownScore = score;
    if (first || badgesChanged) renderBadges(first ? [] : fresh);
    if (first) renderScore();
    else countUp();
  }

  function init() {
    renderSoundButton();
    renderScore();
    renderBadges();
    for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, unlockAudio, { capture: true });
    document.addEventListener('click', (e) => e.target.closest?.('.btn, .cell') && play('click'));
    document.addEventListener('triage-fx', onSceneEvent);
    el('btn-sound').addEventListener('click', () => {
      muted = !muted;
      localStorage.setItem(MUTE_KEY, muted ? '1' : '0');
      renderSoundButton();
      play('click');
    });
    I18n.onChange(() => {
      renderSoundButton();
      renderScore();
      renderBadges();
    });
  }

  return { init, update, cascade };
})();
