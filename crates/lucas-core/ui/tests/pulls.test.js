'use strict';

// pulls.js est un script de page : on le charge avec le strict nécessaire autour.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Élément réduit à ce que pulls.js touche.
function node(tag = 'div', className = '', text = '') {
  const self = {
    tag, className, textContent: text, value: '', children: [], attributes: {},
    hidden: false, disabled: false, parent: null,
    append(...items) { for (const item of items) { item.parent = self; self.children.push(item); } },
    remove() {
      if (self.parent) self.parent.children.splice(self.parent.children.indexOf(self), 1);
      self.parent = null;
    },
    setAttribute(name, value) { self.attributes[name] = value; },
    removeAttribute(name) { delete self.attributes[name]; },
    querySelector() { self.use ??= node('use'); return self.use; },
    scrollIntoView() {},
  };
  return self;
}

// Réponse en flux que le test alimente ligne par ligne.
function stream() {
  const queue = [];
  let wake = () => {};
  let closed = false;
  return {
    push(line) { queue.push(line); wake(); },
    close() { closed = true; wake(); },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (queue.length) yield queue.shift();
        if (closed) return;
        await new Promise((resolve) => { wake = resolve; });
      }
    },
  };
}

// Laisse les promesses en attente se résoudre.
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

function page() {
  const nodes = {};
  const seen = { requests: [], notices: [], refreshed: 0, downloads: [], deletions: [], list: [] };
  const timers = new Map();
  let timerId = 0;
  const context = {
    $: (id) => { nodes[id] ??= node(); return nodes[id]; },
    element: (tag, className, text) => node(tag, className, text),
    notice: (message) => { if (message) seen.notices.push(message); },
    readable: (error) => error.message,
    size: () => '1,0 Go',
    renderCatalog: () => {},
    refreshModels: async () => { seen.refreshed += 1; },
    // Comme le vrai : une ligne d'erreur interrompt la lecture.
    readLines: async (response, onLine) => {
      for await (const line of response) {
        if (line.error) throw new Error(line.error);
        onLine(line);
      }
    },
    api: async (url, method = 'GET', body) => {
      seen.requests.push(`${method} ${url}${body ? ` ${body.model}` : ''}`);
      if (seen.fail === url || seen.fail === `${method} ${url}`) throw new Error('panne');
      if (url === '/api/models/pulls') return { json: async () => ({ pulls: seen.list }) };
      if (url !== '/api/models/pull') return {};
      const response = stream();
      (method === 'DELETE' ? seen.deletions : seen.downloads).push(response);
      return response;
    },
    setTimeout: (run, delay) => { timerId += 1; timers.set(timerId, { run, delay }); return timerId; },
    clearTimeout: (id) => { timers.delete(id); },
  };
  // Masquée au départ, comme dans index.html.
  context.$('progress').hidden = true;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'pulls.js'), 'utf8'), context);
  const run = (code) => vm.runInContext(code, context);
  const entry = (model = 'm') => run(`pulls.get(${JSON.stringify(model)})`);
  const rows = () => context.$('progress').children.length;
  const dot = () => !context.$('pull-dot').hidden;
  const delays = () => [...timers.values()].map((timer) => timer.delay);
  const fire = async () => {
    for (const [id, timer] of [...timers]) { timers.delete(id); timer.run(); }
    await settle();
  };
  return { context, seen, run, entry, rows, dot, delays, fire };
}

const icon = (row) => row.pause.querySelector('use').attributes.href;

async function started() {
  const view = page();
  view.run('pull("m")');
  await settle();
  view.seen.downloads[0].push({ status: 'pulling', total: 200, completed: 50 });
  await settle();
  return view;
}

test('un téléchargement avance, puis sa ligne part quand il réussit', async () => {
  const { context, seen, entry, rows, dot } = await started();
  assert.equal(context.$('progress').hidden, false);
  context.$('add-name').value = 'm';
  assert.equal(entry().bar.value, 25);
  assert.equal(entry().label.textContent, 'm : fichier en cours, 25 % de 1,0 Go');
  assert.deepEqual([rows(), dot(), icon(entry())], [1, true, '#i-pause']);
  seen.downloads[0].push({ status: 'success' });
  seen.downloads[0].close();
  await settle();
  assert.deepEqual([entry(), rows(), dot(), seen.refreshed], [undefined, 0, false, 1]);
  assert.deepEqual(seen.notices, []);
  assert.equal(context.$('add-name').value, '');
});

test('une coupure sans réussite est signalée et la ligne part', async () => {
  const { seen, rows } = await started();
  seen.downloads[0].close();
  await settle();
  assert.deepEqual(seen.notices, ['Le téléchargement de m s\'est interrompu.']);
  assert.equal(rows(), 0);
});

test('deux téléchargements vont de front, jamais deux fois le même', async () => {
  const { seen, run, rows } = await started();
  run('pull("autre")');
  run('pull("m")');
  await settle();
  assert.equal(rows(), 2);
  assert.equal(seen.downloads.length, 2);
  assert.deepEqual(seen.notices, ['m se télécharge déjà.']);
});

test('la pause garde la ligne, la reprise relance le téléchargement', async () => {
  const { seen, entry, rows, dot } = await started();
  entry().pause.onclick();
  await settle();
  assert.equal(seen.requests.at(-1), 'POST /api/models/pause m');
  assert.equal(entry().pause.disabled, true);
  // Une ligne en retard ne recouvre pas « mise en pause ».
  seen.downloads[0].push({ total: 200, completed: 100 });
  await settle();
  assert.equal(entry().label.textContent, 'm : mise en pause…');
  seen.downloads[0].close();
  await settle();
  assert.equal(entry().label.textContent, 'm : en pause, les fichiers sont gardés');
  assert.deepEqual([icon(entry()), entry().pause.disabled, rows(), dot()], ['#i-play', false, 1, false]);
  assert.deepEqual(seen.notices, []);

  entry().pause.onclick();
  await settle();
  assert.equal(seen.requests.at(-1), 'POST /api/models/pull m');
  assert.deepEqual([seen.downloads.length, icon(entry()), rows(), dot()], [2, '#i-pause', 1, true]);
});

test('une pause refusée laisse le bouton utilisable', async () => {
  const { seen, entry } = await started();
  seen.fail = '/api/models/pause';
  entry().pause.onclick();
  await settle();
  assert.deepEqual([entry().pause.disabled, entry().pausing], [false, false]);
  assert.deepEqual(seen.notices, ['panne']);
});

test('l\'arrêt affiche l\'avancement de la suppression puis son résultat', async () => {
  const view = await started();
  const { seen, entry, rows, dot } = view;
  const row = entry();
  row.stop.onclick();
  await settle();
  assert.equal(seen.requests.at(-1), 'DELETE /api/models/pull m');
  assert.deepEqual([row.stop.disabled, row.pause.disabled], [true, true]);
  seen.deletions[0].push({ done: 1, total: 4 });
  await settle();
  assert.equal(row.label.textContent, 'm : suppression des fichiers, 25 %');
  assert.equal(row.bar.value, 25);
  seen.deletions[0].push({ removed: true });
  seen.deletions[0].close();
  seen.downloads[0].close();
  await settle();
  assert.equal(row.label.textContent, 'm : téléchargement arrêté, fichiers supprimés.');
  assert.deepEqual([entry(), rows(), dot(), row.stop.hidden, row.pause.hidden], [undefined, 1, false, true, true]);
  assert.deepEqual(view.delays(), [4000]);
  await view.fire();
  assert.equal(rows(), 0);
  assert.deepEqual(seen.notices, []);
});

test('des fichiers non supprimés sont annoncés', async () => {
  const { seen, entry, rows } = await started();
  entry().stop.onclick();
  await settle();
  seen.deletions[0].push({ removed: false });
  seen.deletions[0].close();
  seen.downloads[0].close();
  await settle();
  assert.match(seen.notices.join(), /fichiers partiels n'ont pas pu être supprimés/);
  assert.equal(rows(), 0);
});

test('arrêter un téléchargement en pause efface aussi ses fichiers', async () => {
  const { seen, entry } = await started();
  const row = entry();
  row.pause.onclick();
  seen.downloads[0].close();
  await settle();
  row.stop.onclick();
  await settle();
  seen.deletions[0].push({ removed: true });
  seen.deletions[0].close();
  await settle();
  assert.equal(row.label.textContent, 'm : téléchargement arrêté, fichiers supprimés.');
  assert.equal(entry(), undefined);
});

test('un téléchargement retrouvé est suivi tant qu\'il avance', async () => {
  const view = page();
  const { seen, run, entry, rows, dot } = view;
  seen.list = [{ model: 'm', paused: false, progress: { total: 10, completed: 4 } }];
  await run('pollPulls()');
  assert.equal(entry().label.textContent, 'm : fichier en cours, 40 % de 1,0 Go');
  assert.deepEqual([rows(), dot()], [1, true]);
  assert.deepEqual(view.delays(), [1500]);
  // Fini : la ligne part et plus aucune question n'est prévue.
  seen.list = [];
  await view.fire();
  assert.deepEqual([rows(), dot(), seen.refreshed], [0, false, 1]);
  assert.deepEqual(view.delays(), []);
});

test('au repos ou en pause, le serveur n\'est plus interrogé', async () => {
  for (const list of [[], [{ model: 'm', paused: true, progress: null }]]) {
    const view = page();
    view.seen.list = list;
    await view.run('pollPulls()');
    assert.deepEqual(view.delays(), []);
    assert.equal(view.rows(), list.length);
  }
  const view = page();
  view.seen.fail = '/api/models/pulls';
  await view.run('pollPulls()');
  assert.deepEqual(view.delays(), []);
});

test('une coupure pendant un suivi est retentée', async () => {
  const view = page();
  view.seen.list = [{ model: 'm', paused: false, progress: { status: 'vérification' } }];
  await view.run('pollPulls()');
  assert.equal(view.entry().label.textContent, 'm : vérification');
  view.seen.fail = '/api/models/pulls';
  await view.fire();
  assert.deepEqual(view.delays(), [3000]);
});

test('des demandes rapprochées ne multiplient pas le suivi', async () => {
  const view = page();
  view.seen.list = [{ model: 'm', paused: false, progress: null }];
  await view.run('Promise.all([pollPulls(), pollPulls()])');
  assert.equal(view.seen.requests.length, 1);
  await view.run('pollPulls()');
  assert.deepEqual(view.delays(), [1500]);
});

test('un téléchargement retrouvé se met en pause et s\'arrête', async () => {
  const view = page();
  const { seen, run, entry } = view;
  seen.list = [{ model: 'm', paused: false, progress: null }];
  await run('pollPulls()');
  entry().pause.onclick();
  await settle();
  assert.equal(seen.requests.at(-1), 'POST /api/models/pause m');
  seen.list = [{ model: 'm', paused: true, progress: null }];
  await view.fire();
  assert.equal(icon(entry()), '#i-play');
  assert.deepEqual(view.delays(), []);

  const row = entry();
  row.stop.onclick();
  await settle();
  // Aucun flux de cette page : la fin se règle sans lui.
  seen.deletions[0].push({ removed: true });
  seen.deletions[0].close();
  await settle();
  assert.equal(row.label.textContent, 'm : téléchargement arrêté, fichiers supprimés.');
});

// Termine une suppression : son résultat, puis la fin de son flux.
async function deleted(seen, removed, index = 0) {
  seen.deletions[index].push({ removed });
  seen.deletions[index].close();
  await settle();
}

const DONE = 'm : téléchargement arrêté, fichiers supprimés.';
const follow = async (view, extra = {}) => {
  view.seen.list = [{ model: 'm', paused: false, progress: null, ...extra }];
  await view.run('pollPulls()');
};

test('le suivi ne touche pas à un téléchargement de cette page', async () => {
  const view = await started();
  const { seen, run, entry, rows } = view;
  for (const list of [[], [{ model: 'm', paused: true, progress: null }]]) {
    seen.list = list;
    await run('pollPulls()');
    assert.deepEqual([rows(), icon(entry())], [1, '#i-pause']);
    assert.equal(entry().label.textContent, 'm : fichier en cours, 25 % de 1,0 Go');
  }
  // Une coupure du suivi ne le concerne pas non plus.
  seen.fail = '/api/models/pulls';
  await run('pollPulls()');
  assert.deepEqual(view.delays(), []);
});

test('une ligne en retard ne recouvre pas l\'arrêt, qui l\'emporte sur la pause', async () => {
  const { seen, entry } = await started();
  const row = entry();
  row.pause.onclick();
  row.stop.onclick();
  await settle();
  seen.downloads[0].push({ total: 200, completed: 100 });
  await settle();
  assert.equal(row.label.textContent, 'm : arrêt, suppression des fichiers…');
  seen.downloads[0].close();
  await deleted(seen, true);
  assert.equal(row.label.textContent, DONE);
});

test('arrêter un téléchargement retrouvé qui avance se règle sans flux', async () => {
  const view = page();
  const { seen, run, entry, rows } = view;
  await follow(view);
  const row = entry();
  row.stop.onclick();
  await settle();
  // Le serveur l'a déjà retiré de sa liste : la ligne attend la fin de la suppression.
  seen.list = [];
  await run('pollPulls()');
  assert.deepEqual([rows(), seen.refreshed], [1, 0]);
  seen.list = [{ model: 'm', paused: false, progress: null }];
  await run('pollPulls()');
  assert.equal(row.label.textContent, 'm : arrêt, suppression des fichiers…');
  await deleted(seen, true);
  assert.equal(row.label.textContent, DONE);
  assert.equal(seen.refreshed, 1);
});

test('reprendre un téléchargement retrouvé le rend à cette page', async () => {
  const view = page();
  const { seen, run, entry } = view;
  await follow(view, { paused: true });
  entry().pause.onclick();
  await settle();
  assert.equal(entry().followed, false);
  // Le suivi ne le retire plus, même absent de la liste.
  seen.list = [];
  await run('pollPulls()');
  assert.equal(view.rows(), 1);
});

test('une suppression en échec ne s\'annonce jamais réussie', async () => {
  for (const fail of [true, false]) {
    const { seen, entry, rows } = await started();
    const row = entry();
    if (fail) seen.fail = 'DELETE /api/models/pull';
    row.stop.onclick();
    await settle();
    // Sinon, un flux coupé avant son résultat.
    if (!fail) seen.deletions[0].close();
    seen.downloads[0].close();
    await settle();
    assert.notEqual(row.label.textContent, DONE);
    assert.deepEqual(seen.notices, fail ? ['panne'] : []);
    assert.deepEqual([rows(), seen.refreshed], [0, 1]);
  }
});

test('on ne relance pas un modèle pendant la suppression de ses fichiers', async () => {
  const view = await started();
  const { seen, run, entry, rows } = view;
  const row = entry();
  row.pause.onclick();
  seen.downloads[0].close();
  await settle();
  row.stop.onclick();
  await settle();
  run('pull("m")');
  await settle();
  assert.equal(seen.downloads.length, 1);
  assert.deepEqual(seen.notices, ['m : attendez la fin de la suppression.']);
  await deleted(seen, true);
  // Une fois fini, le modèle se relance dans une ligne neuve, que rien ne retire.
  run('pull("m")');
  await settle();
  assert.equal(seen.downloads.length, 2);
  await view.fire();
  assert.deepEqual([rows(), entry().active, entry().stop.hidden], [1, true, false]);
});

test('sans octets reçus la progression part de zéro', async () => {
  const view = page();
  await follow(view, { progress: { total: 10 } });
  assert.equal(view.entry().label.textContent, 'm : fichier en cours, 0 % de 1,0 Go');
  view.run('pull("autre")');
  await settle();
  view.seen.downloads[0].push({ total: 10 });
  await settle();
  assert.equal(view.entry('autre').bar.value, 0);
});

test('une coupure ne programme qu\'un nouvel essai, et aucun en pause', async () => {
  const view = page();
  await follow(view);
  view.seen.fail = '/api/models/pulls';
  await view.run('pollPulls()');
  await view.run('pollPulls()');
  assert.deepEqual(view.delays(), [3000]);

  const paused = page();
  await follow(paused, { paused: true });
  paused.seen.fail = '/api/models/pulls';
  await paused.run('pollPulls()');
  assert.deepEqual(paused.delays(), []);
});

test('la page charge ce script et lui fait suivre chaque relecture des modèles', () => {
  const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
  const html = read('index.html');
  assert.ok(html.indexOf('/app.js') < html.indexOf('/pulls.js'));
  const refresh = read('app.js').split('async function refreshModels()')[1].split('\n}\n')[0];
  assert.match(refresh, /^\s*void pollPulls\(\);$/m);
});

test('mis en pause puis relancé ailleurs, un téléchargement retrouvé suit', async () => {
  const view = page();
  await follow(view);
  assert.equal(view.dot(), true);
  await follow(view, { paused: true });
  assert.equal(view.dot(), false);
  await follow(view);
  assert.deepEqual([view.dot(), icon(view.entry())], [true, '#i-pause']);
  await follow(view, { paused: true });
  view.entry().pause.onclick();
  await settle();
  assert.equal(view.seen.requests.at(-1), 'POST /api/models/pull m');
});

test('une ligne en retard ne recouvre pas la suppression en cours', async () => {
  const { seen, entry } = await started();
  entry().stop.onclick();
  await settle();
  seen.downloads[0].push({ total: 200, completed: 100 });
  await settle();
  assert.equal(entry().label.textContent, 'm : arrêt, suppression des fichiers…');
});
