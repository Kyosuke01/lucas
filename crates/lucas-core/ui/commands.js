'use strict';

// Ce que la voix peut commander : une liste fermée, chaque commande pouvant être
// refusée dans les réglages. Elles n'agissent que dans LUCAS. Seule une phrase
// entière et exacte les déclenche : le reste est un message pour le modèle.

const commands = (() => {
  const list = [
    {
      id: 'new',
      say: { fr: 'Nouvelle conversation', en: 'New conversation' },
      fr: ['nouvelle conversation', 'nouvelle discussion'],
      en: ['new conversation', 'new chat'],
    },
    {
      id: 'compact',
      say: { fr: 'Résume la discussion', en: 'Summarize the conversation' },
      fr: ['resume la discussion', 'resume la conversation'],
      en: ['summarize the conversation', 'summarize the chat'],
    },
    {
      id: 'repeat',
      say: { fr: 'Répète', en: 'Repeat' },
      fr: ['repete', 'repete s il te plait', 'peux tu repeter'],
      en: ['repeat', 'say that again'],
    },
    {
      id: 'time',
      say: { fr: 'Quelle heure est-il ?', en: 'What time is it?' },
      fr: ['quelle heure est il', 'quel heure est il', 'il est quelle heure'],
      en: ['what time is it'],
    },
    {
      id: 'date',
      say: { fr: 'Quel jour sommes-nous ?', en: 'What day is it?' },
      fr: ['quel jour sommes nous', 'quel jour on est', 'quelle est la date'],
      en: ['what day is it', 'what is the date', 'what s the date'],
    },
    {
      // Éteindre : sans un mot. « Stop » seul ne fait que le faire taire.
      id: 'exit',
      say: { fr: 'Éteins-toi', en: 'Turn off' },
      fr: [
        'eteins toi', 'eteint toi', 'eteignez vous', 'eteins', 'arrete toi', 'arretes toi', 'arretez vous',
        'ferme toi', 'fermez vous', 'coupe toi', 'desactive toi', 'tu peux t eteindre', 'tu peux t arreter',
        'arrete la discussion', 'arrete la conversation', 'termine la conversation', 'fin de la conversation',
        'quitte', 'quitte le mode vocal', 'ferme le mode vocal', 'au revoir', 'a plus', 'a plus tard',
        'a bientot', 'bonne nuit',
      ],
      en: [
        'turn off', 'turn yourself off', 'shut down', 'stop listening', 'go to sleep', 'exit',
        'exit voice mode', 'goodbye', 'bye', 'good night',
      ],
    },
  ];

  // Sans accents, casse ni ponctuation : la transcription en ajoute à sa guise.
  const normalize = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

  // La politesse autour d'une demande d'extinction ne la change pas.
  const BEFORE = /^(?:(?:dis |hey |he |ok |okay )?lucas |ok |okay |bon |allez |merci |c est bon )+/;
  const AFTER = /(?: lucas| s il te plait| s il vous plait| merci| maintenant| please| now)+$/;

  // Identifiant de la commande dite, si elle est autorisée ; sinon `null`.
  function match(text, language, off = []) {
    const said = normalize(text);
    const bare = said.replace(BEFORE, '').replace(AFTER, '');
    return list.find((c) => !off.includes(c.id)
      && c[language].includes(c.id === 'exit' ? bare : said))?.id ?? null;
  }

  // Pour couper la parole : LUCAS se tait et écoute. Toujours permis.
  const HUSH = {
    fr: ['stop', 'arrete', 'attends', 'attend', 'tais toi', 'chut', 'silence'],
    en: ['stop', 'wait', 'be quiet', 'shut up'],
  };
  const hush = (text, language) => HUSH[language].includes(normalize(text));

  // Mot d'activation, avec les écritures que Whisper lui donne.
  const WAKE = /^[^\p{L}]*(?:(?:ok|okay|hé|he|hey|eh|dis|salut|bonjour|hello)[^\p{L}]+)?(?:lucas|lukas|luca|loucas)(?![\p{L}])[^\p{L}\p{N}]*/iu;

  // Ce qui suit le mot d'activation (vide s'il est seul) ; `null` s'il manque.
  function afterWake(text) {
    const found = WAKE.exec(text);
    return found ? text.slice(found[0].length).trim() : null;
  }

  // Pour ouvrir la conversation depuis la page, un appel explicite : « Dis Lucas ».
  // Le seul prénom ne suffit pas, on peut parler de quelqu'un.
  const CALL = /^[^\p{L}]*(?:(?:dis|dit|di|hé|he|hey|eh|ok|okay|salut|bonjour|hello)[^\p{L}]+(?:lucas|lukas|luca|loucas)|dilucas)(?![\p{L}])[^\p{L}\p{N}]*/iu;
  // « Hé Lucas » est souvent écrit « Et Lucas » : accepté seulement dit seul, sans quoi
  // « et Lucas, il vient ? » ouvrirait la conversation.
  const afterCall = (text) => {
    if (normalize(text) === 'et lucas') return '';
    const found = CALL.exec(text);
    return found ? text.slice(found[0].length).trim() : null;
  };

  return { list, normalize, match, hush, afterWake, afterCall };
})();
