'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');

function prefs(saved) {
  const store = { value: saved };
  const context = {
    load: (key, fallback) => store.value ?? fallback,
    save: (key, value) => { store.value = value; },
  };
  vm.createContext(context);
  vm.runInContext(read('voiceprefs.js'), context);
  const run = (code) => JSON.parse(vm.runInContext(`JSON.stringify(${code})`, context));
  return { store, context, run };
}

test('les réglages absents ou abîmés retombent sur des valeurs utilisables', () => {
  const defaults = { language: 'fr', voice: 'claire', volume: 1, mic: '', wake: false, hesitate: true, clap: false, call: false, off: [] };
  assert.deepEqual(prefs().run('voicePrefs.get()'), defaults);
  const broken = { language: 'de', voice: 'x', volume: 7, mic: 3, wake: 'oui', off: 'tout' };
  assert.deepEqual(prefs(broken).run('voicePrefs.get()'), defaults);
  assert.equal(prefs({ volume: 0 }).run('voicePrefs.get().volume'), 0);
});

test('la voix suit la langue', () => {
  const view = prefs({ language: 'fr', voice: 'pierre', choices: 2 });
  assert.equal(view.run('voicePrefs.get().voice'), 'pierre');
  view.context.change = { language: 'en' };
  vm.runInContext('voicePrefs.set(change)', view.context);
  assert.equal(view.run('voicePrefs.get().voice'), 'claire-en');
});

test('le micro choisi est préféré sans être exigé', () => {
  assert.equal(prefs().run('voicePrefs.constraints().audio.deviceId ?? null'), null);
  assert.deepEqual(prefs({ mic: 'abc' }).run('voicePrefs.constraints().audio.deviceId'), { ideal: 'abc' });
  assert.equal(prefs().run('voicePrefs.constraints().audio.echoCancellation'), true);
});

test('un choix fait avant la voix naturelle ne la masque pas', () => {
  assert.equal(prefs({ voice: 'pierre' }).run('voicePrefs.get().voice'), 'claire');
});

test('les voix proposées et les hésitations préparées sont celles du service', () => {
  const ids = prefs().run('voicePrefs.VOICES.map((v) => v[0])');
  const service = read('..', '..', '..', 'voice', 'server.py');
  const relay = read('..', 'src', 'voice.rs');
  const offered = service.slice(service.indexOf('NATURAL = {'), service.indexOf('DEFAULT_VOICE ='));
  assert.deepEqual(ids, [...offered.matchAll(/"([\w-]+)": \(/g)].map((m) => m[1]));
  assert.ok(relay.includes(`[&str; ${ids.length}] = [${ids.map((id) => `"${id}"`).join(', ')}]`));
  // Exactement les phrases françaises dites par l'interface, « Oui ? » compris.
  const french = read('converse.js').split('  const TEXTS = {')[1].split('    en: {')[0];
  const said = ['first', 'later'].flatMap((key) => [...french.match(new RegExp(`${key}: \\[([^\\]]*)\\]`))[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  said.push(french.match(/yes: '([^']+)'/)[1]);
  const prepared = service.slice(service.indexOf('PREPARED = {'), service.indexOf('\n}\n', service.indexOf('PREPARED = {')));
  assert.deepEqual([...prepared.matchAll(/"([^"]+)"/g)].map((m) => m[1]).filter((t) => t !== 'claire'), said);
});

test('un choix de voix enregistré est retrouvé', () => {
  const view = prefs();
  vm.runInContext('voicePrefs.set({ voice: "pierre" })', view.context);
  assert.equal(view.run('voicePrefs.get().voice'), 'pierre');
});
