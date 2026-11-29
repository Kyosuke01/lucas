'use strict';

// voice.js est un script de page : on le charge avec le strict nécessaire autour,
// et le vrai découpage markdown.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
// Laisse les promesses en attente se résoudre.
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => { setImmediate(resolve); });
};

function node() {
  const self = {
    value: '', hidden: true, disabled: false, attributes: {}, classes: new Set(),
    setAttribute(name, value) { self.attributes[name] = value; },
    classList: { toggle(name, on) { if (on) self.classes.add(name); else self.classes.delete(name); } },
    styles: {},
    style: { setProperty(name, value) { self.styles[name] = value; } },
    querySelector() { return self; },
    focus() { self.focused = true; },
  };
  return self;
}

function page({ available = true, microphone = true, heard = 'bonjour' } = {}) {
  const nodes = {};
  const $ = (id) => { nodes[id] ??= node(); return nodes[id]; };
  const seen = { notices: [], activity: [], spoken: [], uploads: [], played: [], sources: [], stopped: 0, expired: 0, grown: 0, renders: 0 };
  const world = { answer: { ok: true, status: 200, json: async () => ({ text: heard }) }, speakFails: false, denied: null };
  const recorders = [];
  // Micro simulé : volume entendu, horloge, image à venir.
  const sound = { volume: 0, now: 0, size: 0, resumed: 0, frame: null, connected: [], disconnected: 0 };

  class MediaRecorder {
    constructor(stream) { this.stream = stream; recorders.push(this); }
    start() { this.started = true; }
    stop() {
      this.ondataavailable({ data: { size: 3, type: 'audio/webm' } });
      this.onstop();
    }
  }
  class AudioContext {
    resume() { sound.resumed += 1; }
    createMediaStreamSource() {
      if (sound.broken) throw new Error('pas de mesure');
      return { connect: (to) => sound.connected.push(to), disconnect: () => { sound.disconnected += 1; } };
    }
    createAnalyser() {
      return { fftSize: 0, getFloatTimeDomainData(samples) { sound.size = samples.length; samples.fill(sound.volume); } };
    }
    async decodeAudioData(data) { return data; }
    createGain() { return { gain: { set value(v) { seen.volume = v; } }, connect() {} }; }
    createBufferSource() {
      const source = {
        connect() {},
        start() { seen.played.push(source.buffer); },
        stop() { source.halted = true; source.onended(); },
      };
      seen.sources.push(source);
      return source;
    }
  }

  const context = {
    $,
    current: null,
    MediaRecorder: microphone ? MediaRecorder : undefined,
    voicePrefs: {
      get: () => ({ language: 'fr', voice: 'siwis', volume: 0.5 }),
      constraints: () => ({ audio: true }),
    },
    wake: { refresh: () => {} },
    converse: { start: (usable) => { seen.immersive = usable; } },
    performance: { now: () => sound.now },
    requestAnimationFrame: (run) => { sound.frame = run; return 7; },
    cancelAnimationFrame: (id) => { if (id === 7) sound.frame = null; },
    AudioContext,
    AbortController,
    Blob: class { constructor(parts, options) { this.parts = parts; this.type = options.type; } },
    navigator: {
      mediaDevices: {
        getUserMedia: async () => {
          if (world.denied) throw Object.assign(new Error('non'), { name: world.denied });
          return { getTracks: () => [{ stop: () => { seen.stopped += 1; } }] };
        },
      },
    },
    setTimeout: (run, delay) => { world.timer = { run, delay }; return 1; },
    clearTimeout: () => { world.timer = null; },
    vault: { headers: () => ({ 'X-Lucas-Session': 'jeton' }), expired: () => { seen.expired += 1; } },
    fetch: async (url, options) => { seen.uploads.push({ url, ...options }); return world.answer; },
    api: async (url, method, body) => {
      if (url === '/api/voice') return { json: async () => ({ available }) };
      seen.spoken.push(body.text);
      if (world.speakFails) throw new Error('Le service vocal ne répond pas.');
      return { arrayBuffer: async () => body.text };
    },
    notice: (message) => { if (message) seen.notices.push(message); },
    readable: (error) => error.message,
    setActivity: (text) => seen.activity.push(text),
    renderMessages: () => { seen.renders += 1; },
    iconButton: (icon, label, onClick) => ({ icon, label, onClick }),
  };
  $('input').oninput = () => { seen.grown += 1; };
  vm.createContext(context);
  vm.runInContext(script('markdown.js'), context);
  vm.runInContext(script('voice.js'), context);
  const run = (code) => vm.runInContext(code, context);
  const mic = async () => { $('mic').onclick(); await settle(); };
  const dictate = async () => { await mic(); await mic(); };
  // Termine le morceau en cours de lecture.
  const ends = async () => { seen.sources.at(-1).onended(); await settle(); };
  // Image suivante, `after` millisecondes plus tard, avec ce volume.
  const hear = (volume, after = 16) => { sound.volume = volume; sound.now += after; sound.frame(); };
  return { context, $, seen, world, sound, recorders, run, mic, dictate, ends, hear, start: () => run('voice.start()') };
}

test('le texte lu ne garde que les mots de la réponse', () => {
  const { context, run } = page();
  context.reply = [
    '# Titre', '', 'Un **mot** et `ls` : [le site](https://exemple.test/x).', '',
    '- premier', '- second !', '', '```js', 'secret()', '```', '',
    '> cité', '', '---', '', '| a | b |', '|---|---|', '| 1 | 2 |',
  ].join('\n');
  assert.equal(run('voice.speakable(reply)'), [
    'Titre.', 'Un mot et ls : le site.', 'premier.\nsecond !', 'Bloc de code.', 'cité.', 'a, b.\n1, 2.',
  ].join('\n'));
});

test('une longue réponse est découpée aux fins de phrase', () => {
  const { run } = page();
  const parts = (text) => JSON.parse(run(`JSON.stringify(voice.chunks(${JSON.stringify(text)}, 12))`));
  assert.deepEqual(parts('Un deux. Trois quatre. Fin'), ['Un deux.', 'Trois', 'quatre. Fin']);
  assert.deepEqual(parts('x'.repeat(30)), ['x'.repeat(12), 'x'.repeat(12), 'x'.repeat(6)]);
  assert.deepEqual(parts('   '), []);
});

test('sans service vocal, aucun bouton ; sans micro, lecture seule', async () => {
  const without = page({ available: false });
  await without.start();
  assert.equal(without.$('mic').hidden, true);
  assert.equal(without.run('voice.button("a")'), null);

  const deaf = page({ microphone: false });
  await deaf.start();
  assert.equal(deaf.$('mic').hidden, true);
  assert.equal(deaf.run('voice.button("a")').label, 'Écouter');

  const full = page();
  await full.start();
  assert.equal(full.$('mic').hidden, false);
});

test('la dictée s\'ajoute à la saisie sans l\'envoyer', async () => {
  const { $, seen, mic, start, world, recorders } = page();
  await start();
  $('input').value = 'Dis :';
  await mic();
  assert.equal(recorders[0].started, true);
  assert.equal($('mic').attributes['aria-pressed'], 'true');
  assert.equal(world.timer.delay, 120000);
  await mic();
  assert.equal($('input').value, 'Dis : bonjour');
  assert.equal(seen.grown, 1);
  assert.equal(seen.stopped, 1);
  assert.equal(world.timer, null);
  assert.equal($('mic').attributes['aria-pressed'], 'false');
  assert.equal($('mic').disabled, false);
  const [upload] = seen.uploads;
  assert.equal(upload.url, '/api/voice/transcribe?language=fr');
  assert.equal(upload.method, 'POST');
  assert.equal(upload.headers['X-Lucas-Session'], 'jeton');
  assert.equal(upload.headers['Content-Type'], 'application/octet-stream');
  assert.equal(upload.body.type, 'audio/webm');
});

test('le micro ne s\'anime que lorsqu\'une voix arrive', async () => {
  const { $, sound, mic, start, hear } = page();
  await start();
  await mic();
  const button = $('mic');
  const speaking = () => button.classes.has('speaking');
  assert.ok(button.classes.has('recording'));
  // Ni stop ni changement d'icône : le micro reste affiché.
  assert.equal(button.attributes.href, undefined);
  assert.equal(sound.connected.length, 1);

  // Réveillé pendant le clic, avec une fenêtre assez longue pour mesurer une voix.
  assert.equal(sound.resumed, 1);
  assert.equal(sound.size, 1024);

  // Silence dès l'ouverture, puis bruit de fond juste sous le seuil.
  assert.equal(speaking(), false);
  hear(0.019);
  assert.equal(speaking(), false);
  hear(0.021);
  assert.equal(speaking(), true);
  hear(0, 400);

  hear(0.1);
  assert.equal(speaking(), true);
  assert.equal(button.styles['--level'], '0.60');
  hear(0.9);
  assert.equal(button.styles['--level'], '1.00');

  // Tenu entre deux syllabes, puis immobile.
  hear(0, 340);
  assert.equal(speaking(), true);
  hear(0, 20);
  assert.equal(speaking(), false);
  assert.equal(button.styles['--level'], '0');
});

test('arrêter la dictée arrête l\'animation et la mesure', async () => {
  const { $, sound, mic, start, hear } = page();
  await start();
  await mic();
  hear(0.1);
  await mic();
  assert.equal($('mic').classes.has('speaking'), false);
  assert.equal($('mic').styles['--level'], '0');
  assert.equal(sound.frame, null);
  assert.equal(sound.disconnected, 1);
});

test('sans mesure du volume, la dictée fonctionne quand même', async () => {
  const { $, seen, sound, start, mic } = page();
  await start();
  sound.broken = true;
  await mic();
  assert.ok($('mic').classes.has('recording'));
  assert.deepEqual(seen.notices, []);
  await mic();
  assert.equal($('input').value, 'bonjour');
});

test('une dictée trop longue s\'arrête seule', async () => {
  const { $, mic, start, world } = page();
  await start();
  await mic();
  world.timer.run();
  await settle();
  assert.equal($('input').value, 'bonjour');
});

test('un silence ne change pas la saisie', async () => {
  const silent = page({ heard: '' });
  await silent.start();
  await silent.dictate();
  assert.equal(silent.$('input').value, '');
  assert.equal(silent.seen.activity.at(-1), 'Aucune parole entendue.');
});

test('la dictée suit la saisie d\'une discussion à l\'autre', async () => {
  const { context, $, seen, mic, start, run } = page();
  await start();
  await mic();
  context.current = { id: 'b', messages: [] };
  run('voice.sync(true)');
  assert.equal(seen.activity.at(-1), 'Je vous écoute…');
  await mic();
  assert.equal($('input').value, 'bonjour');
});

test('quitter la discussion ferme le micro', async () => {
  const { $, seen, mic, start, run, recorders } = page();
  await start();
  await mic();
  run('voice.leave()');
  await settle();
  assert.equal(seen.stopped, 1);
  assert.equal($('input').value, 'bonjour');

  // Autorisation accordée après le départ : le micro est aussitôt rendu.
  $('mic').onclick();
  run('voice.leave()');
  await settle();
  assert.equal(seen.stopped, 2);
  assert.equal(recorders.length, 1);
  assert.equal($('mic').disabled, false);
});

test('pas de lecture pendant la dictée, ni d\'un texte sans mot', async () => {
  const { seen, mic, start, run } = page();
  await start();
  await mic();
  await run('voice.listen("Salut.")');
  assert.deepEqual(seen.spoken, []);
  assert.match(seen.activity.at(-1), /Terminez la dictée/);
  await mic();
  await run('voice.listen("🙂")');
  assert.deepEqual(seen.spoken, []);
});

test('une réponse qui n\'est plus affichée se tait', async () => {
  const { context, seen, run, start } = page();
  await start();
  context.current = { id: 'a', messages: [{ content: 'Salut.' }] };
  void run('voice.listen("Salut.")');
  await settle();
  run('voice.sync(false)');
  assert.equal(seen.sources[0].halted, undefined);
  context.current.messages = [];
  run('voice.sync(false)');
  assert.equal(seen.sources[0].halted, true);
  assert.equal(run('voice.button("Salut.")').label, 'Écouter');
});

test('un micro refusé ou absent est expliqué', async () => {
  for (const [name, message] of [['NotAllowedError', /Micro refusé/], ['NotFoundError', /Aucun micro/]]) {
    const { $, seen, mic, start, world, recorders } = page();
    await start();
    world.denied = name;
    await mic();
    assert.match(seen.notices[0], message);
    assert.equal(recorders.length, 0);
    assert.equal($('mic').disabled, false);
  }
});

test('un échec de transcription est signalé, le verrouillage aussi', async () => {
  const { $, seen, start, world, dictate } = page();
  await start();
  world.answer = { ok: false, status: 502, json: async () => ({ error: 'Le service vocal ne répond pas.' }) };
  await dictate();
  assert.deepEqual(seen.notices, ['Le service vocal ne répond pas.']);
  assert.equal(seen.expired, 0);
  assert.equal($('mic').disabled, false);

  world.answer = { ok: false, status: 423, json: async () => ({}) };
  await dictate();
  assert.equal(seen.expired, 1);
  assert.equal($('input').value, '');
});

test('écouter lit les morceaux dans l\'ordre', async () => {
  const { context, seen, run, start, ends } = page();
  await start();
  const first = `${'a'.repeat(400)}.`;
  const second = `${'b'.repeat(400)}.`;
  context.reply = `${first}\n\n${second}`;
  void run('voice.listen(reply)');
  await settle();
  assert.deepEqual(seen.played, [first]);
  assert.equal(run('voice.button(reply)').label, 'Arrêter la lecture');
  assert.equal(run('voice.button("autre")').label, 'Écouter');
  await ends();
  assert.deepEqual(seen.played, [first, second]);
  await ends();
  assert.deepEqual(seen.spoken, [first, second]);
  assert.equal(run('voice.button(reply)').label, 'Écouter');
});

test('arrêter la lecture coupe le son et la suite', async () => {
  const { context, seen, run, start } = page();
  await start();
  context.reply = `${'a'.repeat(400)}.\n\n${'b'.repeat(400)}.`;
  void run('voice.listen(reply)');
  await settle();
  run('voice.button(reply)').onClick();
  await settle();
  assert.equal(seen.sources[0].halted, true);
  assert.equal(seen.played.length, 1);
  assert.equal(run('voice.button(reply)').label, 'Écouter');
});

test('dicter coupe la lecture, et un échec de synthèse se voit', async () => {
  const { seen, run, start, mic, world } = page();
  await start();
  void run('voice.listen("Salut.")');
  await settle();
  await mic();
  assert.equal(seen.sources[0].halted, true);
  await mic();

  world.speakFails = true;
  await run('voice.listen("Salut.")');
  assert.deepEqual(seen.notices, ['Le service vocal ne répond pas.']);
  assert.equal(run('voice.button("Salut.")').label, 'Écouter');
});

test('les émojis ne sont pas lus', () => {
  const { run } = page();
  assert.equal(run('voice.speakable("Salut 👋 toi ❤️ !")').replace(/\s+/g, ' '), 'Salut toi !');
});
