'use strict';

// Réglages de la voix. Ils restent dans ce navigateur (le micro en dépend) et ne
// contiennent rien de privé.

const voicePrefs = (() => {
  const STORE = 'lucas.voice';
  const LANGUAGES = [['fr', 'Français'], ['en', 'English']];
  // [identifiant, nom, langue] : les voix incluses dans lucas-voice.
  // La première de chaque langue sert par défaut.
  const VOICES = [
    ['claire', 'Claire (femme, naturelle)', 'fr'],
    ['claire-en', 'Claire (female, natural)', 'en'],
    ['siwis', 'Siwis (femme, légère)', 'fr'],
    ['pierre', 'Pierre (homme, légère)', 'fr'],
    ['alba', 'Alba (female, light)', 'en'],
  ];
  // Un choix fait avant l'arrivée de la voix naturelle ne la masque pas.
  const CHOICES = 2;

  // Toujours des valeurs utilisables, quoi qu'on lise.
  function get() {
    const saved = load(STORE, {});
    const language = LANGUAGES.some(([id]) => id === saved.language) ? saved.language : 'fr';
    const fits = VOICES.filter((v) => v[2] === language);
    const volume = Number(saved.volume ?? 1);
    return {
      language,
      voice: saved.choices === CHOICES && fits.some(([id]) => id === saved.voice)
        ? saved.voice : fits[0][0],
      volume: volume >= 0 && volume <= 1 ? volume : 1,
      mic: typeof saved.mic === 'string' ? saved.mic : '',
      wake: saved.wake === true,
      // « Hmm… » pendant qu'il réfléchit : permis tant qu'on ne le refuse pas.
      hesitate: saved.hesitate !== false,
      // Ouvrir la conversation sans clic : micro ouvert en attente, refusé par défaut.
      clap: saved.clap === true,
      call: saved.call === true,
      // Commandes refusées ; les autres sont autorisées.
      off: Array.isArray(saved.off) ? saved.off : [],
    };
  }

  const set = (change) => save(STORE, { ...get(), ...change, choices: CHOICES });

  // Le micro choisi s'il est là, sinon celui par défaut.
  function constraints() {
    const { mic } = get();
    return {
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        ...(mic && { deviceId: { ideal: mic } }),
      },
    };
  }

  // ── Panneau des réglages ──────────────────────────────────────────────────

  function options(select, entries, chosen) {
    select.replaceChildren(...entries.map(([value, text]) => {
      const option = element('option', '', text);
      option.value = value;
      return option;
    }));
    select.value = chosen;
  }

  // Les noms des micros ne sont connus qu'une fois le micro autorisé.
  async function listMics() {
    let devices = [];
    try {
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch { /* liste indisponible : micro par défaut */ }
    const mics = devices.filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default');
    const entries = mics.map((d, i) => [d.deviceId, d.label || `Micro ${i + 1}`]);
    const { mic } = get();
    options($('voice-mic'), [['', 'Micro par défaut'], ...entries],
      entries.some(([id]) => id === mic) ? mic : '');
  }

  function paint() {
    const prefs = get();
    options($('voice-language'), LANGUAGES, prefs.language);
    options($('voice-name'), VOICES.filter((v) => v[2] === prefs.language), prefs.voice);
    $('voice-volume').value = String(Math.round(prefs.volume * 100));
    $('voice-wake').checked = prefs.wake;
    $('voice-hesitate').checked = prefs.hesitate;
    $('voice-clap').checked = prefs.clap;
    $('voice-call').checked = prefs.call;
    $('voice-commands').replaceChildren(...commands.list.map(({ id, say }) => {
      const label = element('label', 'check');
      const box = element('input');
      box.type = 'checkbox';
      box.checked = !prefs.off.includes(id);
      box.onchange = () => {
        const others = get().off.filter((other) => other !== id);
        set({ off: box.checked ? others : [...others, id] });
      };
      label.append(box, element('span', '', `« ${say[prefs.language]} »`));
      return label;
    }));
    void listMics();
  }

  // Fait entendre la voix choisie ; un nouvel essai coupe le précédent.
  let trying = null;
  function sample() {
    trying?.abort();
    trying = new AbortController();
    voice.unlock();
    const text = get().language === 'en' ? 'Hello, I am LUCAS.' : 'Bonjour, je suis LUCAS.';
    voice.say(text, trying.signal).catch((error) => notice(readable(error)));
  }

  function bind() {
    $('voice-language').onchange = () => { set({ language: $('voice-language').value }); paint(); };
    $('voice-name').onchange = () => set({ voice: $('voice-name').value });
    $('voice-mic').onchange = () => set({ mic: $('voice-mic').value });
    $('voice-volume').oninput = () => set({ volume: Number($('voice-volume').value) / 100 });
    $('voice-wake').onchange = () => set({ wake: $('voice-wake').checked });
    $('voice-hesitate').onchange = () => set({ hesitate: $('voice-hesitate').checked });
    for (const key of ['clap', 'call']) {
      $(`voice-${key}`).onchange = () => { set({ [key]: $(`voice-${key}`).checked }); wake.refresh(); };
    }
    $('voice-try').onclick = sample;
    paint();
  }

  return { get, set, constraints, bind, paint, VOICES };
})();
