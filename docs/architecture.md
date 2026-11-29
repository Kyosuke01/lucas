# Architecture

```
Navigateur ──► lucas-core :8080 ──► ollama :11434
                     ├──► lucas-voice (prise Unix, sans réseau)
                     ├──► API compatibles OpenAI (facultatif)
                     └──► volume `lucas_uploads` ◄── lucas-sandbox (sans réseau)
```

| Service | Port (127.0.0.1) | Volume | Rôle |
|---|---|---|---|
| `ollama` | non publié | `ollama_data` | Sert les modèles |
| `ollama-perms` | aucun réseau | `ollama_data` | Ouvre à LUCAS le dossier des fichiers de modèles, puis s'arrête |
| `lucas-core` | 8080 | `lucas_data`, `lucas_uploads`, `ollama_data`, `lucas_voice` | Interface et API (Rust) |
| `lucas-voice` | aucun réseau | `lucas_voice` | Transcrit la voix et lit les réponses |
| `lucas-sandbox` | aucun réseau | `lucas_uploads` | Examine les fichiers joints |

`crates/lucas-core` contient le serveur (`src/`), l'interface sans dépendance (`ui/`)
et les tests (`tests/`). `voice/` contient le service vocal (Python) et ses tests.

## Voix

```
micro du navigateur ──► lucas-core ──► lucas-voice (Whisper) ──► texte dans la saisie
bouton « Écouter »  ──► lucas-core ──► lucas-voice (Piper)   ──► son joué par la page
```

- Le micro est celui du navigateur : sur macOS, un conteneur n'y a pas accès. Il faut
  donc ouvrir LUCAS sur `localhost` (ou `127.0.0.1`) pour dicter.
- La page enchaîne les étapes (pas d'orchestrateur à part : lui n'aurait pas le micro) ;
  la réponse du modèle suit le chemin habituel du chat. Un texte dicté est ajouté à la
  saisie et n'est jamais envoyé seul.
- Micro ouvert, son bouton est jaune et ne s'anime que si une voix arrive : la page
  mesure le volume sur place, rien de plus n'est envoyé.
- La page passe par `lucas-core` (`/api/voice`, `/api/voice/transcribe`,
  `/api/voice/speak`) : mêmes protections que le reste de l'API, mot de passe compris.
- `lucas-voice` est en lecture seule, sans privilège et sans réseau : il écoute sur une
  prise Unix du volume `lucas_voice` et ne peut pas appeler l'API de LUCAS. Ses modèles sont inclus dans l'image au moment de la construire, à des
  révisions fixées. Ni l'audio ni le texte ne sont enregistrés.
- Une dictée dure 2 minutes au plus ; une longue réponse est lue morceau par morceau.
  Les blocs de code ne sont pas lus.
- Français et anglais. Voix « Claire » par défaut ([Supertonic 3](https://huggingface.co/Supertone/supertonic-3),
  style F1, naturelle) ; Siwis, Pierre et Alba (Piper) plus légères. `WHISPER_MODEL` (`tiny`, `base`, `small`, `medium`)
  règle le compromis entre justesse et rapidité de la transcription.

### Conversation vocale

Le bouton en forme d'onde ne laisse à l'écran que le logo. LUCAS écoute en continu,
envoie la phrase après 0,8 s de silence et lit la réponse pendant qu'elle s'écrit (dès la
première virgule d'une longue phrase). Il demande au modèle des réponses courtes, par une
consigne absente de la discussion. Si la réponse tarde, il hésite à voix haute (« Hmm… »,
puis « Voyons voir… » ; refusable) ; ces sons ne sont pas écrits dans la discussion.

On peut le couper en parlant : il se tait aussitôt pour écouter, transcrit, puis remplace
sa réponse par la nouvelle demande. « Stop » ou « attends » le font seulement taire, comme
un clic sur le logo (ou la barre d'espace). Pour ne pas se couper lui-même, il compte sur
l'annulation d'écho du navigateur, retire les mots qui reprennent les siens et, quand il
s'est entendu, exige ensuite un son plus fort ; un casque rend la chose sûre. Échap, la
croix ou le masquage de l'onglet ferment le micro.
Tout ce qui est envoyé au modèle est écrit dans la discussion ; avec une API externe,
l'écran le rappelle.

- **Appel** (facultatif, refusé par défaut) : deux claquements de mains ou « Dis Lucas »
  ouvrent la conversation depuis la page, avec la demande dite à la suite. Le micro reste
  ouvert tant que la page est visible, un point jaune le signale. Les claquements sont
  reconnus par la page ; pour « Dis Lucas », chaque prise de parole est transcrite par
  `lucas-voice` (avec un indice pour reconnaître l'appel dit seul) puis oubliée. Réveillé,
  LUCAS répond « Oui ? ». Page masquée ou fermée, rien n'écoute.
- **Mot d'activation** (facultatif) : seules les phrases commençant par « Lucas » sont
  prises en compte. C'est un filtre sur le texte transcrit, actif dans la conversation
  vocale seulement ; hors d'elle, le micro est fermé.
- **Commandes** : nouvelle conversation, résumer, répéter, heure, date, éteindre (« éteins-toi », « arrête-toi », « au
  revoir »… : tout se coupe sans un mot). Liste
  fermée, phrase exacte, chacune refusable. Elles n'agissent que dans LUCAS : les actions
  sur la machine relèvent de la phase 3.
- **Réglages** (Réglages → Voix) : langue, voix, micro, volume. Gardés par le navigateur,
  non chiffrés.

Licences des composants : Whisper et faster-whisper (MIT) ; Piper
([piper1-gpl](https://github.com/OHF-Voice/piper1-gpl), GPL-3.0, programme séparé du
reste de LUCAS) ; voix `fr_FR-siwis-medium`, corpus
[SIWIS](https://datashare.is.ed.ac.uk/handle/10283/2353) (CC BY 4.0) ;
`fr_FR-upmc-medium`, corpus [UPMC](https://github.com/marytts/upmc-pierre-data)
(CC BY-SA 4.0) ; `en_GB-alba-medium`, corpus
[Alba](https://datashare.ed.ac.uk/handle/10283/3270) (CC BY 4.0). Supertonic 3 : code MIT, modèle
[OpenRAIL-M](https://huggingface.co/Supertone/supertonic-3/blob/main/LICENSE), qui
interdit certains usages ; le projet n'est plus maintenu depuis septembre 2026.

## Réponses

Deux réponses peuvent s'écrire en même temps (`OLLAMA_NUM_PARALLEL`, les suivantes
attendent). La réflexion est affichée à
part : celle que le modèle communique, ou sinon un premier passage où LUCAS lui demande de
raisonner par écrit avant de répondre (réponses plus lentes). Pour une API externe, seule
la réflexion qu'elle fournit est montrée. Un seul modèle est gardé en mémoire à la fois.

La réponse s'écrit dans une tâche du serveur, indépendante de la page : après un
rechargement, la page la relit depuis le début. Les réponses sont gardées en mémoire ;
un redémarrage de LUCAS les perd.

## Arrêt d'un téléchargement

Ollama garde les fichiers partiels et n'offre aucun moyen de les effacer. LUCAS les
supprime lui-même dans `ollama_data`, sauf ceux qu'utilise un modèle installé. Hors
Docker, indiquer le dossier des modèles avec `LUCAS_OLLAMA_MODELS` (par exemple
`~/.ollama/models`). Fermer la page ne l'arrête pas : le téléchargement continue, et la
page le retrouve au rechargement. La pause garde les fichiers pour une reprise.

Si des morceaux d'un fichier partiel manquent, Ollama échoue à chaque reprise
(« remove … partial-0: no such file or directory »). LUCAS efface alors les partiels de ce
fichier et relance le téléchargement une fois. Les partiels d'un même fichier sont toujours
supprimés ensemble.

## Premier démarrage

LUCAS télécharge lui-même le modèle par défaut (`OLLAMA_DEFAULT_MODEL`) s'il manque. Le
téléchargement apparaît dans « Modèles », comme un téléchargement lancé à la main. Un
fichier `default-model.ok` dans `lucas_data` évite de le refaire si on supprime ce modèle.

`docker compose down -v` efface tout : modèles, réglages et identifiant d'installation.
Au chargement suivant, la page constate que l'identifiant a changé et efface les
discussions du navigateur.

## Fichiers joints

LUCAS écrit le fichier dans `lucas_uploads` sans l'ouvrir. `lucas-sandbox` (lecture
seule, sans réseau ni privilège, sans accès à `lucas_data`) le lit sans jamais
l'exécuter et rend un rapport, puis le fichier est effacé. La taille n'est limitée que
par le disque, mais le modèle ne reçoit qu'un extrait du texte (au plus 10 000
caractères). Il lit les PDF (même numérisés) et reconnaît le texte des images et des
vidéos ; la bande-son n'est pas transcrite. Seul un modèle « vision » reçoit les images
elles-mêmes (réduites, et quelques instants des vidéos). Les aperçus sont gardés par le
navigateur (IndexedDB).

## Données

- Les conversations, groupes et extraits de fichiers restent dans le navigateur.
- `lucas_data` garde les réglages, les noms d'affichage et les clés d'API, lisibles par
  LUCAS seul, en clair sauf si un mot de passe est défini.
- Les messages envoyés à une API externe quittent la machine.

## Chiffrement par mot de passe

Facultatif, dans Réglages → Système. Le mot de passe passe par Argon2id (64 Mio, 3 passes)
et ouvre deux clés aléatoires (`vault.json`) : l'une chiffre les réglages, les clés d'API et
les noms d'affichage ; l'autre, remise à la page, chiffre les discussions, les groupes et les
aperçus du navigateur. AES-256-GCM dans les deux cas. Le mot de passe n'est enregistré nulle
part : oublié, les données sont perdues (`docker compose down -v` repart de zéro).

La page le demande à chaque nouvel onglet et après un redémarrage de LUCAS ; sans lui, l'API
refuse tout sauf l'état du service. Retirer le mot de passe remet les données en clair.

Ne sont pas chiffrés : les modèles, le thème et le modèle choisi, un export de conversations.
Une copie en clair antérieure peut subsister sur le disque (navigateur, système de fichiers).

## Sécurité

Sans mot de passe, pas d'authentification : le seul port publié l'est sur la machine
elle-même, et l'API refuse les requêtes venant d'un autre site.
