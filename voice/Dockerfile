# Contexte de build : ce dossier.
FROM python:3.13-slim-trixie AS base
WORKDIR /app
COPY requirements.txt ./
# Versions et empreintes imposées ; paquets déjà construits seulement, aucun script exécuté.
RUN pip install --no-cache-dir --only-binary :all: --require-hashes -r requirements.txt

# Les modèles entrent dans l'image : le service tourne ensuite sans réseau.
FROM base AS models
ARG WHISPER_MODEL=small
COPY download.py ./
RUN python download.py "$WHISPER_MODEL"

FROM base
# Numéros fixés : l'image de lucas-core prépare le même dossier partagé, et Compose
# donne à LUCAS le groupe qui ouvre la prise.
RUN groupadd --system --gid 10002 lucas \
    && useradd --system --no-create-home --uid 10002 --gid 10002 lucas \
    && mkdir /voice && chown 10002:10002 /voice
COPY --from=models /models /models
COPY server.py smoke.py ./
# Peu de fils pour la synthèse : le modèle de discussion occupe les autres cœurs.
ENV SUPERTONIC_INTRA_OP_THREADS=6 SUPERTONIC_INTER_OP_THREADS=1
ENV HF_HUB_OFFLINE=1 PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
USER lucas
CMD ["python", "server.py"]
