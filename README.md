# LUCAS

Assistant personnel local : chat avec vos modèles via Ollama, sans cloud obligatoire.

## Démarrer

Prérequis : Docker, 8 Go de RAM.

```bash
git clone https://github.com/Kyosuke01/lucas.git
cd lucas
docker compose up -d
```

Ouvrir <http://localhost:8080>. Taper `/compact` dans une discussion la résume pour
libérer la mémoire du modèle. Chaque discussion garde son modèle ; en changer fait
repartir le nouveau d'un résumé. Pour que LUCAS voie les images, ajouter dans « Modèles »
un modèle « vision » (par exemple `qwen2.5vl:3b`). Le premier démarrage télécharge le modèle (environ 5 Go).

Arrêter : `docker compose down`. Mettre à jour : `docker compose up -d --build`.

Le micro à côté de la saisie dicte un message, à relire avant de l'envoyer ; « Écouter »,
sous une réponse, la lit à voix haute. Le bouton en forme d'onde ouvre une conversation
à la voix où il ne reste que le logo (Échap pour sortir). Tout est fait sur votre machine
(français ou anglais, réglages dans Réglages → Voix). La
première construction télécharge aussi les modèles de voix (environ 1 Go de plus).

LUCAS n'a pas d'authentification : il n'est accessible que depuis votre machine.

## Plus

[Plan](docs/jarvis-local-homelab-plan.md) · [Architecture](docs/architecture.md) · [Roadmap](ROADMAP.md) · [Contribuer](CONTRIBUTING.md) · [Licence MIT](LICENSE)
