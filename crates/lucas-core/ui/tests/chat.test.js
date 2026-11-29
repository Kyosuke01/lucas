'use strict';

// chat.js est un script de page : on le charge avec le strict nécessaire autour.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function page(conversations = []) {
  const calls = { persisted: 0, activity: [], notices: [] };
  const context = {
    conversations,
    current: conversations[0] || null,
    window: { addEventListener() {} },
    $: () => ({ hidden: true, classList: { add() {} } }),
    companion: { done() {}, worry() {} },
    persist: () => { calls.persisted += 1; },
    render: () => {},
    setActivity: (text) => calls.activity.push(text),
    notice: (text) => calls.notices.push(text),
    fileSize: (bytes) => `${bytes} o`,
  };
  vm.createContext(context);
  const source = fs.readFileSync(path.join(__dirname, '..', 'chat.js'), 'utf8');
  vm.runInContext(source, context);
  const run = (code) => vm.runInContext(code, context);
  // Les valeurs viennent d'un autre « realm » : on les copie pour les comparer.
  const plain = (code) => JSON.parse(run(`JSON.stringify(${code})`));
  return { context, calls, run, plain };
}

const user = (content, files) => ({ role: 'user', content, ...(files && { files }) });
const assistant = (content, extra) => ({ role: 'assistant', content, ...extra });

test('un résumé remplace tout ce qui le précède', () => {
  const { context, plain } = page();
  context.messages = [
    user('vieux'), assistant('ancien'),
    { role: 'compact', content: 'R1' },
    user('milieu'),
    { role: 'compact', content: 'R2' },
    user('neuf'), assistant(''),
    { role: 'compact', content: 'pas fini', job: 'j' },
  ];
  const history = plain('contextFor(messages)');
  assert.equal(history.length, 3);
  assert.match(history[0].content, /Résumé.*\nR2$/);
  assert.equal(history[1].role, 'assistant');
  assert.deepEqual(history[2], { role: 'user', content: 'neuf' });
});

test('les extraits de fichiers accompagnent le message', () => {
  const { context, plain } = page();
  context.messages = [user('lis ça', [{ name: 'a.txt', kind: 'fichier texte', size: 3, excerpt: 'abc', truncated: true, notes: ['2 lignes'] }])];
  const [message] = plain('contextFor(messages)');
  assert.equal(message.content, [
    'lis ça',
    '',
    '--- Fichier joint : a.txt (fichier texte, 3 o) ---',
    '2 lignes',
    'Seul un extrait du fichier est fourni ci-dessous.',
    'abc',
    '--- Fin du fichier ---',
  ].join('\n'));
  assert.equal(plain('estimateTokens([{ content: "x".repeat(9) }])'), 3);
});

test('/compact annonce les jetons économisés', () => {
  const conversation = { id: 'c', messages: [
    user('x'.repeat(4000)), assistant('y'.repeat(4000)),
    { role: 'compact', content: '<think>hmm</think>\nrésumé court', job: 'j', before: 2000 },
  ] };
  const { run, calls } = page([conversation]);
  run('conclude("c", "j", { failure: "", cancelled: false })');
  const summary = conversation.messages[2];
  assert.equal(summary.content, 'résumé court');
  assert.equal(summary.job, undefined);
  assert.ok(summary.saved > 1950 && summary.saved < 2000, String(summary.saved));
  assert.equal(calls.persisted, 1);
});

test('un résumé inutile, annulé ou en échec est abandonné', () => {
  for (const [content, outcome] of [
    ['z'.repeat(9000), { failure: '', cancelled: false }],
    ['court', { failure: '', cancelled: true }],
    ['court', { failure: 'panne', cancelled: false }],
  ]) {
    const conversation = { id: 'c', messages: [user('salut'), assistant('oui'), { role: 'compact', content, job: 'j', before: 40 }] };
    page([conversation]).run(`conclude("c", "j", ${JSON.stringify(outcome)})`);
    assert.equal(conversation.messages.length, 2, outcome.failure || String(outcome.cancelled));
  }
});

test('une réponse garde la trace d\'un arrêt ou d\'une erreur', () => {
  const finished = (content, outcome) => {
    const conversation = { id: 'c', renamed: true, messages: [user('q'), assistant(content, { job: 'j' })] };
    page([conversation]).run(`conclude("c", "j", ${JSON.stringify(outcome)})`);
    return conversation.messages[1];
  };
  assert.equal(finished('', { failure: '', cancelled: false }), undefined);
  assert.equal(finished('', { failure: '', cancelled: true }).interrupted, true);
  assert.equal(finished('début', { failure: 'panne', cancelled: false }).error, 'panne');
  const done = finished('fini', { failure: '', cancelled: false });
  assert.deepEqual(Object.keys(done).sort(), ['content', 'role']);
});

test('envoyer joint les fichiers, /compact demande un résumé, arrêter prévient le serveur', async () => {
  const conversation = { id: 'c', renamed: true, title: 't', messages: [user('q'), assistant('r')] };
  const { context, run, plain } = page([conversation]);
  const requests = [];
  Object.assign(context, {
    AbortController,
    $: () => ({ value: 'm', hidden: true, classList: { add() {} }, replaceChildren() {} }),
    companion: { done() {}, worry() {}, think() {}, talk() {} },
    api: (url, method, body) => {
      requests.push({ url, method, body: body && JSON.parse(JSON.stringify(body)) });
      return method === 'DELETE' ? Promise.resolve() : new Promise(() => {});
    },
  });
  run('renderCommands = () => {}; scrollDown = () => {};');
  run('send("lis", [{ name: "a", kind: "k", size: 1, excerpt: "contenu" }])');
  assert.equal(requests[0].body.compact, false);
  assert.match(requests[0].body.messages.at(-1).content, /^lis[\s\S]*contenu/);
  assert.equal(conversation.messages.at(-1).job, requests[0].body.id);
  run('stopRun("c")');
  assert.deepEqual([requests[1].method, requests[1].url], ['DELETE', `/api/chat/${requests[0].body.id}`]);

  run('dropRun("c")');
  conversation.messages.pop();
  run('compact()');
  const compacted = requests.at(-1).body;
  assert.equal(compacted.compact, true);
  assert.equal(plain('current.messages.at(-1)').role, 'compact');
});

test('un titre choisi à la main n\'est pas écrasé', async () => {
  const conversation = { id: 'c', title: 'à moi', renamed: true, messages: [] };
  const { context, run } = page([conversation]);
  context.api = async () => ({ json: async () => ({ title: 'automatique' }) });
  context.renderLocation = () => {};
  context.renderHistory = () => {};
  await run('summarize("c", "m", "x")');
  assert.equal(conversation.title, 'à moi');
  conversation.renamed = false;
  await run('summarize("c", "m", "x")');
  assert.equal(conversation.title, 'automatique');
});

test('la réflexion écrite dans la réponse en est séparée', () => {
  const { plain } = page();
  assert.deepEqual(plain('splitThought("<think>je cherche")'), { thought: 'je cherche', content: '' });
  assert.deepEqual(plain('splitThought("\\n<think>a</think>\\n\\nOui")'), { thought: 'a', content: 'Oui' });
  assert.deepEqual(plain('splitThought("<think></think>Oui")'), { thought: '', content: 'Oui' });
  assert.deepEqual(plain('splitThought("    code")'), { thought: '', content: '    code' });
  assert.deepEqual(plain('splitThought("la balise <think> existe")'), { thought: '', content: 'la balise <think> existe' });
});

test('seules les images du dernier message illustré sont jointes', async () => {
  const { context, run } = page();
  const asked = [];
  context.previews = { get: async (id) => { asked.push(id); return { views: Array(5).fill(id) }; } };
  context.messages = [
    user('avant', [{ id: 'vieux', name: 'a', kind: 'k', size: 1, views: 1 }]),
    user('après', [{ id: 'x', name: 'b', kind: 'k', size: 1, views: 5 }, { id: 'y', name: 'c', kind: 'k', size: 1, views: 5 }]),
    user('rien', [{ id: 'z', name: 'd', kind: 'k', size: 1, views: 0 }]),
  ];
  const sent = await run('withImages(contextFor(messages))');
  assert.deepEqual(asked, ['x', 'y']);
  assert.equal(sent[0].images, undefined);
  assert.deepEqual([...sent[1].images], [...Array(5).fill('x'), ...Array(3).fill('y')]);
  assert.equal(sent[2].images, undefined);
  assert.ok(sent.every((m) => !('attach' in m)));
});

test('une commande n\'est plus proposée une fois écrite en entier', () => {
  const { plain } = page();
  const names = (typed) => plain(`suggestions(${JSON.stringify(typed)}).map((c) => c.name)`);
  assert.deepEqual(names('/'), ['/compact']);
  assert.deepEqual(names('/comp'), ['/compact']);
  for (const typed of ['/compact', '/compact ', '/autre', '/pact', 'bonjour', '']) {
    assert.deepEqual(names(typed), [], typed);
  }
});

test('sans image, ou aperçu disparu, rien n\'est joint ; occupé, rien n\'est proposé', async () => {
  const { context, run, plain } = page([{ id: 'c', messages: [] }]);
  context.previews = { get: async () => null };
  context.messages = [user('a'), user('b', [{ id: 'perdu', name: 'a', kind: 'k', size: 1, views: 1 }])];
  const sent = await run('withImages(contextFor(messages))');
  assert.ok(sent.every((m) => !('images' in m) && !('attach' in m)));
  assert.equal((await run('withImages([{ role: "user", content: "a" }])')).length, 1);
  run('runs.set("c", {})');
  assert.deepEqual(plain('suggestions("/comp")'), []);
});

test('une réponse suivie reçoit les images et garde sa réflexion à part', async () => {
  const conversation = { id: 'c', renamed: true, messages: [user('q'), assistant('', { job: 'j', trace: {} })] };
  const { context, run } = page([conversation]);
  context.current = null;
  let sent;
  Object.assign(context, {
    AbortController,
    companion: { done() {}, worry() {}, think() {}, talk() {} },
    previews: { get: async () => ({ views: ['IMG'] }) },
    api: async (url, method, body) => { if (url === '/api/chat') sent = JSON.parse(JSON.stringify(body)); return {}; },
    readLines: async (response, onLine) => {
      onLine({ info: 'avis' });
      onLine({ message: { thinking: 'je ' } });
      onLine({ message: { content: '<think>pense</think>Oui' } });
    },
  });
  await run('follow("c", "j", { messages: [{ role: "user", content: "q", attach: ["f"] }] })');
  assert.deepEqual(sent.messages, [{ role: 'user', content: 'q', images: ['IMG'] }]);
  const reply = conversation.messages[1];
  assert.equal(reply.content, 'Oui');
  assert.equal(reply.thinking, 'je pense');
  assert.equal(reply.trace.info, 'avis');
  assert.equal(reply.trace.started, undefined);
});

test('/compact n\'envoie pas les images', () => {
  const files = [{ id: 'f', name: 'a', kind: 'k', size: 1, views: 1 }];
  const conversation = { id: 'c', messages: [user('q', files), assistant('r')] };
  const { run } = page([conversation]);
  run('request = (c, role, model, history) => { globalThis.asked = history; }');
  run('$ = () => ({ value: "m" }); compact()');
  assert.ok(run('asked.length === 2 && asked.every((m) => !("attach" in m))'));
});

test('une réflexion sans réponse reste visible', () => {
  const conversation = { id: 'c', renamed: true, messages: [user('q'), assistant('', { job: 'j', thinking: 'hmm' })] };
  page([conversation]).run('conclude("c", "j", { failure: "", cancelled: false })');
  assert.match(conversation.messages[1].error, /sans produire de réponse/);
});

test('chaque discussion garde son modèle, déduit des réponses pour les anciennes', () => {
  const { plain } = page();
  assert.equal(plain('modelOf({ model: "b", messages: [{ role: "assistant", model: "a" }] })'), 'b');
  assert.equal(plain('modelOf({ messages: [{ role: "assistant", model: "a" }, { role: "compact", model: "z" }] })'), 'a');
});

// Page où le sélecteur affiche « b » sur une discussion tenue avec « a ».
function switching(confirmed, messages = [user('q'), assistant('r', { model: 'a' })]) {
  const conversation = { id: 'c', messages };
  const { context, run } = page([conversation]);
  const asked = { modals: 0, synced: 0, requests: [] };
  Object.assign(context, {
    $: () => ({ value: 'b', hidden: true, classList: { add() {} } }),
    modal: async () => { asked.modals += 1; return confirmed; },
    syncModel: () => { asked.synced += 1; },
    asked,
  });
  run('availableModels = ["a", "b"]; updateSend = () => {};');
  run('request = (c, role, model, history, extra) => asked.requests.push({ role, model, ...extra });');
  return { conversation, asked, run };
}

test('changer de modèle demande confirmation puis fait résumer par l\'ancien', async () => {
  const accepted = switching(true);
  await accepted.run('changeModel()');
  assert.equal(accepted.conversation.model, 'b');
  const [sent] = accepted.asked.requests;
  assert.deepEqual([sent.role, sent.model, sent.switched], ['compact', 'a', 'a']);

  const refused = switching(false);
  await refused.run('changeModel()');
  assert.equal(refused.conversation.model, undefined);
  assert.equal(refused.asked.requests.length, 0);
  assert.equal(refused.asked.synced, 1);
});

test('sans réponse en mémoire, le modèle change sans confirmation', async () => {
  const { conversation, asked, run } = switching(true, [user('q')]);
  conversation.model = 'a';
  await run('changeModel()');
  assert.equal(conversation.model, 'b');
  assert.deepEqual([asked.modals, asked.requests.length], [0, 0]);
});

test('le résumé d\'un changement de modèle se garde ; son échec rend l\'ancien', () => {
  const finished = (content, outcome) => {
    const conversation = { id: 'c', model: 'b', messages: [user('q'), assistant('r'),
      { role: 'compact', content, job: 'j', before: 1, switched: 'a' }] };
    page([conversation]).run(`conclude("c", "j", ${JSON.stringify(outcome)})`);
    return conversation;
  };
  const kept = finished('résumé plus long que la discussion', { failure: '', cancelled: false });
  assert.deepEqual([kept.model, kept.messages.length], ['b', 3]);
  for (const outcome of [{ failure: 'panne', cancelled: false }, { failure: '', cancelled: true }]) {
    const dropped = finished('x', outcome);
    assert.deepEqual([dropped.model, dropped.messages.length], ['a', 2]);
  }
});

test('un ancien modèle en échec laisse le nouveau résumer', async () => {
  const { conversation, asked, run } = switching(true);
  conversation.failedWriter = 'a';
  await run('changeModel()');
  assert.equal(asked.requests[0].model, 'b');
});

test('une question devenue périmée ne change rien', async () => {
  for (const change of ['current.model = "c"', 'availableModels = ["a"]']) {
    const { asked, run } = switching(true);
    run(`modal = async () => { ${change}; return true; }`);
    await run('changeModel()');
    assert.equal(asked.requests.length, 0, change);
  }
});

test('modelOf : la dernière réponse qui nomme un modèle', () => {
  const { plain } = page();
  assert.equal(plain('modelOf({ messages: [{ role: "assistant", model: "a" }, { role: "assistant", model: "b" }, { role: "assistant" }] })'), 'b');
});

test('fin d\'un changement : résumé vide, échec, arrêt et réussite', () => {
  const end = (content, outcome, extra = { switched: 'a' }, writer = undefined) => {
    const conversation = { id: 'c', model: 'b', ...(writer && { failedWriter: writer }), messages: [user('q'), assistant('r'),
      { role: 'compact', content, job: 'j', before: 9000, ...extra }] };
    const { context, run, calls } = page([conversation]);
    context.$ = () => ({ hidden: false, classList: { add() {} } });
    run(`conclude("c", "j", ${JSON.stringify(outcome)})`);
    return { conversation, calls };
  };
  const ok = { failure: '', cancelled: false };
  const empty = end('', ok);
  assert.deepEqual([empty.conversation.model, empty.conversation.messages.length], ['a', 2]);
  assert.deepEqual(empty.calls.activity, ['Changement de modèle annulé.']);
  const failed = end('x', { failure: 'panne', cancelled: false });
  assert.equal(failed.conversation.failedWriter, 'a');
  assert.deepEqual(failed.calls.notices, ['Changement de modèle annulé. panne']);
  assert.equal(end('x', { failure: '', cancelled: true }).conversation.failedWriter, undefined);
  const done = end('résumé', ok, undefined, 'a');
  assert.equal(done.conversation.failedWriter, undefined);
  assert.deepEqual(done.calls.activity, ['Modèle changé.']);
  // Un simple /compact ne l'efface pas.
  assert.equal(end('résumé', ok, {}, 'a').conversation.failedWriter, 'a');
});

test('modèle inconnu ou identique : aucune question, choix enregistré', async () => {
  for (const messages of [[user('q'), assistant('r')], [user('q'), assistant('r', { model: 'b' })]]) {
    const { conversation, asked, run } = switching(true, messages);
    run('persist = () => { asked.persisted = true; }');
    await run('changeModel()');
    assert.deepEqual([asked.modals, conversation.model, asked.persisted], [0, 'b', true]);
  }
});

test('ancien modèle disparu : prévenu, le nouveau résume sans les images', async () => {
  const { asked, run } = switching(true, [user('12345678', [{ id: 'f', name: 'a', kind: 'k', size: 1, views: 1 }]), assistant('r', { model: 'a' })]);
  run('availableModels = ["b"]; request = (c, role, model, history, extra) => asked.requests.push({ model, history, ...extra });');
  run('modal = async (question) => { asked.question = question; return true; }');
  await run('changeModel()');
  const [sent] = asked.requests;
  assert.equal(sent.model, 'b');
  assert.equal(sent.history.length, 2);
  assert.ok(sent.history.every((m) => !('attach' in m)));
  assert.ok(sent.before > 0);
  assert.equal(asked.question.text.length, 3);
  assert.equal(asked.question.cancel, true);
});

test('autre discussion ou réponse en cours pendant la question : rien ne change', async () => {
  for (const change of ['current = { id: "d", model: "a", messages: [] }', 'runs.set("c", {})']) {
    const { asked, run } = switching(true);
    run(`modal = async () => { ${change}; return true; }`);
    await run('changeModel()');
    assert.equal(asked.requests.length, 0, change);
  }
});

test('sur l\'accueil, le choix est mémorisé', async () => {
  const { context, run } = page();
  const saved = [];
  Object.assign(context, { $: () => ({ value: 'b' }), save: (key, value) => saved.push(value), MODEL_STORE: 'm' });
  run('updateSend = () => {}');
  await run('changeModel()');
  assert.deepEqual(saved, ['b']);
});

test('un modèle indisponible n\'est pas utilisable', () => {
  const { context, run } = page();
  context.$ = () => ({ value: 'a', selectedOptions: [{ dataset: { missing: '' } }] });
  assert.equal(run('chosenModel()'), '');
  context.$ = () => ({ value: 'a', selectedOptions: [{ dataset: {} }] });
  assert.equal(run('chosenModel()'), 'a');
});

test('modifier un message pendant le changement rend l\'ancien modèle', () => {
  const conversation = { id: 'c', model: 'b', messages: [user('q'), assistant('r'),
    { role: 'compact', content: '', job: 'j', switched: 'a' }] };
  const { context, run } = page([conversation]);
  const nodes = [];
  const asked = [];
  Object.assign(context, {
    element: () => { const node = { append() {}, setAttribute() {}, value: 'q2' }; nodes.push(node); return node; },
    $: () => ({ value: 'b' }),
    previews: { remove() {} },
    fileIds: () => [],
    api: async () => {},
    asked,
  });
  run('request = (c, role, model) => asked.push(model); runs.set("c", { job: "j", controller: {} });');
  run('editing = { id: "c", index: 0, draft: "q" }; editForm(current.messages[0], 0)');
  nodes[0].onsubmit({ preventDefault() {} });
  assert.equal(conversation.model, 'a');
  assert.deepEqual(asked, ['a']);
});

test('la consigne d\'une réponse parlée n\'entre pas dans la discussion', () => {
  const { context, run } = page();
  const asked = [];
  context.$ = () => ({ value: 'm', classList: { add() {} } });
  context.current = null;
  run('globalThis.request = (conversation, role, model, history) => asked.push(history)');
  context.asked = asked;
  run('send("salut", [], "sois bref")');
  run('send("encore")');
  const plain = JSON.parse(JSON.stringify(asked));
  assert.deepEqual(plain[0][0], { role: 'system', content: 'sois bref' });
  assert.equal(plain[0][1].content, 'salut');
  assert.equal(plain[1].some((m) => m.role === 'system'), false);
  assert.equal(context.conversations[0].messages.length, 2);
});
