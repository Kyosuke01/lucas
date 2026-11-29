'use strict';

// La conversation à la voix, plein écran : seul le logo reste. LUCAS écoute en
// continu, y compris pendant qu'il répond : parler le fait taire et la nouvelle
// phrase remplace sa réponse. Tout passe par la page ; rien n'est dit au modèle
// sans être aussi écrit dans la discussion.

const converse = (() => {
  // Silence qui termine une phrase.
  const SILENCE = 800;
  // Son à entendre avant de considérer que l'on parle (un clic ne suffit pas).
  const ONSET = 120;
  // Sans parole, l'enregistrement est jeté et repris.
  const IDLE = 15000;
  const LONGEST = 60000;
  const TICK = 50;
  const SPEECH = 0.02;
  // Mesures prises à l'ouverture pour connaître le bruit de fond.
  const CALIBRATION = 8;
  // Une voix a des creux entre les syllabes : seul un silence plus long fait oublier un
  // début de parole.
  const GAP = 250;
  // Seuil pendant que LUCAS parle. Il monte si son propre son se fait prendre pour une
  // voix (haut-parleurs forts, annulation d'écho faible).
  const OVER_SPEECH = 0.025;
  const OVER_MAX = 0.15;
  const OVER_ONSET = 150;
  const OVER_IDLE = 2500;
  // Attente après laquelle il hésite à voix haute, puis une seconde et dernière fois.
  const HESITATE = [900, 6000];
  // Longueur à partir de laquelle on commence à lire sans attendre la fin de phrase.
  const FIRST = 30;

  // Session ouverte : { stream, source, volume, turn, armed, finish, noise, samples,
  // answer (réponse en cours), speaking, said (ce qu'il vient de dire), hearing }.
  let session = null;

  const TEXTS = {
    fr: {
      brief: 'Conversation à voix haute : réponds comme à l\'oral, en une à trois phrases courtes, sans liste, tableau ni mise en forme.',
      nothing: 'Rien à résumer.',
      summarized: 'Discussion résumée.',
      notSummarized: 'La discussion n\'a pas été résumée.',
      nothingSaid: 'Rien à répéter.',
      // Préparées d'avance par la voix (PREPARED dans voice/server.py). Un « heu » seul
      // sonne faux, et « Mmmh » serait épelé.
      first: ['Hmm, alors…', 'Euh… voyons…', 'Alors, attends…'],
      later: ['Laisse-moi réfléchir…', 'Je réfléchis à la question…'],
      yes: 'Oui ?',
      fresh: 'Nouvelle conversation.',
      noModel: 'Aucun modèle disponible.',
      time: (now) => `Il est ${now.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}.`,
      date: (now) => `Nous sommes ${now.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}.`,
    },
    en: {
      brief: 'Spoken conversation: answer as you would aloud, in one to three short sentences, without lists, tables or formatting.',
      nothing: 'Nothing to summarize.',
      summarized: 'Conversation summarized.',
      notSummarized: 'The conversation was not summarized.',
      nothingSaid: 'Nothing to repeat.',
      first: ['Hmm…', 'Um…'],
      later: ['Let me think…', 'Let me see…'],
      yes: 'Yes?',
      fresh: 'New conversation.',
      noModel: 'No model available.',
      time: (now) => `It is ${now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}.`,
      date: (now) => `Today is ${now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}.`,
    },
  };
  const STATES = {
    starting: 'Ouverture du micro…',
    listening: 'LUCAS écoute.',
    thinking: 'LUCAS réfléchit.',
    speaking: 'LUCAS parle. Parlez ou cliquez sur le logo pour l\'interrompre.',
    off: 'Micro fermé.',
  };

  const wait = (ms, signal) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });

  // ── Écran ─────────────────────────────────────────────────────────────────

  function show(state) {
    const screen = $('immersive');
    for (const other of Object.keys(STATES)) screen.classList.toggle(other, other === state);
    $('immersive-status').textContent = STATES[state];
    level(0);
  }

  // Volume entendu ou prononcé, de 0 à 1 : le logo le suit.
  const level = (value) => $('immersive').style.setProperty('--level', value.toFixed(2));
  const hint = (text) => { $('immersive-hint').textContent = text; };

  // Quand le modèle est une API, ce qui est dit quitte la machine : le dire.
  function warning() {
    const [kind, provider] = $('model').value.split(':');
    return kind === '@api' ? `Vos paroles, transcrites, sont envoyées à l'API « ${provider} ».` : '';
  }

  // ── Écoute ────────────────────────────────────────────────────────────────

  // Une prise de parole : du premier mot au silence qui la suit. L'enregistreur
  // tourne déjà quand on commence à parler, l'attaque n'est donc pas coupée.
  // Rend { blob, over } (`over` : dit par-dessus LUCAS), ou `null` si personne n'a
  // parlé ou si l'écoute est abandonnée.
  function capture(s, signal) {
    return new Promise((resolve) => {
      const parts = [];
      const recorder = new MediaRecorder(s.stream);
      let spoken = 0;
      let quiet = 0;
      let elapsed = 0;
      let timer = null;
      let keep = false;
      let over = false;
      let talking = false;
      const end = (kept) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        s.finish = null;
        keep = kept;
        if (recorder.state !== 'inactive') recorder.stop();
      };
      const cancel = () => end(false);
      recorder.ondataavailable = ({ data }) => { if (data.size) parts.push(data); };
      recorder.onstop = () => resolve(
        keep && parts.length ? { blob: new Blob(parts, { type: parts[0].type }), over } : null,
      );
      const measure = () => {
        const volume = s.volume();
        elapsed += TICK;
        // D'abord le bruit de la pièce : sans quoi un ventilateur passerait pour une voix.
        if (s.samples.length < CALIBRATION) {
          s.samples.push(volume);
          if (s.samples.length === CALIBRATION) s.noise = [...s.samples].sort((a, b) => a - b)[CALIBRATION / 2];
          timer = setTimeout(measure, TICK);
          return undefined;
        }
        // Le seuil suit le bruit de fond, sans quoi la phrase ne finirait jamais : il
        // retombe d'un coup à chaque pause, et ne monte que lentement. La voix de
        // LUCAS n'est pas du bruit de fond.
        if (!s.speaking) {
          s.noise = volume < s.noise ? volume : s.noise + (volume - s.noise) * 0.005;
        }
        const loud = volume > Math.max(s.speaking ? s.over || OVER_SPEECH : SPEECH, s.noise * 2.5);
        if (loud) { spoken += TICK; quiet = 0; } else quiet += TICK;
        const onset = s.speaking ? OVER_ONSET : ONSET;
        if (spoken < onset && quiet >= GAP) spoken = 0;
        // Une parole reconnue le reste, même si LUCAS se met à parler ensuite.
        talking = spoken > 0 && (talking || spoken >= onset);
        if (talking && !s.hearing) heard(s);
        if (talking && s.answer) over = true;
        if (s.hearing || !s.speaking) level(talking ? Math.min(1, volume * 6) : 0);
        if (talking && (quiet >= SILENCE || elapsed >= LONGEST)) return end(true);
        // Jamais au milieu d'un son naissant : l'attaque d'un mot serait perdue.
        if (!spoken && elapsed >= (s.answer ? OVER_IDLE : IDLE)) return end(false);
        timer = setTimeout(measure, TICK);
      };
      signal.addEventListener('abort', cancel, { once: true });
      // Un clic sans qu'on ait parlé n'envoie rien.
      s.finish = () => end(spoken >= ONSET);
      recorder.start();
      timer = setTimeout(measure, TICK);
    });
  }

  // Quelqu'un parle : si LUCAS répondait, il baisse aussitôt la voix pour écouter.
  function heard(s) {
    s.hearing = true;
    if (!s.answer) return;
    voice.duck(true);
    show('listening');
  }

  // Fausse alerte (bruit, écho) : LUCAS reprend.
  function resumeAnswer(s) {
    s.hearing = false;
    voice.duck(false);
    if (s.answer) show(s.speaking ? 'speaking' : 'thinking');
    else show('listening');
  }

  // ── Parole ────────────────────────────────────────────────────────────────

  async function say(text, signal) {
    if (signal.aborted) return;
    const s = session;
    // Propre à cette lecture : la fin d'une lecture abandonnée n'efface pas la suivante.
    const mine = {};
    if (s) {
      s.speaking = mine;
      // Gardé pour reconnaître son propre écho.
      s.said = `${s.said} ${text}`.slice(-6000);
    }
    if (!s?.hearing) show('speaking');
    try {
      await voice.say(text, signal, (value) => { if (!session?.hearing) level(value); });
    } finally {
      if (s?.speaking === mine) s.speaking = false;
    }
  }

  // Le début d'une prise faite par-dessus LUCAS peut être sa propre voix : retirer
  // les premiers mots qui se suivent dans ce qu'il disait.
  function stripEcho(text, said) {
    const words = text.trim().split(/\s+/);
    const spoken = ` ${commands.normalize(said)} `;
    let cut = 0;
    for (let i = 1; i <= words.length; i += 1) {
      const start = commands.normalize(words.slice(0, i).join(' '));
      if (start && !spoken.includes(` ${start} `)) break;
      cut = i;
    }
    // Un seul mot commun ne prouve rien.
    return cut < 2 ? text.trim() : words.slice(cut).join(' ');
  }

  // Les mots entendus se suivent comme dans ce que LUCAS vient de dire : c'est lui
  // qu'on entend. Par paires, pour qu'une question reprenant ses mots passe.
  function isEcho(text, said) {
    const words = commands.normalize(text).split(' ').filter(Boolean);
    const spoken = ` ${commands.normalize(said)} `;
    if (words.length < 3) return !words.length || spoken.includes(` ${words.join(' ')} `);
    const pairs = words.slice(1).map((word, i) => ` ${words[i]} ${word} `);
    return pairs.filter((pair) => spoken.includes(pair)).length >= pairs.length * 0.6;
  }

  // Ce qui est fini d'écrire, donc lisible : jusqu'à la dernière fin de phrase, sans
  // entamer ce dont l'affichage peut encore changer (code, gras, tableau).
  function settled(content, first = false) {
    let ends = [...content.matchAll(/[.!?…](?=\s)|\n/g)];
    // Rien encore dit : une longue première phrase se lit dès la première virgule.
    if (first && !ends.length) {
      ends = [...content.matchAll(/[,;:](?=\s)/g)].filter((m) => m.index >= FIRST);
    }
    let text = ends.length ? content.slice(0, ends.at(-1).index + 1) : '';
    const fences = [...text.matchAll(/^ {0,3}```/gm)];
    if (fences.length % 2) text = text.slice(0, fences.at(-1).index);
    for (const mark of ['**', '`']) {
      const at = [...text.replaceAll('```', '   ').matchAll(mark === '`' ? /`/g : /\*\*/g)];
      if (at.length % 2) text = text.slice(0, at.at(-1).index);
    }
    // Un tableau en cours : ses lignes attendent la suite.
    // Ligne par ligne : une expression régulière sur tout le texte pouvait s'enliser.
    const lines = text.split(/(?<=\n)/);
    while (lines.at(-1)?.includes('|')) lines.pop();
    return lines.join('');
  }

  // Une hésitation au hasard par attente : une courte, puis une phrase.
  const hesitations = ({ first, later }) => [first, later]
    .map((choices) => choices[Math.floor(Math.random() * choices.length)]);

  // Lit la réponse pendant qu'elle s'écrit. `find` rend le message, ou rien s'il a
  // disparu (réponse vide, annulée ou remplacée).
  async function speakReply(find, signal, fillers = []) {
    let said = 0;
    let waited = 0;
    let hesitated = 0;
    while (!signal.aborted) {
      const reply = find();
      const done = !reply?.job;
      const content = reply?.content || '';
      let text = voice.speakable(done ? content : settled(content, !said));
      // Coupée à une virgule, la phrase n'est pas finie : pas de point ajouté.
      if (!done && /[,;:]\.$/.test(text)) text = text.slice(0, -1);
      const next = text.slice(said);
      if (next.trim()) {
        // La position, et non le texte : après une reconnexion, rien n'est redit.
        said = text.length;
        await say(next, signal);
      } else if (done) {
        if (reply?.error) hint(reply.error);
        return;
      } else {
        if (!session?.hearing) show('thinking');
        // Rien encore à lire : hésiter, comme on le ferait, plutôt que se taire.
        if (!said && hesitated < fillers.length && waited >= HESITATE[hesitated] && !session?.hearing) {
          await say(fillers[hesitated], signal);
          hesitated += 1;
          waited = 0;
          continue;
        }
        await wait(150, signal);
        waited += 150;
      }
    }
  }

  // Attend que la discussion à l'écran n'ait plus de réponse en cours.
  async function free(signal) {
    while (!signal.aborted && current && runs.has(current.id)) await wait(100, signal);
  }

  // Envoie un message et lit la réponse, comme s'il avait été tapé.
  async function ask(message, signal, texts, answer) {
    await free(signal);
    if (signal.aborted) return;
    if (!chosenModel()) {
      hint(texts.noModel);
      return say(texts.noModel, signal);
    }
    send(message, [], texts.brief);
    const { id } = current;
    if (answer) answer.conversation = id;
    const { key } = current.messages.at(-1).trace;
    render();
    show('thinking');
    const fillers = voicePrefs.get().hesitate ? hesitations(texts) : [];
    await speakReply(() => byId(id)?.messages.find((m) => m.trace?.key === key), signal, fillers);
  }

  async function execute(command, signal, texts, answer) {
    if (command === 'exit') return close();
    if (command === 'greet') return say(texts.yes, signal);
    if (command === 'new') {
      current = null;
      render();
      return say(texts.fresh, signal);
    }
    if (command === 'time' || command === 'date') return say(texts[command](new Date()), signal);
    if (command === 'repeat') {
      const last = current?.messages.findLast((m) => m.role === 'assistant' && m.content);
      return say(last ? voice.speakable(last.content) : texts.nothingSaid, signal);
    }
    await free(signal);
    if (signal.aborted) return undefined;
    if (!current || contextFor(current.messages).length < 2 || !chosenModel()) return say(texts.nothing, signal);
    const { id } = current;
    // Pour que « stop » arrête aussi le résumé.
    if (answer) answer.conversation = id;
    compact();
    const { key } = current.messages.at(-1).trace;
    show('thinking');
    await free(signal);
    // Un résumé en échec, annulé ou inutile est retiré de la discussion.
    const kept = byId(id)?.messages.some((m) => m.trace?.key === key && m.content);
    return say(kept ? texts.summarized : texts.notSummarized, signal);
  }

  // Ce que la phrase entendue demande : { command }, { message } ou rien.
  function understand(text, s, prefs = voicePrefs.get()) {
    let said = text.trim();
    if (prefs.wake) {
      const rest = commands.afterWake(said);
      if (rest === null && !s.armed) return null;
      s.armed = rest === '';
      said = rest ?? said;
    }
    if (!commands.normalize(said)) return null;
    const command = commands.match(said, prefs.language, prefs.off);
    return command ? { command } : { message: said };
  }

  // Fait taire LUCAS et arrête la réponse qu'il écrit.
  function stopAnswer(s) {
    const { answer } = s;
    if (!answer) return;
    s.answer = null;
    answer.controller.abort();
    if (answer.conversation && runs.has(answer.conversation)) stopRun(answer.conversation);
  }

  // Répond sans bloquer l'écoute.
  function respond(s, request) {
    stopAnswer(s);
    const answer = { controller: new AbortController(), conversation: null };
    const { signal } = answer.controller;
    s.answer = answer;
    s.said = '';
    show('thinking');
    const texts = TEXTS[voicePrefs.get().language];
    const work = request.command
      ? execute(request.command, signal, texts, answer)
      : ask(request.message, signal, texts, answer);
    Promise.resolve(work)
      .catch((error) => {
        if (signal.aborted) return;
        hint(readable(error));
        // Voix en panne : la réponse ne s'écrit pas dans le vide.
        if (answer.conversation && runs.has(answer.conversation)) stopRun(answer.conversation);
      })
      .finally(() => {
        if (s.answer !== answer) return;
        s.answer = null;
        if (session === s && !s.hearing) show('listening');
      });
  }

  // Écoute une prise de parole et décide quoi en faire.
  async function turn(s) {
    s.turn = new AbortController();
    const { signal } = s.turn;
    s.hearing = false;
    if (!s.answer) show('listening');
    const recording = await capture(s, signal);
    if (signal.aborted) return;
    if (!recording) {
      // Après un silence, « Lucas » dit plus tôt ne vaut plus.
      if (!s.answer) s.armed = false;
      if (s.hearing) resumeAnswer(s);
      return;
    }
    if (!s.answer) show('thinking');
    let text;
    try {
      text = await voice.transcribe(recording.blob, signal);
    } catch (error) {
      // Sans quoi LUCAS resterait à voix basse.
      if (!signal.aborted) resumeAnswer(s);
      throw error;
    }
    // Fermé pendant la transcription : la phrase ne compte plus.
    if (signal.aborted) return;
    s.hearing = false;
    const prefs = voicePrefs.get();
    // Toux, bruit : aucun mot, et rien à en conclure sur l'écho.
    if (!commands.normalize(text)) {
      resumeAnswer(s);
      return;
    }
    const words = recording.over ? stripEcho(text, s.said) : text;
    // Sa propre voix, y compris un « attends » qu'il vient de dire.
    if (recording.over && isEcho(words, s.said)) {
      // Il s'est entendu lui-même : exiger un son plus fort la prochaine fois.
      s.over = Math.min(OVER_MAX, (s.over || OVER_SPEECH) * 1.6);
      resumeAnswer(s);
      return;
    }
    // « Éteins-toi » : tout s'arrête sans un mot, mot d'activation exigé ou non.
    if (commands.match(words, prefs.language, prefs.off) === 'exit') {
      stopAnswer(s);
      close();
      return;
    }
    // Une vraie voix : le seuil redescend.
    if (recording.over) s.over = Math.max(OVER_SPEECH, (s.over || OVER_SPEECH) / 1.6);
    // « Stop », « attends » : il se tait et écoute.
    if (commands.hush(words, prefs.language)) {
      stopAnswer(s);
      voice.duck(false);
      return;
    }
    const request = understand(words, s);
    if (!request) {
      resumeAnswer(s);
      // « Lucas » seul : la phrase suivante est pour lui.
      if (s.armed) hint('Oui ?');
      return;
    }
    voice.duck(false);
    hint(warning());
    respond(s, request);
  }

  // ── Ouverture et fermeture ────────────────────────────────────────────────

  // Mesure le volume du micro.
  function meter(stream, context) {
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const volume = () => {
      analyser.getFloatTimeDomainData(samples);
      return Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
    };
    return { source, volume };
  }

  // La session tourne tant qu'elle n'est pas fermée ni remplacée.
  const alive = (s) => session === s;

  const background = () => document.querySelectorAll('body > aside, body > main');

  // `called` : ouvert à la voix ou par claquements ; LUCAS répond « Oui ? » pour dire
  // qu'il est réveillé, sauf si la demande (`first`) était dite avec l'appel.
  async function open(first = '', called = false) {
    if (session) return;
    // « Dis Lucas, éteins-toi » : rien à ouvrir.
    const asked = voicePrefs.get();
    if (first && commands.match(first, asked.language, asked.off) === 'exit') {
      wake.refresh();
      return;
    }
    voice.leave();
    // Pendant le clic : sinon Safari refuse le son.
    const context = voice.unlock();
    const s = { stream: null, source: null, volume: null, turn: new AbortController(), armed: false, finish: null, noise: 0, samples: [], answer: null, speaking: false, said: '', hearing: false, over: 0 };
    session = s;
    // L'écoute d'activation rend le micro.
    wake.refresh();
    $('immersive').hidden = false;
    for (const part of background()) part.inert = true;
    $('immersive-logo').replaceChildren(welcomeMark());
    hint(warning());
    show('starting');
    $('immersive-logo').focus();
    try {
      const stream = await navigator.mediaDevices.getUserMedia(voicePrefs.constraints());
      if (session !== s) return stream.getTracks().forEach((track) => track.stop());
      s.stream = stream;
      // Micro débranché ou autorisation retirée.
      for (const track of stream.getTracks()) track.onended = () => close();
      Object.assign(s, meter(stream, context));
    } catch (error) {
      if (session !== s) return undefined;
      s.stream?.getTracks().forEach((track) => track.stop());
      show('off');
      hint(error.name === 'NotAllowedError'
        ? 'Micro refusé : autorisez-le pour ce site dans le navigateur.'
        : 'Aucun micro utilisable.');
      return undefined;
    }
    if (first) {
      const command = commands.match(first, voicePrefs.get().language, voicePrefs.get().off);
      hint(warning());
      respond(s, command ? { command } : { message: first });
    } else if (called) {
      respond(s, { command: 'greet' });
    }
    while (alive(s)) {
      try {
        await turn(s);
      } catch (error) {
        if (session !== s || s.turn.signal.aborted) continue;
        hint(readable(error));
        await wait(2000, s.turn.signal);
      }
    }
    return undefined;
  }

  function close() {
    const s = session;
    if (!s) return;
    session = null;
    s.turn.abort();
    // La réponse déjà demandée continue de s'écrire dans la discussion ; elle n'est plus lue.
    s.answer?.controller.abort();
    s.answer = null;
    voice.duck(false);
    s.source?.disconnect();
    s.stream?.getTracks().forEach((track) => track.stop());
    $('immersive').hidden = true;
    for (const part of background()) part.inert = false;
    render();
    $('immerse').focus();
    wake.refresh();
  }

  // Clic sur le logo : fait taire LUCAS, ou clôt la phrase qu'on est en train de dire.
  function interrupt() {
    const s = session;
    if (!s) return;
    if (!s.answer) {
      s.finish?.();
      return;
    }
    stopAnswer(s);
    voice.duck(false);
    s.hearing = false;
    show('listening');
  }

  // Le bouton n'apparaît que si LUCAS a un service vocal et le navigateur un micro.
  function start(available) {
    const usable = Boolean(available && navigator.mediaDevices?.getUserMedia && globalThis.MediaRecorder);
    $('immerse').hidden = !usable;
    $('tab-voice-button').hidden = !available;
    $('immerse').onclick = () => void open();
    wake.start(usable);
    $('immersive-close').onclick = close;
    $('immersive-logo').onclick = interrupt;
    window.addEventListener('keydown', (event) => { if (event.key === 'Escape') close(); });
    window.addEventListener('pagehide', close);
    // Onglet masqué : le micro ne reste pas ouvert à l'insu de la personne.
    document.addEventListener('visibilitychange', () => { if (document.hidden) close(); });
    if (available) voicePrefs.bind();
  }

  return { start, open, close, interrupt, understand, settled, isEcho, stripEcho, capture, speakReply, execute, meter, isOpen: () => session !== null };
})();
