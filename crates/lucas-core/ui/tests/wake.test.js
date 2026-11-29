'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => { setImmediate(resolve); });
};

function page({ clap = false, call = false, heard = [], denied = false, hold = false } = {}) {
  const prefs = { clap, call, mic: '' };
  const seen = { streams: 0, stopped: 0, opened: [], classes: new Set(), constraints: null };
  const world = { peak: 0, now: 0, busy: false, open: false, release: null };
  const timers = [];
  const listeners = {};
  const recordings = [];
  const context = {
    $: () => ({ classList: { toggle(name, on) { if (on) seen.classes.add(name); else seen.classes.delete(name); } } }),
    document: { hidden: false, addEventListener: (name, run) => { listeners[name] = run; } },
    window: { addEventListener: (name, run) => { listeners[name] = run; } },
    navigator: {
      mediaDevices: {
        getUserMedia: async (constraints) => {
          seen.constraints = constraints;
          if (denied) throw new Error('non');
          if (hold) await new Promise((resolve) => { world.release = resolve; });
          seen.streams += 1;
          const track = { stop: () => { seen.stopped += 1; } };
          seen.track = track;
          return { getTracks: () => [track] };
        },
      },
    },
    performance: { now: () => world.now },
    setTimeout: (run, delay) => { timers.push({ run, delay }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].run = null; },
    AbortController,
    voicePrefs: { get: () => prefs, constraints: () => ({ audio: { echoCancellation: true, noiseSuppression: true } }) },
    voice: { busy: () => world.busy, unlock: () => ({ createAnalyser: () => ({ getFloatTimeDomainData(samples) { seen.window = samples.length; samples.fill(0); samples[3] = -world.peak; } }) }), transcribe: async (blob, signal, call) => { seen.hinted = call; return heard.shift() ?? ''; } },
    converse: {
      isOpen: () => world.open,
      open: async (request, called) => { world.open = true; seen.opened.push(request); seen.called = called; context.refresh(); },
      meter: () => ({ source: { connect() {}, disconnect() {} }, volume: () => 0 }),
      capture: (s, signal) => new Promise((resolve) => {
        recordings.push(resolve);
        signal.addEventListener('abort', () => resolve(null), { once: true });
      }),
    },
  };
  vm.createContext(context);
  for (const name of ['commands.js', 'wake.js']) vm.runInContext(script(name), context);
  const run = (code) => vm.runInContext(code, context);
  context.queueMicrotask = queueMicrotask;
  context.refresh = () => run('wake.refresh()');
  const start = async () => { run('wake.start(true)'); await settle(); };
  // Avance de `ms` millisecondes avec ce pic sonore.
  const sound = (peak, ms) => {
    world.peak = peak;
    for (let t = 0; t < ms; t += 20) {
      const next = timers.findLast((timer) => timer.run && timer.delay === 20);
      if (!next) return;
      world.now += 20;
      const fire = next.run;
      next.run = null;
      fire();
    }
  };
  const clapOnce = () => { sound(0.8, 40); sound(0.01, 20); };
  const say = async () => { recordings.shift()({ blob: {} }); await settle(); };
  return { context, prefs, seen, world, listeners, run, start, sound, clapOnce, say };
}

test('deux claquements rapprochés, et eux seuls, sont reconnus', () => {
  const { run } = page();
  const feed = (steps) => run(`(() => { const hear = wake.clapDetector(); return ${JSON.stringify(steps)}.map(([p, t]) => hear(p, t)).includes(true); })()`);
  const clap = (at, length = 40) => [[0.8, at], [0.01, at + length]];
  assert.equal(feed([...clap(0), ...clap(300)]), true);
  assert.equal(feed(clap(0)), false);
  assert.equal(feed([...clap(0), ...clap(1200)]), false);
  assert.equal(feed([...clap(0), ...clap(60, 20)]), false);
  // De la parole forte entre deux : rien.
  assert.equal(feed([...clap(0), ...clap(200, 300), ...clap(600)]), false);
  assert.equal(feed([...clap(0, 160), ...clap(400, 160)]), true);
  assert.equal(feed([[0.2, 0], [0.01, 40], [0.2, 300], [0.01, 340]]), false);
});

test('sans appel demandé, le micro reste fermé', async () => {
  const { seen, start } = page();
  await start();
  assert.equal(seen.streams, 0);
  assert.equal(seen.classes.size, 0);
});

test('deux claquements ouvrent la conversation et rendent le micro', async () => {
  const { seen, start, clapOnce, sound } = page({ clap: true });
  await start();
  assert.ok(seen.classes.has('awaiting'));
  assert.equal(seen.constraints.audio.noiseSuppression, false);
  assert.equal(seen.constraints.audio.echoCancellation, false);
  assert.equal(seen.window, 2048);
  clapOnce();
  sound(0.01, 200);
  clapOnce();
  await settle();
  assert.deepEqual(seen.opened, ['']);
  assert.equal(seen.stopped, 1);
  assert.equal(seen.classes.size, 0);
  assert.equal(seen.streams, 1);
});

test('« Dis Lucas » ouvre avec la demande ; le reste est ignoré', async () => {
  const { seen, start, say } = page({ call: true, heard: ['Lucas viendra demain', 'Dis Lucas, quelle heure est-il ?'] });
  await start();
  await say();
  assert.deepEqual(seen.opened, []);
  await say();
  assert.deepEqual(seen.opened, ['quelle heure est-il ?']);
  assert.equal(seen.hinted, true);
  assert.equal(seen.called, true);
  assert.equal(seen.stopped, 1);
});

test('onglet masqué, dictée ou conversation en cours : le micro est rendu', async () => {
  for (const leave of ['hidden', 'busy', 'open']) {
    const view = page({ clap: true });
    await view.start();
    if (leave === 'hidden') view.context.document.hidden = true;
    else view.world[leave] = true;
    view.context.refresh();
    await settle();
    assert.equal(view.seen.stopped, 1, leave);
    view.context.document.hidden = false;
    view.world.busy = false;
    view.world.open = false;
    view.context.refresh();
    await settle();
    assert.equal(view.seen.streams, 2, leave);
  }
});

test('décocher pendant l\'ouverture du micro le rend aussitôt ; un refus ne bloque rien', async () => {
  const view = page({ clap: true, hold: true });
  view.run('wake.start(true)');
  await settle();
  view.prefs.clap = false;
  view.context.refresh();
  view.world.release();
  await settle();
  assert.equal(view.seen.stopped, 1);

  const refused = page({ clap: true, denied: true });
  await refused.start();
  assert.equal(refused.seen.classes.size, 0);
});

test('un micro débranché est remplacé', async () => {
  const { seen, start } = page({ clap: true });
  await start();
  seen.track.onended();
  await settle();
  assert.equal(seen.streams, 2);
});

test('« Dis Lucas » seul suffit, tel que Whisper l\'écrit', () => {
  const { run } = page();
  const call = (text) => run(`commands.afterCall(${JSON.stringify(text)})`);
  for (const said of ['Dis Lucas', 'Dis Lucas!', 'dit Lucas.', 'Dilucas', 'Ok, Lucas.', 'Et Lucas', 'Hé Lucas']) {
    assert.equal(call(said), '', said);
  }
  for (const said of ['Et Lucas, il vient ?', 'Lucas viendra demain.', 'Dis donc', 'Dilucascope']) {
    assert.equal(call(said), null, said);
  }
});
