'use strict';

// vault.js chiffre avec la vraie cryptographie (WebCrypto de Node) ; le reste de la
// page est réduit à ce qu'il touche.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const KEY = Buffer.alloc(32, 7).toString('base64');
const OTHER_KEY = Buffer.alloc(32, 9).toString('base64');
const CHATS = 'lucas.conversations';
const GROUPS = 'lucas.groups';
const SECRET = JSON.stringify([{ id: 'c', title: 'très privé' }]);

const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

function storage(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

// Un onglet : `local` se partage entre onglets, `session` non.
function tab({ local = storage(), session = storage(), records = new Map(), state, confirm = true } = {}) {
  const nodes = {};
  const seen = { reloads: 0, notices: [], posts: [], dialogs: [], cleared: 0 };
  const context = {
    crypto: webcrypto, TextEncoder, TextDecoder, Blob, atob, btoa,
    localStorage: local,
    sessionStorage: session,
    location: { reload: () => { seen.reloads += 1; } },
    previews: {
      rewrite: async (change) => {
        for (const [id, record] of records) records.set(id, await change(record));
      },
      clear: () => { seen.cleared += 1; records.clear(); },
    },
    $: (id) => { nodes[id] ??= { hidden: true, value: '', textContent: '', focus() {} }; return nodes[id]; },
    notice: (message) => { if (message) seen.notices.push(message); },
    readable: (error) => error.message,
    modal: async (dialog) => { seen.dialogs.push(dialog); return confirm; },
    api: async (url, method = 'GET', body) => {
      if (url === '/api/vault') {
        if (!state) throw new Error('injoignable');
        return { json: async () => state };
      }
      seen.posts.push([url, method, body.password]);
      if (body.password === 'faux mot de passe') throw new Error('Mot de passe incorrect.');
      return { json: async () => ({ key: KEY, session: 'jeton' }) };
    },
  };
  vm.createContext(context);
  vm.runInContext(`${read('vault.js')}\nglobalThis.vault = vault;`, context);
  return { context, vault: context.vault, local, session, records, seen, $: context.$ };
}

// Stockage tel que le laisse un premier chiffrement.
async function sealedStorage() {
  const view = tab({ local: storage({ [CHATS]: SECRET }) });
  await view.vault.adopt(KEY);
  return view.local;
}

const submit = (view, id) => view.$(id).onsubmit({ preventDefault() {} });

test('prendre la clé chiffre ce qui était en clair', async () => {
  const view = tab({ local: storage({ [CHATS]: SECRET, 'lucas.theme': '"dark"' }) });
  assert.equal(view.vault.holds(CHATS), false);
  await view.vault.adopt(KEY);
  assert.match(view.local.getItem(CHATS), /^enc1:/);
  assert.ok(!view.local.getItem(CHATS).includes('privé'));
  assert.equal(view.vault.read(CHATS), SECRET);
  assert.deepEqual([view.vault.holds(CHATS), view.vault.holds(GROUPS), view.vault.holds('lucas.theme')], [true, true, false]);
  // Le thème n'a rien de privé.
  assert.equal(view.local.getItem('lucas.theme'), '"dark"');
});

test('chaque écriture est chiffrée, la dernière l\'emporte', async () => {
  const view = tab();
  await view.vault.adopt(KEY);
  view.vault.write(GROUPS, '"premier"');
  const first = view.vault.write(GROUPS, '"second"');
  assert.equal(view.vault.read(GROUPS), '"second"');
  await first;
  const stored = view.local.getItem(GROUPS);
  assert.ok(stored.startsWith('enc1:') && !stored.includes('second'));
  const other = tab({ local: view.local });
  await other.vault.adopt(KEY);
  assert.equal(other.vault.read(GROUPS), '"second"');
  // Deux chiffrements du même texte diffèrent.
  await view.vault.write(GROUPS, '"second"');
  assert.notEqual(view.local.getItem(GROUPS), stored);
});

test('sans la clé, rien ne se lit ni ne s\'écrase', async () => {
  const local = await sealedStorage();
  const before = local.getItem(CHATS);
  const view = tab({ local });
  assert.equal(view.vault.holds(CHATS), true);
  assert.equal(view.vault.read(CHATS), null);
  await view.vault.write(CHATS, '[]');
  assert.equal(local.getItem(CHATS), before);
  await assert.rejects(view.vault.adopt(OTHER_KEY));
  assert.equal(local.getItem(CHATS), before);
  await view.vault.write(CHATS, '[]');
  assert.equal(local.getItem(CHATS), before, 'une mauvaise clé ne doit pas servir');
});

test('retirer la clé remet tout en clair', async () => {
  const records = new Map([['f', { blob: new Blob(['image privée'], { type: 'image/png' }), thumb: null, views: ['vue privée'] }]]);
  const view = tab({ local: storage({ [CHATS]: SECRET }), session: storage({ 'lucas.key': KEY }), records });
  await view.vault.adopt(KEY);
  const sealed = records.get('f');
  assert.equal(sealed.sealed, true);
  assert.equal(sealed.views, undefined);
  assert.ok(!Buffer.from(sealed.blobs.blob.data).includes('image privée'));
  assert.ok(!Buffer.from(sealed.rest.data).includes('vue privée'));

  await view.vault.release(KEY);
  assert.equal(view.local.getItem(CHATS), SECRET);
  const opened = records.get('f');
  assert.equal(await opened.blob.text(), 'image privée');
  assert.equal(opened.blob.type, 'image/png');
  assert.deepEqual([...opened.views], ['vue privée']);
  assert.equal(opened.thumb, null);
  assert.equal(view.session.getItem('lucas.key'), null);
  assert.equal(view.vault.holds(CHATS), false);
});

test('un autre onglet qui active ou retire le chiffrement fait recharger', async () => {
  const local = await sealedStorage();
  const stale = tab({ local });
  assert.equal(await stale.vault.follow(CHATS), false);
  assert.equal(stale.seen.reloads, 1);

  const view = tab({ local });
  await view.vault.adopt(KEY);
  const writer = tab({ local });
  await writer.vault.adopt(KEY);
  await writer.vault.write(CHATS, '"changé ailleurs"');
  assert.equal(await view.vault.follow(CHATS), true);
  assert.equal(view.vault.read(CHATS), '"changé ailleurs"');

  local.setItem(CHATS, SECRET);
  assert.equal(await view.vault.follow(CHATS), false);
  assert.equal(view.seen.reloads, 1);
  assert.equal(view.vault.holds(CHATS), false);
});

test('au démarrage, un onglet sans clé reste sur l\'écran de verrouillage', async () => {
  const local = await sealedStorage();
  const state = { available: true, enabled: true, open: true, key: null };
  const view = tab({ local, state });
  assert.equal(await view.vault.start(), false);
  assert.equal(view.$('lock').hidden, false);

  const kept = tab({ local, state, session: storage({ 'lucas.key': KEY }) });
  assert.equal(await kept.vault.start(), true);
  assert.equal(kept.$('lock').hidden, true);
  assert.equal(kept.vault.read(CHATS), SECRET);

  // LUCAS redémarré : la clé gardée ne suffit plus.
  const restarted = tab({ local, state: { ...state, open: false }, session: storage({ 'lucas.key': KEY }) });
  assert.equal(await restarted.vault.start(), false);
  assert.equal(restarted.$('lock').hidden, false);

  const unreadable = tab({ local, state, session: storage({ 'lucas.key': 'pas une clé' }) });
  assert.equal(await unreadable.vault.start(), false);
});

test('retiré ailleurs, le chiffrement est défait au démarrage', async () => {
  const local = await sealedStorage();
  const view = tab({ local, state: { available: true, enabled: false, open: true, key: KEY } });
  assert.equal(await view.vault.start(), true);
  assert.equal(local.getItem(CHATS), SECRET);
});

test('un LUCAS redémarré ne fait recharger qu\'une page déjà ouverte', async () => {
  const view = tab({ state: { available: true, enabled: false, open: true, key: null } });
  view.vault.expired();
  assert.equal(view.seen.reloads, 0);
  await view.vault.start();
  view.vault.expired();
  view.vault.expired();
  assert.equal(view.seen.reloads, 1);
});

test('une installation neuve efface les données chiffrées', async () => {
  const local = await sealedStorage();
  local.setItem('lucas.theme', '"dark"');
  const view = tab({ local });
  view.vault.wipe();
  assert.equal(local.getItem(CHATS), null);
  assert.equal(local.getItem('lucas.theme'), '"dark"');
  assert.equal(view.seen.cleared, 1);
});

test('l\'écran de verrouillage envoie le mot de passe et dit s\'il est faux', async () => {
  const view = tab();
  view.vault.bind();
  view.$('unlock-password').value = 'faux mot de passe';
  await submit(view, 'unlock');
  assert.equal(view.$('unlock-error').textContent, 'Mot de passe incorrect.');
  assert.deepEqual([view.seen.reloads, view.session.getItem('lucas.key')], [0, null]);
  view.$('unlock-password').value = 'bon mot de passe';
  await submit(view, 'unlock');
  assert.deepEqual(view.seen.posts.at(-1), ['/api/vault/unlock', 'POST', 'bon mot de passe']);
  assert.deepEqual([view.seen.reloads, view.session.getItem('lucas.key')], [1, KEY]);
});

test('chiffrer demande deux saisies identiques, assez longues, et un accord', async () => {
  for (const [password, again, confirm, notices] of [
    ['court', 'court', true, ['Le mot de passe compte au moins 8 caractères.']],
    ['assez long', 'autre chose', true, ['Les deux saisies diffèrent.']],
    ['assez long', 'assez long', false, []],
  ]) {
    const view = tab({ confirm });
    view.vault.bind();
    view.$('vault-password').value = password;
    view.$('vault-confirm').value = again;
    await submit(view, 'vault-form');
    assert.deepEqual(view.seen.posts, [], password);
    assert.deepEqual(view.seen.notices, notices);
  }
  const view = tab();
  view.vault.bind();
  view.$('vault-password').value = 'assez long';
  view.$('vault-confirm').value = 'assez long';
  await submit(view, 'vault-form');
  assert.deepEqual(view.seen.posts, [['/api/vault/enable', 'POST', 'assez long']]);
  assert.match(view.seen.dialogs[0].text.join(' '), /ne se récupère pas/);
  assert.deepEqual([view.seen.reloads, view.session.getItem('lucas.key')], [1, KEY]);
});

test('retirer le mot de passe prévient que les données ne seront plus chiffrées', async () => {
  for (const confirm of [false, true]) {
    const local = await sealedStorage();
    const view = tab({ local, confirm, state: { available: true, enabled: true, open: true, key: null }, session: storage({ 'lucas.key': KEY }) });
    view.vault.bind();
    await view.vault.start();
    view.$('vault-password').value = 'le mot de passe';
    await submit(view, 'vault-form');
    assert.match(view.seen.dialogs[0].text.join(' '), /ne seront plus chiffrées/);
    assert.equal(view.seen.dialogs[0].danger, true);
    assert.equal(view.seen.posts.length, confirm ? 1 : 0);
    assert.equal(local.getItem(CHATS) === SECRET, confirm);
    if (confirm) assert.equal(view.seen.posts[0][0], '/api/vault/disable');
  }
});

test('la page lit et écrit ses discussions à travers le coffre', async () => {
  const local = await sealedStorage();
  const sealed = local.getItem(CHATS);
  const view = tab({ local });
  const head = read('app.js').split('let conversations')[0];
  vm.runInContext(head, view.context);
  const run = (code) => vm.runInContext(code, view.context);
  // Verrouillé : la liste paraît vide et rien n'est écrasé.
  assert.equal(run('load(STORE, []).length'), 0);
  run('save(STORE, [])');
  assert.equal(local.getItem(CHATS), sealed);
  await view.vault.adopt(KEY);
  assert.equal(run('load(STORE, [])[0].title'), 'très privé');
  run('persist({ id: "d", title: "nouvelle privée" })');
  assert.equal(run('load(STORE, []).length'), 2);
  await view.vault.write(GROUPS, '[]');
  assert.ok(local.getItem(CHATS).startsWith('enc1:') && !local.getItem(CHATS).includes('nouvelle'));
});

// Stockage limité, comme le quota d'un navigateur.
function limited(limit, entries = {}) {
  const local = storage(entries);
  const set = local.setItem;
  local.setItem = (key, value) => {
    let used = String(value).length;
    for (const [name, kept] of local.map) if (name !== key) used += kept.length;
    if (used > limit) throw Object.assign(new Error('plein'), { name: 'QuotaExceededError' });
    set(key, value);
  };
  return local;
}

const BIG = JSON.stringify([{ id: 'c', title: 'x'.repeat(1000) }]);

test('stockage plein : on le dit, rien ne passe pour chiffré', async () => {
  const local = limited(BIG.length + 100, { [CHATS]: BIG });
  const view = tab({ local });
  await view.vault.adopt(KEY);
  assert.equal(local.getItem(CHATS), BIG);
  assert.ok(view.seen.notices.some((text) => text.includes('reste en clair')), view.seen.notices.join());

  // Avant même d'activer : pas de mot de passe si le chiffré ne tiendrait pas.
  const full = tab({ local: limited(BIG.length + 100, { [CHATS]: BIG }) });
  full.vault.bind();
  full.$('vault-password').value = 'assez long';
  full.$('vault-confirm').value = 'assez long';
  await submit(full, 'vault-form');
  assert.deepEqual(full.seen.posts, []);
  assert.match(full.seen.notices.join(), /trop plein pour chiffrer/);
  assert.equal(full.local.getItem('lucas.room'), null);
});

test('un aperçu qui n\'a pas pu être chiffré est signalé', async () => {
  const view = tab();
  view.context.previews.rewrite = async () => 1;
  await view.vault.adopt(KEY);
  assert.match(view.seen.notices.join(), /reste en clair/);
});

test('les anciennes clés relisent, puis la nouvelle remplace', async () => {
  const records = new Map([['f', { blob: null, thumb: null, views: ['ancienne vue'] }]]);
  const before = tab({ local: storage({ [CHATS]: SECRET }), records });
  await before.vault.adopt(OTHER_KEY);
  const after = tab({ local: before.local, records });
  await after.vault.adopt(`${KEY},${OTHER_KEY}`);
  assert.equal(after.vault.read(CHATS), SECRET);
  // Désormais l'ancienne clé seule n'ouvre plus rien.
  await assert.rejects(tab({ local: before.local }).vault.adopt(OTHER_KEY));
  const alone = tab({ local: before.local, records });
  await alone.vault.adopt(KEY);
  assert.equal((await alone.vault.openRecord(records.get('f'))).views[0], 'ancienne vue');
});

test('un onglet en retard ne ressuscite pas ce qu\'un autre a supprimé', async () => {
  const local = storage({ [CHATS]: JSON.stringify([{ id: 'a' }, { id: 'b' }]) });
  const first = tab({ local });
  await first.vault.adopt(KEY);
  const second = tab({ local });
  await second.vault.adopt(KEY);
  const head = read('app.js').split('let conversations')[0];
  for (const view of [first, second]) vm.runInContext(head, view.context);
  // Le premier supprime « a » ; le second, sans l'avoir su, enregistre « b ».
  vm.runInContext('amend(STORE, (list) => list.filter((c) => c.id !== "a"))', first.context);
  await first.vault.write(GROUPS, '[]');
  vm.runInContext('persist({ id: "b", title: "à jour" })', second.context);
  await second.vault.write(GROUPS, '[]');
  const check = tab({ local });
  await check.vault.adopt(KEY);
  assert.deepEqual(JSON.parse(check.vault.read(CHATS)), [{ id: 'b', title: 'à jour' }]);
});

test('la session de l\'onglet accompagne les demandes', async () => {
  const view = tab();
  assert.deepEqual({ ...view.vault.headers() }, {});
  view.vault.bind();
  view.$('unlock-password').value = 'bon mot de passe';
  await submit(view, 'unlock');
  assert.deepEqual({ ...view.vault.headers() }, { 'X-Lucas-Session': 'jeton' });
  view.vault.wipe();
  assert.deepEqual({ ...view.vault.headers() }, {});
  assert.match(read('attachments.js'), /vault\.headers\(\)/);
  assert.equal(read('app.js').match(/\.\.\.vault\.headers\(\)/g).length, 2);
});

const DAMAGED = 'enc1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAAAAAA';

test('un gros historique se relit à l\'identique', async () => {
  const big = JSON.stringify(Array.from({ length: 5000 }, (_, i) => ({ id: i, title: `é${'x'.repeat(40)}` })));
  const local = storage({ [CHATS]: big });
  await tab({ local }).vault.adopt(KEY);
  const other = tab({ local });
  await other.vault.adopt(KEY);
  assert.equal(other.vault.read(CHATS), big);
});

test('une donnée abîmée est gardée à part, jamais écrasée ni effacée', async () => {
  for (const act of [(v) => v.release(KEY), (v) => v.adopt(KEY, true)]) {
    const view = tab({ local: storage({ [CHATS]: DAMAGED, [GROUPS]: '[1]' }) });
    await act(view.vault);
    assert.equal(view.local.getItem(`${CHATS}.altere`), DAMAGED);
    assert.equal(view.local.getItem(CHATS), null);
    assert.match(view.seen.notices.join(), /illisibles/);
    assert.notEqual(view.local.getItem(GROUPS), null);
  }
  // Une clé non confirmée ne touche à rien.
  const strict = tab({ local: storage({ [CHATS]: DAMAGED }) });
  await assert.rejects(strict.vault.adopt(KEY));
  assert.equal(strict.local.getItem(CHATS), DAMAGED);

  // Abîmée en cours de route : l'écriture suivante ne la remplace pas.
  const view = tab();
  await view.vault.adopt(KEY);
  view.local.setItem(CHATS, DAMAGED);
  await view.vault.write(CHATS, '[]');
  assert.equal(view.local.getItem(CHATS), DAMAGED);
  assert.match(view.seen.notices.join(), /pas enregistrées/);
});

test('LUCAS injoignable : rien n\'est touché', async () => {
  const local = await sealedStorage();
  const before = local.getItem(CHATS);
  const view = tab({ local, session: storage({ 'lucas.key': KEY }) });
  assert.equal(await view.vault.start(), true);
  assert.equal(local.getItem(CHATS), before);
  assert.equal(view.seen.cleared, 0);
});

test('retirer attend les écritures en file ; un autre onglet ne les devance pas', async () => {
  const view = tab();
  await view.vault.adopt(KEY);
  view.vault.write(CHATS, '"dernier"');
  await view.vault.release(KEY);
  assert.equal(view.local.getItem(CHATS), '"dernier"');

  const busy = tab({ local: await sealedStorage() });
  await busy.vault.adopt(KEY);
  const pending = busy.vault.write(CHATS, '"en file"');
  await busy.vault.follow(CHATS);
  assert.equal(busy.vault.read(CHATS), '"en file"');
  await pending;
});

test('les écritures passent par le verrou commun aux onglets', async () => {
  const view = tab();
  const names = [];
  view.context.navigator = { locks: { request: (name, task) => { names.push(name); return task(); } } };
  await view.vault.adopt(KEY);
  await view.vault.write(CHATS, '[]');
  assert.deepEqual(names, ['lucas.store']);
});

test('un aperçu illisible reste tel quel', async () => {
  const source = tab({ records: new Map([['f', { blob: null, thumb: null, views: ['v'] }]]) });
  await source.vault.adopt(OTHER_KEY);
  const sealed = source.records.get('f');
  for (const act of [(v) => v.adopt(KEY), (v) => v.release(KEY)]) {
    const view = tab({ records: new Map([['f', sealed]]) });
    await act(view.vault);
    assert.equal(view.records.get('f'), sealed);
  }
});

test('le réglage suit l\'état, et huit caractères sont exigés', async () => {
  for (const enabled of [false, true]) {
    const view = tab({ state: { available: true, enabled, open: false, key: null } });
    await view.vault.start();
    assert.deepEqual([view.$('vault-form').hidden, view.$('vault-confirm').hidden], [false, enabled]);
  }
  for (const [password, posts] of [['ééééééé', 0], ['éééééééé', 1]]) {
    const view = tab();
    view.vault.bind();
    view.$('vault-password').value = password;
    view.$('vault-confirm').value = password;
    await submit(view, 'vault-form');
    assert.equal(view.seen.posts.length, posts, password);
  }
});

// IndexedDB réduit à ce que previews.js utilise.
function database(records, refuse = () => false) {
  const db = {
    createObjectStore() {},
    transaction: () => {
      const transaction = {};
      const done = (result, aborted = false) => {
        setImmediate(() => (aborted ? transaction.onabort() : transaction.oncomplete()));
        return { result };
      };
      transaction.objectStore = () => ({
        get: (id) => done(records.get(id)),
        getAllKeys: () => done([...records.keys()]),
        put: (value, id) => {
          if (refuse(id)) return done(null, true);
          records.set(id, value);
          return done(id);
        },
        delete: (id) => done(records.delete(id)),
        clear: () => done(records.clear()),
      });
      return transaction;
    },
  };
  return {
    open: () => {
      const request = { result: db };
      setImmediate(() => request.onsuccess());
      return request;
    },
  };
}

test('le vrai rangement des aperçus chiffre, relit et compte les refus', async () => {
  const records = new Map();
  let refused = null;
  const view = tab();
  Object.assign(view.context, { indexedDB: database(records, (id) => id === refused), URL });
  const source = read('previews.js').split('// ── Préparation')[0];
  vm.runInContext(`${source}\nglobalThis.previews = previews;`, view.context);
  const { previews } = view.context;
  await previews.put('clair', { blob: null, thumb: null, views: ['avant'] });
  assert.deepEqual([...records.get('clair').views], ['avant']);
  await view.vault.adopt(KEY);
  assert.equal(records.get('clair').sealed, true);
  await previews.put('neuf', { blob: null, thumb: null, views: ['secret'] });
  assert.equal(records.get('neuf').sealed, true);
  assert.equal(records.get('neuf').views, undefined);
  records.set('autre', { views: ['en clair'] });
  refused = 'autre';
  assert.equal(await previews.rewrite(view.vault.sealRecord), 1);
});

// Morceau d'app.js, du texte `from` jusqu'au texte `to`.
const part = (from, to) => {
  const source = read('app.js');
  const start = source.indexOf(from);
  return source.slice(start, to ? source.indexOf(to, start) : undefined);
};

test('seule une installation différente efface les données du navigateur', async () => {
  for (const [known, wiped] of [[null, false], ['ici', false], ['ancienne', true]]) {
    const view = tab();
    const stored = new Map([['lucas.instance', known]]);
    let wipes = 0;
    Object.assign(view.context, {
      api: async () => ({ json: async () => ({ id: 'ici' }) }),
      load: (key, fallback) => stored.get(key) ?? fallback,
      save: (key, value) => stored.set(key, value),
      saveGroups() {},
      STORE: CHATS,
    });
    view.context.vault.wipe = () => { wipes += 1; };
    vm.runInContext(`var conversations, groups, current;\n${part('const INSTANCE_STORE', '$(\'add\').onsubmit')}\nglobalThis.check = checkInstance;`, view.context);
    await view.context.check();
    assert.deepEqual([wipes, stored.get('lucas.instance')], [wiped ? 1 : 0, 'ici'], String(known));
  }
});

test('la page attend le mot de passe avant de lire et d\'afficher', async () => {
  for (const open of [false, true]) {
    const view = tab();
    const done = [];
    const listeners = {};
    const note = (name) => () => { done.push(name); };
    Object.assign(view.context, {
      window: { addEventListener: (name, run) => { listeners[name] = run; } },
      applyTheme() {}, THEME_STORE: 't', STORE: CHATS, GROUP_STORE: GROUPS,
      load: (key) => { done.push(`load ${key}`); return []; },
      checkInstance: async () => done.push('instance'),
      render: note('render'), resume() {}, refreshModels() {}, refreshSystem() {}, loadSettings() {},
      voice: { start: note('voice') },
    });
    Object.assign(view.context.vault, { bind: note('bind'), start: async () => { done.push('start'); return open; } });
    vm.runInContext(`var conversations, groups;\n${part('window.addEventListener(\'DOMContentLoaded\'')}`, view.context);
    await listeners.DOMContentLoaded();
    const before = ['load t', 'bind', 'instance', 'start'];
    assert.deepEqual(done, open ? [...before, `load ${CHATS}`, `load ${GROUPS}`, 'render', 'voice'] : before);
  }
});

test('la page charge le coffre avant ce qui lit les données', () => {
  const html = read('index.html');
  for (const script of ['/app.js', '/history.js', '/previews.js']) {
    assert.ok(html.indexOf('/vault.js') < html.indexOf(script), script);
  }
  assert.match(read('app.js'), /response\.status === 423\) vault\.expired\(\)/);
  assert.match(read('app.js'), /if \(!\(await vault\.follow\(event\.key\)\)\) return;/);
});
