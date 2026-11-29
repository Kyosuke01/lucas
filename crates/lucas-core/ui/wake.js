'use strict';

// Appeler LUCAS sans clic : deux claquements de mains, ou « Dis Lucas ». Facultatif.
// Le micro n'est ouvert pour cela que si la page est visible et que rien d'autre ne
// l'utilise ; tout est traité sur la machine et rien n'est gardé.

const wake = (() => {
  // Un claquement : un son très fort et très bref.
  const HIGH = 0.25;
  const LOW = 0.1;
  // Mesuré à travers la fenêtre d'analyse, qui allonge un peu chaque son.
  const BRIEF = 180;
  // Environ 46 ms de son : plus que l'écart entre deux mesures, sans quoi un
  // claquement pouvait passer entre elles.
  const WINDOW = 2048;
  // Écart entre les deux claquements.
  const CLOSE = 100;
  const FAR = 800;
  const TICK = 20;

  // Rend une fonction à nourrir du pic sonore ; `true` au second claquement.
  function clapDetector() {
    let rose = null;
    let last = null;
    return (peak, now) => {
      if (peak > HIGH) {
        rose ??= now;
        return false;
      }
      if (peak >= LOW || rose === null) return false;
      const duration = now - rose;
      rose = null;
      // Un son qui dure n'est pas un claquement : il annule le premier.
      if (duration > BRIEF) {
        last = null;
        return false;
      }
      const gap = last === null ? null : now - last;
      if (gap !== null && gap >= CLOSE && gap <= FAR) {
        last = null;
        return true;
      }
      last = now;
      return false;
    };
  }

  let usable = false;
  // Écoute en cours : { stream, source, timer, abort }.
  let ear = null;

  const wanted = () => {
    if (!usable || document.hidden || converse.isOpen() || voice.busy()) return false;
    const { clap, call } = voicePrefs.get();
    return clap || call;
  };

  function stop() {
    const e = ear;
    if (!e) return;
    ear = null;
    clearTimeout(e.timer);
    e.abort.abort();
    e.source?.disconnect();
    e.stream?.getTracks().forEach((track) => track.stop());
    $('immerse').classList.toggle('awaiting', false);
  }

  function called(request) {
    stop();
    void converse.open(request, true);
  }

  function listenForClaps(e, context) {
    const analyser = context.createAnalyser();
    analyser.fftSize = WINDOW;
    e.source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const clapped = clapDetector();
    const measure = () => {
      if (ear !== e) return;
      analyser.getFloatTimeDomainData(samples);
      const peak = samples.reduce((max, v) => Math.max(max, Math.abs(v)), 0);
      if (voicePrefs.get().clap && clapped(peak, performance.now())) {
        called('');
        return;
      }
      e.timer = setTimeout(measure, TICK);
    };
    measure();
  }

  // Transcrit chaque prise de parole et n'en retient que l'appel.
  async function listenForCall(e, level) {
    const heard = { stream: e.stream, volume: level, noise: 0, samples: [] };
    while (ear === e && voicePrefs.get().call) {
      try {
        const recording = await converse.capture(heard, e.abort.signal);
        if (ear !== e) return;
        if (!recording) continue;
        const text = await voice.transcribe(recording.blob, e.abort.signal, true);
        if (ear !== e) return;
        const request = commands.afterCall(text);
        if (request !== null) {
          called(request);
          return;
        }
      } catch {
        // Service vocal absent un moment : réessayer plus tard.
        await new Promise((resolve) => { e.timer = setTimeout(resolve, 5000); });
      }
    }
  }

  async function listen(key) {
    const e = { key, stream: null, source: null, timer: null, abort: new AbortController() };
    ear = e;
    try {
      const context = voice.unlock();
      const { audio } = voicePrefs.constraints();
      // Les traitements du navigateur étoufferaient les claquements ; rien n'est joué
      // pendant cette attente, il n'y a pas d'écho à annuler.
      const plain = { ...audio, noiseSuppression: false, echoCancellation: false };
      const stream = await navigator.mediaDevices.getUserMedia({ audio: plain });
      if (ear !== e) return stream.getTracks().forEach((track) => track.stop());
      e.stream = stream;
      // Micro débranché : repartir sur celui qui reste.
      for (const track of stream.getTracks()) {
        track.onended = () => {
          if (ear !== e) return;
          stop();
          refresh();
        };
      }
      const { source, volume } = converse.meter(stream, context);
      e.source = source;
      $('immerse').classList.toggle('awaiting', true);
      listenForClaps(e, context);
      void listenForCall(e, volume);
    } catch {
      // Micro refusé ou absent : pas d'appel possible, rien d'autre à faire.
      if (ear === e) stop();
    }
    return undefined;
  }

  // Ouvre ou ferme l'écoute selon les réglages et ce qui se passe. Décidé juste après
  // l'appel : l'état de celui qui prévient est alors posé.
  const refresh = () => queueMicrotask(apply);

  function apply() {
    // Les réglages changés pendant l'écoute prennent effet en la relançant.
    const prefs = usable ? voicePrefs.get() : null;
    const key = prefs ? `${prefs.clap}${prefs.call}${prefs.mic}` : '';
    if (ear && (!wanted() || ear.key !== key)) stop();
    if (!ear && wanted()) void listen(key);
  }

  function start(available) {
    usable = Boolean(available);
    if (!usable) return;
    document.addEventListener('visibilitychange', refresh);
    // Après un rechargement, le navigateur n'ouvre le son qu'à la première action.
    window.addEventListener('pointerdown', () => { if (ear) voice.unlock(); });
    window.addEventListener('pagehide', stop);
    refresh();
  }

  return { start, refresh, clapDetector };
})();
