'use strict';

// La voix : dicter un message et écouter une réponse. Le micro est celui du
// navigateur (Docker n'y a pas accès sur macOS) ; la transcription et la synthèse
// sont faites par LUCAS, sur cette machine.

const voice = (() => {
  // Au-delà, l'enregistrement s'arrête seul.
  const MAX_RECORDING = 2 * 60 * 1000;
  // Longueur d'un morceau lu : le son commence vite, même pour une longue réponse.
  const CHUNK = 600;
  // Volume (valeur efficace, de 0 à 1) au-delà duquel on considère que l'on parle.
  const SPEECH = 0.02;
  // L'animation tient entre deux syllabes, pour ne pas clignoter.
  const HOLD = 350;

  let available = false;
  // 'idle', 'starting', 'recording' ou 'transcribing'.
  let state = 'idle';
  let recorder = null;
  let timer = null;
  // La page de discussion a été quittée avant que le micro ne réponde.
  let cancelled = false;
  // Lecture en cours : { text, controller, source }.
  let playing = null;
  let audio = null;

  // ── Texte à lire ──────────────────────────────────────────────────────────

  // Les mots d'une réponse, sans les signes du markdown. Le code n'est pas lu.
  function words(node) {
    if (typeof node === 'string') return node;
    if (node.type === 'pre') return 'Bloc de code.';
    if (node.type === 'code') return node.text;
    if (node.type === 'hr') return '';
    if (node.type === 'list') return node.items.map((item) => sentences(item)).join('\n');
    if (node.type === 'table') {
      return [node.head, ...node.rows]
        .map((row) => sentence(row.map((cell) => cell.map(words).join('')).join(', ')))
        .join('\n');
    }
    if (node.type === 'quote') return sentences(node.children);
    return node.children.map(words).join('');
  }

  // Une fin de bloc marque une pause à l'oral.
  const sentence = (text) => {
    const trimmed = text.trim();
    return !trimmed || /[.!?:;…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
  };
  const sentences = (nodes) => nodes.map((node) => sentence(words(node))).filter(Boolean).join('\n');
  const speakable = (content) => sentences(markdown.parse(content));

  // Découpe aux fins de phrase, sinon aux espaces.
  function chunks(text, size = CHUNK) {
    const parts = [];
    let rest = text.trim();
    while (rest.length > size) {
      const head = rest.slice(0, size + 1);
      const ends = [...head.matchAll(/[.!?…]\s|\n/g)];
      let cut = ends.length ? ends.at(-1).index + 1 : head.lastIndexOf(' ');
      if (cut <= 0) cut = size;
      parts.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) parts.push(rest);
    return parts;
  }

  // ── Demandes ──────────────────────────────────────────────────────────────

  async function transcribe(blob) {
    // `api` n'envoie que du JSON.
    const response = await fetch('/api/voice/transcribe', {
      method: 'POST',
      headers: { ...vault.headers(), 'Content-Type': 'application/octet-stream' },
      body: blob,
    });
    if (!response.ok) {
      if (response.status === 423) vault.expired();
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || `Erreur ${response.status}`);
    }
    return (await response.json()).text;
  }

  // ── Dictée ────────────────────────────────────────────────────────────────

  function paintMic() {
    const button = $('mic');
    const recording = state === 'recording';
    const label = recording ? 'Arrêter la dictée' : 'Dicter';
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(recording));
    button.title = label;
    button.classList.toggle('recording', recording);
    button.disabled = state === 'starting' || state === 'transcribing';
  }

  function move(next, message = '') {
    state = next;
    paintMic();
    setActivity(message);
  }

  // Anime le micro quand une voix arrive, et seulement alors : on voit ainsi qu'il
  // entend. Rend la fonction qui arrête la mesure.
  function meter(stream) {
    const button = $('mic');
    let source = null;
    let frame = null;
    const quiet = () => {
      button.classList.toggle('speaking', false);
      button.style.setProperty('--level', '0');
    };
    try {
      source = audio.createMediaStreamSource(stream);
      const analyser = audio.createAnalyser();
      analyser.fftSize = 1024;
      // Pas relié aux haut-parleurs : le micro ne doit pas s'entendre.
      source.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      let heard = -HOLD;
      const measure = () => {
        analyser.getFloatTimeDomainData(samples);
        const volume = Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
        const now = performance.now();
        if (volume > SPEECH) heard = now;
        if (now - heard < HOLD) {
          button.classList.toggle('speaking', true);
          button.style.setProperty('--level', Math.min(1, volume * 6).toFixed(2));
        } else quiet();
        frame = requestAnimationFrame(measure);
      };
      measure();
    } catch {
      // Sans mesure, la dictée fonctionne ; le micro reste seulement immobile.
    }
    return () => {
      cancelAnimationFrame(frame);
      source?.disconnect();
      quiet();
    };
  }

  // Ajoute à la saisie sans rien écraser ni envoyer : la personne relit d'abord.
  function insert(text) {
    const input = $('input');
    const before = input.value;
    input.value = before && !/\s$/.test(before) ? `${before} ${text}` : `${before}${text}`;
    input.oninput();
    input.focus();
  }

  async function finish(parts) {
    if (!parts.length) return move('idle');
    move('transcribing', 'Transcription en cours…');
    try {
      const text = await transcribe(new Blob(parts, { type: parts[0].type }));
      move('idle');
      // La saisie suit la personne d'une discussion à l'autre : la dictée aussi.
      if (text) insert(text);
      else setActivity('Aucune parole entendue.', true);
    } catch (error) {
      move('idle');
      notice(readable(error));
    }
  }

  async function record() {
    stop();
    notice('');
    move('starting');
    cancelled = false;
    // Ouvert pendant le clic : sinon Safari ne mesure rien.
    audio ??= new AudioContext();
    void audio.resume();
    let stream = null;
    let unmeter = null;
    const release = () => {
      unmeter?.();
      stream?.getTracks().forEach((track) => track.stop());
    };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // La discussion a été quittée pendant la demande d'autorisation.
      if (cancelled) {
        release();
        move('idle');
        return;
      }
      const parts = [];
      recorder = new MediaRecorder(stream);
      recorder.ondataavailable = ({ data }) => { if (data.size) parts.push(data); };
      recorder.onstop = () => {
        clearTimeout(timer);
        release();
        recorder = null;
        void finish(parts);
      };
      recorder.start();
      unmeter = meter(stream);
    } catch (error) {
      release();
      recorder = null;
      move('idle');
      notice(error.name === 'NotAllowedError'
        ? 'Micro refusé : autorisez-le pour ce site dans le navigateur.'
        : 'Aucun micro utilisable.');
      return;
    }
    timer = setTimeout(() => recorder?.stop(), MAX_RECORDING);
    move('recording', 'Je vous écoute…');
  }

  function toggle() {
    if (state === 'recording') recorder?.stop();
    else if (state === 'idle') void record();
  }

  // ── Lecture ───────────────────────────────────────────────────────────────

  // Coupe le son sans redessiner.
  function silence() {
    if (!playing) return;
    const { controller, source } = playing;
    playing = null;
    controller.abort();
    source?.stop();
  }

  function stop() {
    if (!playing) return;
    silence();
    renderMessages();
  }

  // À chaque affichage des messages : une réponse qui n'y est plus se tait, sinon
  // rien ne permettrait de l'arrêter. `changed` : la ligne d'état vient d'être vidée.
  function sync(changed) {
    if (playing && !current?.messages.some((m) => m.content === playing.content)) silence();
    if (changed && state === 'recording') setActivity('Je vous écoute…');
  }

  // La discussion n'est plus à l'écran : le micro se ferme (la dictée est gardée).
  function leave() {
    if (state === 'starting') cancelled = true;
    if (state === 'recording') recorder?.stop();
    stop();
  }

  // Joue un morceau jusqu'au bout.
  async function play(data, run) {
    const buffer = await audio.decodeAudioData(data);
    if (playing !== run) return;
    await new Promise((resolve) => {
      const source = audio.createBufferSource();
      source.buffer = buffer;
      source.connect(audio.destination);
      source.onended = resolve;
      run.source = source;
      source.start();
    });
  }

  async function listen(content) {
    // Le micro entendrait la lecture.
    if (state === 'starting' || state === 'recording') {
      setActivity('Terminez la dictée avant d\'écouter.', true);
      return;
    }
    stop();
    notice('');
    // Un morceau sans lettre ni chiffre (émoji seul) ne donne aucun son.
    const parts = chunks(speakable(content)).filter((part) => /[\p{L}\p{N}]/u.test(part));
    if (!parts.length) return;
    // Ouvert pendant le clic : sinon Safari refuse de jouer après l'attente.
    audio ??= new AudioContext();
    void audio.resume();
    const run = { content, controller: new AbortController(), source: null };
    playing = run;
    renderMessages();
    const fetched = async (text) => {
      const response = await api('/api/voice/speak', 'POST', { text }, run.controller.signal);
      return response.arrayBuffer();
    };
    try {
      let next = fetched(parts[0]);
      for (let i = 0; i < parts.length; i += 1) {
        const data = await next;
        if (playing !== run) return;
        // Le morceau suivant se prépare pendant que celui-ci est lu.
        if (i + 1 < parts.length) {
          next = fetched(parts[i + 1]);
          // L'échec est traité au tour suivant.
          next.catch(() => {});
        }
        await play(data, run);
        if (playing !== run) return;
      }
    } catch (error) {
      if (playing !== run) return;
      // Le morceau préparé d'avance ne servira plus.
      run.controller.abort();
      notice(readable(error));
    }
    playing = null;
    renderMessages();
  }

  // Bouton d'une réponse : écouter, ou arrêter sa lecture. `null` sans voix.
  function button(content) {
    if (!available) return null;
    const active = playing?.content === content;
    return iconButton(
      active ? 'stop' : 'volume',
      active ? 'Arrêter la lecture' : 'Écouter',
      () => (active ? stop() : void listen(content)),
    );
  }

  // Les boutons n'apparaissent que si LUCAS a un service vocal.
  async function start() {
    try {
      available = (await (await api('/api/voice')).json()).available === true;
    } catch {
      available = false;
    }
    // Sans micro (navigateur ancien, page ouverte hors de localhost) : lecture seule.
    $('mic').hidden = !(available && navigator.mediaDevices?.getUserMedia && globalThis.MediaRecorder);
    $('mic').onclick = toggle;
    paintMic();
    if (available) renderMessages();
  }

  return { speakable, chunks, button, listen, stop, sync, leave, start };
})();
