'use strict';

// converse.js et commands.js sont des scripts de page : on les charge avec le strict
// nécessaire autour, et le vrai découpage markdown.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => { setImmediate(resolve); });
};

function node() {
  const self = {
    value: '', textContent: '', hidden: true, inert: false, styles: {}, classes: new Set(), focused: 0,
    classList: { toggle(name, on) { if (on) self.classes.add(name); else self.classes.delete(name); } },
    style: { setProperty(name, value) { self.styles[name] = value; } },
    replaceChildren() {},
    focus() { self.focused += 1; },
  };
  return self;
}

// Page avec un micro, une horloge et un modèle simulés.
function page({ prefs = {}, model = 'm', heard = [], denied = null, hold = {} } = {}) {
  const nodes = {};
  const $ = (id) => { nodes[id] ??= node(); return nodes[id]; };
  $('immersive').hidden = true;
  $('model').value = model;
  const parts = [node(), node()];
  const seen = { said: [], sent: [], transcribed: 0, stopped: [], tracks: 0, compacted: 0, rendered: 0, ducked: [], notes: [] };
  const world = { volume: 0, answer: 'Réponse.', failSend: false };
  const timers = [];
  const recorders = [];
  const track = { stop: () => { seen.tracks += 1; } };
  // Attentes que le test débloque lui-même.
  const pending = {};
  const held = (name) => (hold[name] ? new Promise((resolve) => { pending[name] = resolve; }) : undefined);
  const documentListeners = {};
  const listeners = {};

  class MediaRecorder {
    constructor() { this.state = 'inactive'; recorders.push(this); }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable({ data: { size: 3, type: 'audio/webm' } });
      this.onstop();
    }
  }

  const context = {
    $,
    current: null,
    runs: new Map(),
    MediaRecorder,
    AbortController,
    Blob: class { constructor(blobParts, options) { this.type = options.type; } },
    navigator: {
      mediaDevices: {
        getUserMedia: async () => {
          seen.asked = (seen.asked || 0) + 1;
          await held('microphone');
          if (denied) throw Object.assign(new Error('non'), { name: denied });
          return { getTracks: () => [track] };
        },
      },
    },
    document: {
      hidden: false,
      querySelectorAll: () => parts,
      addEventListener: (name, run) => { documentListeners[name] = run; },
    },
    window: { addEventListener: (name, run) => { listeners[name] = run; } },
    setTimeout: (run, delay) => { timers.push({ run, delay }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].run = null; },
    wake: { refresh: () => { seen.refreshed = (seen.refreshed || 0) + 1; }, start: (usable) => { seen.wake = usable; } },
    voicePrefs: {
      get: () => ({ language: 'fr', wake: false, off: [], ...prefs }),
      constraints: () => ({ audio: true }),
      bind: () => { seen.bound = true; },
    },
    voice: {
      leave: () => {},
      duck: (on) => { seen.ducked.push(on); },
      unlock: () => ({
        createMediaStreamSource: () => ({ connect() {}, disconnect() { seen.unmetered = true; } }),
        createAnalyser: () => ({ getFloatTimeDomainData(samples) { samples.fill(world.volume); } }),
      }),
      transcribe: async (blob, signal) => {
        seen.transcribed += 1;
        seen.signal = signal;
        await held('transcription');
        if (world.deaf) throw new Error('Le service vocal ne répond pas.');
        return heard.shift() ?? '';
      },
      say: async (text, signal) => {
        seen.said.push(text.trim());
        seen.speech = signal;
        await held('speech');
      },
    },
    welcomeMark: () => node(),
    chosenModel: () => Boolean($('model').value),
    send: (message, files, note) => {
      seen.sent.push(message);
      seen.notes.push(note);
      context.current ??= { id: 'c', messages: [] };
      context.current.messages.push({ role: 'user', content: message });
      context.current.messages.push({ role: 'assistant', content: world.answer, trace: { key: `k${seen.sent.length}` } });
    },
    byId: () => context.current,
    contextFor: (messages) => messages,
    compact: () => {
      seen.compacted += 1;
      if (!world.summaryFails) context.current.messages.push({ role: 'compact', content: 'R', trace: { key: `r${seen.compacted}` } });
      else context.runs.set('none', {});
    },
    stopRun: (id) => { seen.stopped.push(id); },
    render: () => { seen.rendered += 1; },
    readable: (error) => error.message,
  };
  vm.createContext(context);
  for (const name of ['markdown.js', 'commands.js', 'converse.js']) vm.runInContext(script(name), context);
  vm.runInContext('voice.speakable = (text) => markdown.parse(text).map((n) => n.children.join("")).join("\\n")', context);
  const run = (code) => vm.runInContext(code, context);

  // Fait avancer l'horloge du micro, `ms` millisecondes à ce volume.
  async function hear(volume, ms) {
    world.volume = volume;
    for (let t = 0; t < ms; t += 50) {
      const next = timers.findLast((timer) => timer.run && timer.delay === 50);
      if (!next) break;
      const fire = next.run;
      next.run = null;
      fire();
    }
    await settle();
  }
  // Laisse passer les attentes (écho, reprise après erreur).
  async function elapse() {
    for (const timer of timers.filter((t) => t.run && t.delay !== 50)) {
      const fire = timer.run;
      timer.run = null;
      fire();
    }
    await settle();
  }
  const phrase = async () => { await hear(0.2, 500); await hear(0, 1300); };
  // L'ouverture comprend la mesure du bruit de la pièce.
  const open = async (noise = 0) => {
    run('converse.start(true)');
    $('immerse').onclick();
    await settle();
    await hear(noise, 400);
  };
  const state = () => [...$('immersive').classes];
  return { context, $, parts, seen, world, pending, track, recorders, listeners, documentListeners, run, hear, phrase, elapse, open, state };
}

test('une commande n\'est reconnue que dite seule, exactement, et autorisée', () => {
  const { run } = page();
  const match = (text, off = '[]') => run(`commands.match(${JSON.stringify(text)}, 'fr', ${off})`);
  assert.equal(match('Quelle heure est-il ?'), 'time');
  assert.equal(match('Résume la discussion.'), 'compact');
  assert.equal(match('AU REVOIR !'), 'exit');
  assert.equal(match('Arrête !'), null);
  assert.equal(match('Nouvelle conversation'), 'new');
  assert.equal(match('Répète, s\'il te plaît.'), 'repeat');
  assert.equal(match('Quelle est la date ?'), 'date');
  assert.equal(match('Explique-moi quelle heure est-il en japonais'), null);
  assert.equal(match('au revoir', '["exit"]'), null);
  assert.equal(run('commands.match("What time is it?", "en")'), 'time');
  assert.equal(run('commands.match("What time is it?", "fr")'), null);
  assert.equal(run('commands.hush("Attends !", "fr")'), true);
  assert.equal(run('commands.hush("Arrête de dire ça", "fr")'), false);
});

test('le mot d\'activation est reconnu en début de phrase seulement', () => {
  const { run } = page();
  const after = (text) => run(`commands.afterWake(${JSON.stringify(text)})`);
  assert.equal(after('Lucas, quelle heure est-il ?'), 'quelle heure est-il ?');
  assert.equal(after('Hé Lucas ! Bonjour'), 'Bonjour');
  assert.equal(after('Ok, Luka... non'), null);
  assert.equal(after('Luca ouvre'), 'ouvre');
  assert.equal(after('Lucas.'), '');
  assert.equal(after('Dis à Lucas bonjour'), null);
  assert.equal(after('Lucasfilm est un studio'), null);
});

test('avec le mot d\'activation, le reste est ignoré ; seul, il arme la phrase suivante', () => {
  const { run } = page({ prefs: { wake: true } });
  const understand = (text) => JSON.parse(run(`JSON.stringify(converse.understand(${JSON.stringify(text)}, s))`));
  run('var s = { armed: false }');
  assert.equal(understand('Quel temps fait-il ?'), null);
  assert.deepEqual(understand('Lucas, quel temps fait-il ?'), { message: 'quel temps fait-il ?' });
  assert.equal(understand('Lucas'), null);
  assert.deepEqual(understand('Quelle heure est-il ?'), { command: 'time' });
  assert.equal(understand('et ensuite ?'), null);
});

test('seules les phrases terminées sont lues pendant l\'écriture', () => {
  const { run } = page();
  const settled = (text) => run(`converse.settled(${JSON.stringify(text)})`);
  assert.equal(settled('Un. Deux'), 'Un.');
  assert.equal(settled('Pi vaut 3.14'), '');
  assert.equal(settled('Titre\nsuite'), 'Titre\n');
  assert.equal(settled('Voici. \n```js\nconst a. = 1\n'), 'Voici. \n');
  assert.equal(settled('Oui. Un **mot. Encore '), 'Oui. Un ');
  assert.equal(settled('Voir `a. b '), 'Voir ');
  assert.equal(settled('Table :\n| a | b |\n'), 'Table :\n');
  assert.equal(settled('Un **mot**. Et '), 'Un **mot**.');
});

test('la réponse est lue au fil de son écriture, sans rien redire', async () => {
  const { context, seen, run, elapse } = page();
  context.reply = { job: 'j', content: 'Un. Deu' };
  context.signal = new AbortController().signal;
  const done = run('converse.speakReply(() => reply, signal)');
  await settle();
  assert.deepEqual(seen.said, ['Un.']);
  // Reconnexion : le contenu repart de zéro puis rattrape.
  context.reply.content = '';
  await elapse();
  context.reply.content = 'Un. Deux. Trois';
  await elapse();
  assert.deepEqual(seen.said, ['Un.', 'Deux.']);
  delete context.reply.job;
  await elapse();
  await done;
  assert.deepEqual(seen.said, ['Un.', 'Deux.', 'Trois']);
});

test('ouvrir ne laisse que le logo ; fermer rend le micro', async () => {
  const { $, parts, seen, open, run, state, listeners } = page();
  await open();
  assert.equal($('immersive').hidden, false);
  assert.deepEqual(parts.map((p) => p.inert), [true, true]);
  assert.deepEqual(state(), ['listening']);
  listeners.keydown({ key: 'Escape' });
  await settle();
  assert.equal($('immersive').hidden, true);
  assert.deepEqual(parts.map((p) => p.inert), [false, false]);
  assert.equal(seen.tracks, 1);
  assert.equal(seen.unmetered, true);
  assert.equal($('immerse').focused, 1);
  assert.equal(seen.transcribed, 0);
  run('converse.close()');
  assert.equal(seen.tracks, 1);
});

test('une phrase est envoyée après un silence, lue, puis LUCAS réécoute', async () => {
  const { seen, open, phrase, elapse, hear, state, recorders } = page({ heard: ['Bonjour LUCAS'] });
  await open();
  await hear(0.2, 500);
  await hear(0, 700);
  assert.equal(seen.transcribed, 0);
  await hear(0, 200);
  assert.deepEqual(seen.sent, ['Bonjour LUCAS']);
  assert.deepEqual(seen.said, ['Réponse.']);
  assert.match(seen.notes[0], /à voix haute/);
  // L'oreille reste ouverte.
  assert.equal(recorders.length, 2);
  assert.deepEqual(state(), ['listening']);
  await phrase();
  assert.equal(seen.transcribed, 2);
  assert.equal(seen.sent.length, 1);
});

test('un clic, un bruit bref ou un silence ne sont pas envoyés', async () => {
  const { seen, open, hear, recorders } = page();
  await open();
  await hear(0.5, 100);
  await hear(0, 2000);
  await hear(0.01, 14000);
  assert.equal(seen.transcribed, 0);
  assert.equal(recorders.length, 2);
});

test('le bruit de la pièce n\'est pas pris pour une voix', async () => {
  const { seen, open, hear, phrase } = page();
  await open(0.05);
  await hear(0.05, 14000);
  assert.equal(seen.transcribed, 0);
  await phrase();
  assert.equal(seen.transcribed, 1);
});

test('un bruit qui apparaît ne bloque pas l\'écoute', async () => {
  const { seen, open, hear } = page();
  await open();
  await hear(0.05, 15000);
  assert.equal(seen.transcribed, 1);
});

test('un clic sur le logo sans avoir parlé n\'envoie rien', async () => {
  const { seen, open, hear, $ } = page();
  await open();
  await hear(0, 300);
  $('immersive-logo').onclick();
  await settle();
  assert.equal(seen.transcribed, 0);
});

test('« Lucas » seul ne vaut plus après un long silence', async () => {
  const { seen, open, phrase, hear, elapse } = page({ prefs: { wake: true }, heard: ['Lucas', 'bonjour', 'Lucas', 'bonsoir'] });
  await open();
  await phrase();
  await elapse();
  await hear(0, 15100);
  await phrase();
  assert.deepEqual(seen.sent, []);
  await elapse();
  await phrase();
  await elapse();
  await phrase();
  assert.deepEqual(seen.sent, ['bonsoir']);
});

test('un résumé abandonné n\'est pas annoncé comme fait', async () => {
  const { context, seen, world, open, phrase } = page({ heard: ['Résume la discussion'] });
  world.summaryFails = true;
  context.current = { id: 'c', messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b', trace: { key: 'x' } }] };
  await open();
  context.compact = () => { seen.compacted += 1; context.current.messages.push({ role: 'compact', content: '', trace: { key: 'r' } }); };
  await phrase();
  assert.deepEqual(seen.said, ['La discussion n\'a pas été résumée.']);
});

test('un onglet masqué ferme le micro', async () => {
  const { $, context, seen, open, documentListeners } = page();
  await open();
  documentListeners.visibilitychange();
  assert.equal($('immersive').hidden, false);
  context.document.hidden = true;
  documentListeners.visibilitychange();
  await settle();
  assert.equal($('immersive').hidden, true);
  assert.equal(seen.tracks, 1);
});

test('les commandes agissent sans interroger le modèle', async () => {
  const { context, seen, open, phrase, elapse, $ } = page({ heard: ['Nouvelle conversation', 'Quelle heure est-il ?', 'Répète', 'Au revoir'] });
  context.current = { id: 'old', messages: [{ role: 'assistant', content: 'Avant.' }] };
  await open();
  await phrase();
  assert.equal(context.current, null);
  await elapse();
  await phrase();
  assert.match(seen.said[1], /^Il est \d{2}:\d{2}\.$/);
  await elapse();
  await phrase();
  assert.equal(seen.said[2], 'Rien à répéter.');
  await elapse();
  await phrase();
  assert.equal($('immersive').hidden, true);
  assert.deepEqual(seen.sent, []);
});

test('résumer demande une discussion assez longue', async () => {
  const { context, seen, open, phrase, elapse } = page({ heard: ['Résume la discussion', 'Résume la discussion'] });
  await open();
  await phrase();
  assert.equal(seen.compacted, 0);
  await elapse();
  context.current = { id: 'c', messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] };
  await phrase();
  assert.equal(seen.compacted, 1);
  assert.deepEqual(seen.said, ['Rien à résumer.', 'Discussion résumée.']);
});

test('sans modèle, LUCAS le dit au lieu d\'envoyer', async () => {
  const { seen, open, phrase, $ } = page({ model: '', heard: ['Salut'] });
  await open();
  await phrase();
  assert.deepEqual(seen.sent, []);
  assert.equal($('immersive-hint').textContent, 'Aucun modèle disponible.');
});

test('un modèle distant est signalé', async () => {
  const { open, $ } = page({ model: '@api:Perso:gpt' });
  await open();
  assert.match($('immersive-hint').textContent, /envoyées à l'API « Perso »/);
});

// LUCAS parle jusqu'à ce que le test le libère ; la réponse reste en cours d'écriture.
async function speaking(options = {}) {
  const view = page({ hold: { speech: true }, ...options });
  const push = view.context.send;
  view.context.send = (...args) => {
    push(...args);
    view.context.current.messages.at(-1).job = 'j';
    view.context.runs.set('c', {});
  };
  view.context.stopRun = (id) => { view.seen.stopped.push(id); view.context.runs.delete(id); };
  view.world.answer = 'Paris est la capitale de la France. ';
  await view.open();
  await view.phrase();
  assert.deepEqual(view.seen.said, ['Paris est la capitale de la France.']);
  return view;
}

test('parler par-dessus LUCAS le fait taire et remplace sa réponse', async () => {
  const { seen, hear, state } = await speaking({ heard: ['Raconte', 'Et celle de Italie ?'] });
  assert.deepEqual(state(), ['speaking']);
  await hear(0.2, 300);
  // Il baisse la voix dès qu'on parle, avant même de savoir ce qui est dit.
  assert.deepEqual(seen.ducked.filter(Boolean), [true]);
  assert.deepEqual(state(), ['listening']);
  assert.equal(seen.speech.aborted, false);
  const first = seen.speech;
  await hear(0, 900);
  assert.equal(first.aborted, true);
  assert.deepEqual(seen.stopped, ['c']);
  assert.deepEqual(seen.sent, ['Raconte', 'Et celle de Italie ?']);
  assert.equal(seen.ducked.at(-1), false);
});

test('son propre écho ou un bruit ne le coupent pas', async () => {
  for (const heard of ['la capitale de la France', '']) {
    const { seen, hear, state } = await speaking({ heard: ['Raconte', heard] });
    await hear(0.2, 300);
    await hear(0, 900);
    assert.equal(seen.speech.aborted, false, heard);
    assert.deepEqual(seen.stopped, []);
    assert.deepEqual(seen.sent, ['Raconte']);
    assert.equal(seen.ducked.at(-1), false);
    assert.deepEqual(state(), ['speaking']);
  }
});

test('« attends » le fait taire sans rien envoyer', async () => {
  const { seen, hear, state } = await speaking({ heard: ['Raconte', 'Attends.'] });
  await hear(0.2, 300);
  await hear(0, 900);
  assert.equal(seen.speech.aborted, true);
  assert.deepEqual(seen.stopped, ['c']);
  assert.deepEqual(seen.sent, ['Raconte']);
  assert.deepEqual(state(), ['listening']);
  assert.equal(seen.ducked.at(-1), false);
});

test('redire ses mots une fois qu\'il s\'est tu est bien une demande', async () => {
  const { seen, phrase, open } = page({ heard: ['Raconte', 'Réponse'] });
  await open();
  await phrase();
  await phrase();
  assert.deepEqual(seen.sent, ['Raconte', 'Réponse']);
});

test('pendant qu\'il parle, un son fort mais bref ne le coupe pas', async () => {
  const { seen, hear } = await speaking({ heard: ['Raconte'] });
  await hear(0.2, 100);
  await hear(0, 900);
  assert.equal(seen.transcribed, 1);
  assert.deepEqual(seen.ducked.filter(Boolean), []);
});

test('une longue première phrase est lue dès la virgule, sans point ajouté', async () => {
  const { context, seen, run, elapse } = page();
  context.reply = { job: 'j', content: 'La ville dont tu me parles est ancienne; et elle' };
  context.signal = new AbortController().signal;
  const done = run('converse.speakReply(() => reply, signal)');
  await settle();
  assert.deepEqual(seen.said, ['La ville dont tu me parles est ancienne;']);
  context.reply.content += ' brille.';
  delete context.reply.job;
  await elapse();
  await done;
  assert.deepEqual(seen.said.slice(1), ['et elle brille.']);
});

test('pendant qu\'il parle, un son faible ne compte pas comme une voix', async () => {
  const { seen, hear } = await speaking({ heard: ['Raconte'] });
  await hear(0.02, 2000);
  await hear(0, 900);
  assert.equal(seen.transcribed, 1);
  assert.deepEqual(seen.ducked.filter(Boolean), []);
});

test('une transcription en échec rend à LUCAS sa voix', async () => {
  const { seen, world, hear, state, $ } = await speaking({ heard: ['Raconte'] });
  world.deaf = true;
  await hear(0.2, 300);
  await hear(0, 900);
  assert.equal(seen.ducked.at(-1), false);
  assert.equal(seen.speech.aborted, false);
  assert.deepEqual(state(), ['speaking']);
  assert.equal($('immersive-hint').textContent, 'Le service vocal ne répond pas.');
});

test('un mot naissant retarde le renouvellement de l\'enregistrement', async () => {
  const { open, hear, recorders } = page();
  await open();
  await hear(0, 14500);
  await hear(0.2, 100);
  await hear(0.2, 500);
  assert.equal(recorders.length, 1);
});

test('une question qui reprend ses mots n\'est pas un écho', () => {
  const { run } = page();
  const echo = (heard) => run(`converse.isEcho(${JSON.stringify(heard)}, 'Paris est la capitale de la France.')`);
  assert.equal(echo('Pourquoi Paris et pas la France ?'), false);
  assert.equal(echo('la France'), true);
  assert.equal(echo('France Paris'), false);
});

test('un écho se reconnaît aux mots que LUCAS vient de dire', () => {
  const { run } = page();
  const echo = (heard) => run(`converse.isEcho(${JSON.stringify(heard)}, 'Paris est la capitale de la France.')`);
  assert.equal(echo('Est la capitale'), true);
  assert.equal(echo('Non, parle-moi plutôt de Rome'), false);
});

test('une longue première phrase commence à la virgule', () => {
  const { run } = page();
  const settled = (text) => run(`converse.settled(${JSON.stringify(text)}, true)`);
  assert.equal(settled('Eh bien, voici'), '');
  assert.equal(settled('La ville dont tu me parles est ancienne, et elle'), 'La ville dont tu me parles est ancienne,');
});

test('un clic sur le logo termine la phrase, puis fait taire LUCAS', async () => {
  const { context, seen, world, open, hear, elapse, $, state } = page({ heard: ['Raconte'] });
  const answer = 'Une longue histoire. ';
  world.answer = answer;
  await open();
  // La réponse reste en cours d'écriture.
  const push = context.send;
  context.send = (message) => {
    push(message);
    context.current.messages.at(-1).job = 'j';
    context.runs.set('c', {});
  };
  await hear(0.2, 500);
  $('immersive-logo').onclick();
  await settle();
  assert.deepEqual(seen.sent, ['Raconte']);
  assert.deepEqual(seen.stopped, []);
  $('immersive-logo').onclick();
  await settle();
  assert.deepEqual(seen.stopped, ['c']);
  assert.deepEqual(state(), ['listening']);
});

test('un micro refusé est expliqué sur l\'écran du logo', async () => {
  const { open, $, state, run } = page({ denied: 'NotAllowedError' });
  await open();
  assert.deepEqual(state(), ['off']);
  assert.match($('immersive-hint').textContent, /Micro refusé/);
  run('converse.close()');
  assert.equal($('immersive').hidden, true);
});

test('sans service vocal, ni bouton ni réglages', () => {
  const { $, run, seen } = page();
  run('converse.start(false)');
  assert.equal($('immerse').hidden, true);
  assert.equal($('tab-voice-button').hidden, true);
  assert.equal(seen.bound, undefined);
});

// Fermer pendant une attente : rien n'est envoyé ni lu, et le micro est rendu.
test('fermer pendant l\'autorisation du micro le rend aussitôt', async () => {
  const { $, seen, pending, run } = page({ hold: { microphone: true } });
  run('converse.start(true)');
  $('immerse').onclick();
  await settle();
  $('immersive-close').onclick();
  pending.microphone();
  await settle();
  assert.equal(seen.tracks, 1);
  assert.equal($('immersive').hidden, true);
});

test('fermer pendant la transcription n\'envoie rien', async () => {
  const { $, seen, pending, open, phrase } = page({ hold: { transcription: true }, heard: ['Secret'] });
  await open();
  await phrase();
  $('immersive-close').onclick();
  assert.equal(seen.signal.aborted, true);
  pending.transcription();
  await settle();
  assert.deepEqual(seen.sent, []);
  assert.deepEqual(seen.said, []);
});

test('fermer pendant qu\'une réponse s\'écrit ne lit plus rien', async () => {
  const { context, seen, world, open, phrase, elapse, run } = page({ heard: ['Raconte'] });
  const push = context.send;
  context.send = (message) => {
    push(message);
    context.current.messages.at(-1).job = 'j';
    context.runs.set('c', {});
  };
  world.answer = 'Début';
  await open();
  await phrase();
  run('converse.close()');
  context.current.messages.at(-1).content = 'Début. Suite. Fin';
  await elapse();
  await elapse();
  assert.deepEqual(seen.said, []);
});

test('une seule session à la fois ; micro débranché ou page quittée ferment tout', async () => {
  for (const leave of [(view) => view.track.onended(), (view) => view.listeners.pagehide()]) {
    const view = page();
    await view.open();
    view.$('immerse').onclick();
    await settle();
    assert.equal(view.seen.asked, 1);
    leave(view);
    await settle();
    assert.equal(view.$('immersive').hidden, true);
    assert.equal(view.seen.tracks, 1);
  }
});

test('l\'API distante est rappelée au moment de l\'envoi', async () => {
  const { context, $, open, phrase } = page({ heard: ['Salut'] });
  await open();
  assert.equal($('immersive-hint').textContent, '');
  context.$('model').value = '@api:Autre:m';
  await phrase();
  assert.match($('immersive-hint').textContent, /API « Autre »/);
});

test('une commande refusée part au modèle comme une phrase ordinaire', async () => {
  const { seen, open, phrase, $ } = page({ prefs: { off: ['exit'] }, heard: ['Au revoir'] });
  await open();
  await phrase();
  assert.deepEqual(seen.sent, ['Au revoir']);
  assert.equal($('immersive').hidden, false);
});

test('une phrase qui commence comme une commande n\'en est pas une', () => {
  const { run } = page();
  assert.equal(run('commands.match("stop la musique", "fr")'), null);
});

test('une voix hachée par les syllabes le coupe bien', async () => {
  const { seen, hear } = await speaking({ heard: ['Raconte', 'Parle plutôt de Rome'] });
  for (let i = 0; i < 5; i += 1) {
    await hear(0.04, 100);
    await hear(0.005, 100);
  }
  await hear(0, 900);
  assert.deepEqual(seen.sent, ['Raconte', 'Parle plutôt de Rome']);
});

test('sa voix en tête de prise est retirée de la demande', async () => {
  const { seen, hear } = await speaking({ heard: ['Raconte', 'Capitale de la France, non parle de Rome'] });
  await hear(0.2, 600);
  await hear(0, 900);
  assert.deepEqual(seen.sent, ['Raconte', 'non parle de Rome']);
});

test('s\'il s\'entend lui-même, il exige ensuite un son plus fort', async () => {
  const { seen, hear } = await speaking({ heard: ['Raconte', 'la capitale de la France'] });
  await hear(0.03, 600);
  await hear(0, 900);
  assert.equal(seen.transcribed, 2);
  await hear(0.03, 600);
  await hear(0, 900);
  assert.equal(seen.transcribed, 2);
});

test('ouvrir avec une demande la traite aussitôt', async () => {
  const { seen, run, $ } = page();
  run('converse.start(true)');
  run('void converse.open("Raconte une histoire")');
  await settle();
  assert.deepEqual(seen.sent, ['Raconte une histoire']);
  assert.equal($('immersive').hidden, false);
  assert.equal(seen.wake, true);
});

test('réveillé sans demande, LUCAS répond « Oui ? » puis écoute', async () => {
  const { seen, run, state } = page();
  run('converse.start(true)');
  run('void converse.open("", true)');
  await settle();
  assert.deepEqual(seen.said, ['Oui ?']);
  assert.deepEqual(seen.sent, []);
  assert.deepEqual(state(), ['listening']);
});

test('une longue réflexion s\'entend, deux fois au plus, puis la réponse est lue', async () => {
  const { context, seen, run, elapse } = page();
  context.reply = { job: 'j', content: '' };
  context.signal = new AbortController().signal;
  const done = run('converse.speakReply(() => reply, signal, ["Hmm…", "Voyons voir…"])');
  const turns = async (n) => { for (let i = 0; i < n; i += 1) await elapse(); };
  await turns(5);
  assert.deepEqual(seen.said, []);
  await turns(2);
  assert.deepEqual(seen.said, ['Hmm…']);
  await turns(38);
  assert.deepEqual(seen.said, ['Hmm…']);
  await turns(80);
  assert.deepEqual(seen.said, ['Hmm…', 'Voyons voir…']);
  context.reply.content = 'Paris.';
  delete context.reply.job;
  await turns(2);
  await done;
  assert.deepEqual(seen.said.slice(2), ['Paris.']);
});

test('une réponse en cours de lecture n\'est pas entrecoupée d\'hésitations', async () => {
  const { context, seen, run, elapse } = page();
  context.reply = { job: 'j', content: 'Un. ' };
  context.signal = new AbortController().signal;
  const done = run('converse.speakReply(() => reply, signal, ["Hmm…"])');
  for (let i = 0; i < 20; i += 1) await elapse();
  assert.deepEqual(seen.said, ['Un.']);
  delete context.reply.job;
  await elapse();
  await done;
});

test('les hésitations suivent le réglage', async () => {
  for (const hesitate of [true, false]) {
    const { context, seen, open, phrase, elapse } = page({ prefs: { hesitate }, heard: ['Raconte'] });
    const push = context.send;
    context.send = (...args) => { push(...args); context.current.messages.at(-1).job = 'j'; };
    context.send = (...args) => { push(...args); Object.assign(context.current.messages.at(-1), { job: 'j', content: '' }); };
    await open();
    await phrase();
    for (let i = 0; i < 10; i += 1) await elapse();
    assert.equal(seen.said.length > 0, hesitate, String(hesitate));
  }
});

test('les façons de lui demander de s\'éteindre sont reconnues, et elles seules', () => {
  const { run } = page();
  const match = (text) => run(`commands.match(${JSON.stringify(text)}, 'fr')`);
  for (const said of ['Éteins-toi.', 'Arrête-toi !', 'Éteint toi', 'Lucas, éteins-toi s\'il te plaît', 'OK, au revoir Lucas', 'C\'est bon, tu peux t\'arrêter maintenant', 'Ferme le mode vocal']) {
    assert.equal(match(said), 'exit', said);
  }
  for (const said of ['Arrête', 'Stop', 'Comment on éteint un feu ?', 'Arrête-toi à la page deux', 'Lucas']) {
    assert.equal(match(said), null, said);
  }
});

test('« éteins-toi » ferme sans parler ni interroger le modèle', async () => {
  for (const prefs of [{}, { wake: true }]) {
    const { $, seen, open, phrase } = page({ prefs, heard: ['Éteins-toi'] });
    await open();
    await phrase();
    assert.equal($('immersive').hidden, true);
    assert.deepEqual(seen.said, []);
    assert.deepEqual(seen.sent, []);
    assert.equal(seen.tracks, 1);
  }
});

test('dit par-dessus lui, « arrête-toi » coupe aussi la réponse en cours', async () => {
  const { $, seen, hear } = await speaking({ heard: ['Raconte', 'Arrête-toi'] });
  await hear(0.2, 600);
  await hear(0, 900);
  assert.equal($('immersive').hidden, true);
  assert.equal(seen.speech.aborted, true);
  assert.deepEqual(seen.stopped, ['c']);
  assert.equal(seen.said.length, 1);
});

test('« Dis Lucas, éteins-toi » n\'ouvre rien', async () => {
  const { $, seen, run } = page();
  run('converse.start(true)');
  run('void converse.open("éteins-toi", true)');
  await settle();
  assert.equal($('immersive').hidden, true);
  assert.equal(seen.asked, undefined);
  assert.deepEqual(seen.said, []);
});
