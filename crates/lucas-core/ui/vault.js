'use strict';

// Chiffrement des données du navigateur (AES-256-GCM). LUCAS donne la clé contre le
// mot de passe ; elle reste dans l'onglet (sessionStorage) et disparaît avec lui.

const vault = (() => {
  // Rangements de localStorage qui contiennent quelque chose de privé.
  const SEALED = ['lucas.conversations', 'lucas.groups'];
  const PREFIX = 'enc1:';
  const SESSION = 'lucas.key';
  // Session de l'API pour cet onglet, envoyée en en-tête.
  const TOKEN = 'lucas.session';
  // Rangement → texte JSON en clair, quand la clé est là.
  const opened = new Map();
  let secret = null;
  // La clé actuelle d'abord, puis les anciennes : pour relire ce qui date d'avant.
  let ring = [];
  // Rangement → nombre d'écritures en attente.
  const queued = new Map();
  let writing = Promise.resolve();
  let enabled = false;
  let started = false;

  const bytes = (encoded) => Uint8Array.from(atob(encoded), (c) => c.codePointAt(0));
  function base64(buffer) {
    const view = new Uint8Array(buffer);
    let text = '';
    // Par tranches : trop d'arguments d'un coup déborderaient la pile.
    for (let i = 0; i < view.length; i += 0x8000) text += String.fromCodePoint(...view.subarray(i, i + 0x8000));
    return btoa(text);
  }
  const encode = (text) => new TextEncoder().encode(text);
  const decode = (data) => new TextDecoder().decode(data);

  // `encoded` : des clés en base64, séparées par des virgules.
  const importKeys = (encoded) => Promise.all(encoded.split(',').map((one) =>
    crypto.subtle.importKey('raw', bytes(one), 'AES-GCM', false, ['encrypt', 'decrypt'])));
  async function encrypt(data) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    return { iv, data: await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, secret, data) };
  }
  // Essaie chaque clé : la dernière erreur dit qu'aucune n'ouvre.
  async function decrypt({ iv, data }, keys = ring) {
    for (let i = 0; ; i += 1) {
      try {
        return await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, keys[i], data);
      } catch (error) {
        if (i >= keys.length - 1) throw error;
      }
    }
  }

  async function seal(text) {
    const { iv, data } = await encrypt(encode(text));
    return `${PREFIX}${base64(iv)}:${base64(data)}`;
  }
  async function unseal(stored, keys = ring) {
    const [iv, data] = stored.slice(PREFIX.length).split(':');
    return decode(await decrypt({ iv: bytes(iv), data: bytes(data) }, keys));
  }

  const raw = (name) => { try { return localStorage.getItem(name); } catch { return null; } };
  const isSealed = (name) => raw(name)?.startsWith(PREFIX) ?? false;

  // Vrai si ce rangement passe par ici : clé présente, ou contenu chiffré sans elle.
  const holds = (name) => SEALED.includes(name) && (secret !== null || isSealed(name));
  // Texte JSON en clair ; `null` s'il n'y a rien ou si c'est verrouillé.
  const read = (name) => opened.get(name) ?? null;

  // Un seul onglet à la fois lit, modifie puis écrit.
  const exclusive = (task) => (globalThis.navigator?.locks ? navigator.locks.request('lucas.store', task) : task());

  // Applique `change` (texte JSON → texte JSON) à ce qui est enregistré à cet instant :
  // un autre onglet a pu écrire. Sans la clé, rien n'est écrit : une valeur en clair
  // écraserait les données chiffrées.
  function update(name, change) {
    if (!secret) return writing;
    // Les lectures voient la modification tout de suite.
    opened.set(name, change(opened.get(name) ?? null));
    queued.set(name, (queued.get(name) || 0) + 1);
    writing = writing.then(() => exclusive(async () => {
      if (!secret) return;
      const stored = raw(name);
      const next = change(stored?.startsWith(PREFIX) ? await unseal(stored) : stored);
      localStorage.setItem(name, await seal(next));
      if (queued.get(name) === 1) opened.set(name, next);
    })).catch((error) => {
      const why = error.name === 'QuotaExceededError'
        ? 'Stockage du navigateur plein : supprimez d\'anciennes discussions.'
        : 'Données enregistrées illisibles : rechargez la page.';
      notice(`Les dernières modifications ne sont pas enregistrées. ${why}`);
    }).finally(() => queued.set(name, queued.get(name) - 1));
    return writing;
  }
  const write = (name, text) => update(name, () => text);

  // Aperçus : les fichiers et le reste sont chiffrés à part.
  async function sealRecord(record) {
    if (!secret || !record || record.sealed) return record;
    const blobs = {};
    const rest = {};
    for (const [name, value] of Object.entries(record)) {
      if (value instanceof Blob) blobs[name] = { type: value.type, ...(await encrypt(await value.arrayBuffer())) };
      else rest[name] = value;
    }
    return { sealed: true, blobs, rest: await encrypt(encode(JSON.stringify(rest))) };
  }
  async function openRecord(record, keys = ring) {
    if (!record?.sealed) return record;
    if (!secret) return null;
    const opening = JSON.parse(decode(await decrypt(record.rest, keys)));
    for (const [name, kept] of Object.entries(record.blobs)) {
      opening[name] = new Blob([await decrypt(kept, keys)], { type: kept.type });
    }
    return opening;
  }

  // Chiffre un aperçu en clair, et repasse sous la clé actuelle ceux d'une ancienne.
  async function renewRecord(record) {
    if (!record?.sealed) return sealRecord(record);
    try {
      await decrypt(record.rest, [secret]);
      return record;
    } catch {
      // Aucune clé ne l'ouvre : il reste tel quel.
      return openRecord(record).then(sealRecord, () => record);
    }
  }

  const bare = (record) => openRecord(record).catch(() => record);

  // Une donnée qu'aucune clé n'ouvre est gardée à part, pour que la suite s'enregistre.
  function setAside(name) {
    try {
      localStorage.setItem(`${name}.altere`, raw(name));
      localStorage.removeItem(name);
    } catch { /* pas de place : elle reste là, intacte */ }
    notice('Des données chiffrées sont illisibles. Elles ont été mises de côté dans ce navigateur.');
  }

  // Prend les clés : ouvre ce qui est chiffré, chiffre ce qui était encore en clair.
  // Des clés qui n'ouvrent pas les données ne changent rien, sauf si LUCAS vient de les
  // confirmer (`trusted`) : la donnée est alors abîmée.
  async function adopt(encoded, trusted = false) {
    const keys = await importKeys(encoded);
    const found = [];
    const damaged = [];
    for (const name of SEALED) {
      const stored = raw(name);
      if (stored === null) continue;
      try {
        found.push([name, stored.startsWith(PREFIX) ? await unseal(stored, keys) : stored]);
      } catch (error) {
        if (!trusted) throw error;
        damaged.push(name);
      }
    }
    ring = keys;
    [secret] = keys;
    for (const name of damaged) setAside(name);
    for (const [name, text] of found) {
      opened.set(name, text);
      await write(name, text);
    }
    const clear = SEALED.some((name) => raw(name) !== null && !isSealed(name));
    const failed = await previews.rewrite(renewRecord);
    // Le dire : sinon on croirait tout chiffré.
    if (clear || failed) {
      notice('Stockage plein : une partie des données reste en clair. Supprimez d\'anciennes discussions, puis rechargez.');
    }
  }

  function forget() {
    secret = null;
    ring = [];
    opened.clear();
    try {
      sessionStorage.removeItem(SESSION);
      sessionStorage.removeItem(TOKEN);
    } catch { /* rien à oublier */ }
  }

  // Remet tout en clair, puis oublie les clés.
  async function release(encoded) {
    await writing;
    ring = await importKeys(encoded);
    [secret] = ring;
    for (const name of SEALED) {
      if (!isSealed(name)) continue;
      try {
        localStorage.setItem(name, await unseal(raw(name)));
      } catch {
        setAside(name);
      }
    }
    // Un aperçu illisible reste tel quel.
    await previews.rewrite(bare);
    forget();
  }

  // Un autre onglet a écrit. Faux : la page se recharge, son état n'est plus le bon.
  async function follow(name) {
    const stored = raw(name);
    const sealed = stored?.startsWith(PREFIX) ?? false;
    // Chiffrement activé ou retiré ailleurs.
    if (stored !== null && sealed !== (secret !== null) && SEALED.includes(name)) {
      forget();
      location.reload();
      return false;
    }
    // Des écritures en attente repartiront de ce contenu : ne pas les devancer.
    if (sealed) {
      const text = await unseal(stored);
      if (!queued.get(name)) opened.set(name, text);
    } else if (secret) opened.delete(name);
    return true;
  }

  // Installation neuve : ces données n'ont plus de clé, elles partent.
  function wipe() {
    forget();
    for (const name of SEALED) {
      try { localStorage.removeItem(name); } catch { /* stockage indisponible */ }
    }
    previews.clear();
  }

  function showLock() {
    $('lock').hidden = false;
    $('unlock-password').focus();
  }

  // Avant tout affichage. Faux : la page attend le mot de passe.
  async function start() {
    let state;
    try {
      state = await (await api('/api/vault')).json();
    } catch {
      // LUCAS injoignable : sans clé, rien de chiffré n'est lu ni écrasé.
      started = true;
      return true;
    }
    enabled = state.enabled;
    show(state.available);
    let kept = null;
    try { kept = sessionStorage.getItem(SESSION); } catch { /* demandé à chaque fois */ }
    if (enabled) {
      if (state.open && kept) {
        try {
          await adopt(kept, true);
          started = true;
          return true;
        } catch { /* clé illisible : redemander */ }
      }
      showLock();
      return false;
    }
    // Retiré, peut-être depuis un autre navigateur : celui-ci retrouve ses données.
    if (state.key) {
      try { await release(state.key); } catch { notice('Des discussions chiffrées n\'ont pas pu être relues.'); }
    }
    forget();
    started = true;
    return true;
  }

  // LUCAS a redémarré : le mot de passe est redemandé.
  function expired() {
    if (!started) return;
    started = false;
    forget();
    location.reload();
  }

  // Réglage dans « Système ».
  function show(available = true) {
    $('vault-form').hidden = !available;
    $('vault-state').textContent = enabled
      ? 'Vos données sont chiffrées. Saisissez le mot de passe pour le retirer.'
      : 'Facultatif : chiffre discussions, aperçus, réglages et clés d\'API. Un mot de passe oublié ne se récupère pas.';
    $('vault-confirm').hidden = enabled;
    $('vault-submit').textContent = enabled ? 'Retirer le mot de passe' : 'Chiffrer mes données';
  }

  async function post(path, password) {
    return (await api(path, 'POST', { password })).json();
  }

  function keep({ key, session }) {
    sessionStorage.setItem(SESSION, key);
    sessionStorage.setItem(TOKEN, session);
  }

  // En-têtes à joindre à chaque demande à l'API.
  function headers() {
    let token = null;
    try { token = sessionStorage.getItem(TOKEN); } catch { /* pas de session */ }
    return token ? { 'X-Lucas-Session': token } : {};
  }

  // Le texte chiffré est plus long d'un tiers : vérifier qu'il tiendra.
  function roomToEncrypt() {
    const extra = SEALED.reduce((sum, name) => sum + Math.ceil((raw(name)?.length || 0) * 1.7) + 100, 0);
    try {
      localStorage.setItem('lucas.room', 'x'.repeat(extra));
      return true;
    } catch (error) {
      return error.name !== 'QuotaExceededError';
    } finally {
      try { localStorage.removeItem('lucas.room'); } catch { /* rien à retirer */ }
    }
  }

  async function enable(password) {
    if (password.length < 8) return notice('Le mot de passe compte au moins 8 caractères.');
    if (password !== $('vault-confirm').value) return notice('Les deux saisies diffèrent.');
    const ok = await modal({
      title: 'Chiffrer vos données ?',
      text: [
        'Le mot de passe sera demandé à chaque nouvel onglet et après un redémarrage de LUCAS.',
        'Oublié, il ne se récupère pas : les données chiffrées seraient perdues.',
      ],
      ok: 'Chiffrer',
      cancel: true,
    });
    if (!ok) return undefined;
    if (!roomToEncrypt()) return notice('Stockage du navigateur trop plein pour chiffrer : supprimez d\'anciennes discussions.');
    keep(await post('/api/vault/enable', password));
    // Au rechargement, la clé chiffre tout ce qui est encore en clair.
    location.reload();
    return undefined;
  }

  async function disable(password) {
    const ok = await modal({
      title: 'Retirer le mot de passe ?',
      text: [
        'Vos données ne seront plus chiffrées.',
        'Discussions, réglages et clés d\'API seront lisibles par quiconque accède à cet ordinateur.',
      ],
      ok: 'Retirer',
      cancel: true,
      danger: true,
    });
    if (!ok) return;
    await release((await post('/api/vault/disable', password)).key);
    location.reload();
  }

  function bind() {
    $('unlock').onsubmit = async (event) => {
      event.preventDefault();
      const button = $('unlock-submit');
      button.disabled = true;
      $('unlock-error').textContent = '';
      try {
        keep(await post('/api/vault/unlock', $('unlock-password').value));
        location.reload();
        return;
      } catch (error) {
        $('unlock-error').textContent = readable(error);
      }
      button.disabled = false;
    };
    $('vault-form').onsubmit = async (event) => {
      event.preventDefault();
      notice('');
      const password = $('vault-password').value;
      if (!password) return;
      try {
        await (enabled ? disable(password) : enable(password));
      } catch (error) {
        notice(readable(error));
      }
    };
  }

  return { holds, read, write, update, headers, adopt, release, follow, wipe, start, expired, bind, sealRecord, openRecord };
})();
