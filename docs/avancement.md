# Avancement de LUCAS

État au 29 novembre 2026, d'après le [plan de projet](jarvis-local-homelab-plan.md).

## Phase 1 — Base locale minimale · Fait

- Chat local avec Ollama et API compatibles OpenAI : réponses en arrière-plan, Markdown, copie, modification, `/compact`
- Gestion des modèles : catalogue, import GGUF, nom d'affichage, renommer, supprimer
- Un modèle par discussion : changer de modèle résume la discussion avec l'ancien ([#74](https://github.com/Kyosuke01/lucas/pull/74))
- Téléchargements de modèles : plusieurs à la fois, pause, reprise, arrêt, reprise après rechargement ([#74](https://github.com/Kyosuke01/lucas/pull/74))
- Premier démarrage : LUCAS télécharge le modèle par défaut (`llama3.2:3b`) ; `down -v` vide les discussions du navigateur
- Discussions épinglées et groupes ; fichiers joints examinés dans un bac à sable
- Réglages, informations système, compagnon animé, démarrage par Docker Compose
- Partiels orphelins retirés à la suppression d'un modèle ([#80](https://github.com/Kyosuke01/lucas/pull/80))
- Fichiers joints et aperçus d'images effacés avec la discussion ou dès l'examen
- CI nettoyée, checks requis sur `main` et `preprod` ([#77](https://github.com/Kyosuke01/lucas/pull/77))
- Contour jaune retiré des champs ([#79](https://github.com/Kyosuke01/lucas/pull/79))
- Chiffrement facultatif des données par mot de passe ([#87](https://github.com/Kyosuke01/lucas/pull/87))

## Phase 2 — Ajout de la voix · À faire

- Transcription locale (Whisper)
- Synthèse vocale locale (Piper)
- Orchestrateur Python : micro → transcription → modèle → voix
- Mot d'activation, si nécessaire
- Commandes locales autorisées, déclenchées par la voix

Résultat attendu : un premier assistant vocal local qui répond et agit sans cloud.

## Phase 3 — Exécution d'actions locales · À faire

- Registre des actions locales autorisées
- Permissions, confirmations et journal
- Ordres en langage naturel traduits en actions concrètes
- Profils d'usage : gaming, travail, stream, multimédia, maison
- Routines : lancer une scène de stream, ouvrir plusieurs applications, régler un environnement de travail, exécuter des scripts préautorisés

Résultat attendu : des routines exécutées sur demande, dans le cadre des permissions.

## Phase 4 — Services locaux · À faire

- Services séparés dans une architecture Compose propre
- API ou agents locaux pour lire et ajuster les paramètres des services
- Interfaces réseau internes stables
- Permissions détaillées par appareil et par service
- Authentification locale
- Appareils connectés et domotique, sur autorisation

Résultat attendu : une architecture qui peut piloter des appareils, si c'est autorisé.
