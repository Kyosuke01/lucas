# Plan de projet — LUCAS

LUCAS est un assistant personnel inspiré de JARVIS : on lui parle ou on lui écrit, il répond, et il peut exécuter des actions sur la machine, puis sur les appareils connectés de la maison, si on l'y autorise.

Exemples d'usage visés :

- « Démarre mon stream avec mes préférences habituelles. »
- « Ouvre mes outils de travail et prépare ma session. »
- « Éteins les lumières de la cuisine. »
- « Active le mode nuit. »

Le statut de chaque phase est dans [avancement.html](avancement.html).

## Principes

- **Local** : l'inférence, l'interface, la voix et l'exécution tournent sur la machine de l'utilisateur. Une fois les modèles téléchargés, LUCAS fonctionne hors ligne.
- **Gratuit et sans quota** : aucune clé d'API payante ni limite imposée par un service tiers. Le seul coût est le matériel.
- **Open source** : code lisible, auditable et forkable. Pas de boîte noire.
- **Self-hosted** : l'utilisateur choisit les modèles, les mises à jour et l'endroit où sont stockées les données.
- **Contrôlé** : une action sensible n'est exécutée qu'après autorisation explicite, avec journal.

LUCAS est un point d'entrée unique : chat, voix, automatisations et, plus tard, appareils connectés passent par le même assistant.

## Architecture

Le socle actuel est décrit dans [architecture.md](architecture.md) : Ollama pour les modèles, `lucas-core` (Rust) pour le serveur et l'interface, et `lucas-sandbox` pour examiner les fichiers joints sans réseau. L'interface est en JavaScript sans dépendance.

Extensions prévues :

- **Voix** : Whisper pour la transcription, Piper pour la synthèse, un orchestrateur Python pour le pipeline micro → texte → modèle → voix.
- **Actions locales** : un registre d'actions autorisées, une couche de permissions et un journal.
- **Services locaux** : une API ou des agents qui lisent et ajustent les paramètres d'appareils et de services du home-lab, sur autorisation.

## Profils matériels

Le modèle n'est pas imposé : LUCAS propose un profil par défaut au premier lancement, puis laisse changer de modèle dans les réglages.

| Profil | Machine typique | RAM | Modèles | Priorité |
|---|---|---|---|---|
| Lite | PC portable modeste, sans GPU | 8 Go min. | 1B à 3B | Rapidité |
| Standard | PC fixe ou portable récent | 16 Go | 7B | Équilibre |
| Plus | Machine bien équipée | 32 Go | 7B à 13B | Qualité |
| Pro Local | Grosse tour, GPU confortable | 64 Go et plus | 13B et plus | Qualité maximale |

## Expérience utilisateur

L'utilisateur ne voit pas Docker. Il ouvre une interface web locale (`http://localhost:8080`) qui ressemble à une application : chat, voix, réglages, permissions et appareils, système.

Les réglages se gèrent dans l'interface. Les fichiers de configuration existent pour les utilisateurs avancés, mais l'usage courant ne doit jamais demander de modifier `docker-compose.yml` à la main.

Sections prévues dans les réglages :

- **Modèle** : modèle choisi, température, taille du contexte
- **Voix** : langue, micro, voix, volume, activation vocale
- **Actions locales** : applications et scripts autorisés
- **Appareils** : services connectés, permissions, scènes
- **Sécurité** : authentification locale, confirmation des actions sensibles
- **Système** : ports, démarrage automatique, journaux, santé des services
- **Données** : historique, export, purge, chiffrement

## Sécurité

- Les actions sensibles passent par une liste blanche, une confirmation, des rôles et un journal.
- Conversation et exécution sont séparées : le modèle propose, LUCAS décide dans le cadre des permissions.
- Chaque appareil et service est autorisé explicitement, un par un.
- Les services sont isolés dans des conteneurs ; ceux qui traitent des fichiers externes n'ont pas accès au réseau.

## Phases

Le détail de l'avancement est dans [avancement.html](avancement.html).

1. **Base locale minimale** : chat local, gestion des modèles, Docker Compose. Fait.
2. **Voix** : transcription, synthèse, orchestrateur, commandes locales autorisées. En cours.
3. **Actions locales** : registre autorisé, permissions, routines par profil (travail, stream, multimédia, maison). À faire.
4. **Services locaux** : architecture Compose découpée, API de réglages, permissions par appareil, appareils connectés sur autorisation. À faire.

Les phases 2 à 4 se valident une à une. Chaque phase doit rester utilisable seule.
