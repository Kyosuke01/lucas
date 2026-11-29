# Architecture

```
Navigateur ──► lucas-core :8080 ──► ollama :11434
                     ├──► API compatibles OpenAI (facultatif)
                     └──► volume `lucas_uploads` ◄── lucas-sandbox (sans réseau)
```

| Service | Port (127.0.0.1) | Volume | Rôle |
|---|---|---|---|
| `ollama` | non publié | `ollama_data` | Sert les modèles |
| `ollama-perms` | aucun réseau | `ollama_data` | Ouvre à LUCAS le dossier des fichiers de modèles, puis s'arrête |
| `lucas-core` | 8080 | `lucas_data`, `lucas_uploads`, `ollama_data` | Interface et API (Rust) |
| `lucas-sandbox` | aucun réseau | `lucas_uploads` | Examine les fichiers joints |

`crates/lucas-core` contient le serveur (`src/`), l'interface sans dépendance (`ui/`)
et les tests (`tests/`).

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
- `lucas_data` garde les réglages, les noms d'affichage et les clés d'API (en clair,
  lisibles par LUCAS seul).
- Les messages envoyés à une API externe quittent la machine.

## Sécurité

Pas d'authentification : le seul port publié l'est sur la machine elle-même, et l'API
refuse les requêtes venant d'un autre site.
