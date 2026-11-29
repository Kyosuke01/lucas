# Contexte de build : ce dossier.
FROM python:3.13-slim-trixie AS base
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Les modèles entrent dans l'image : le service tourne ensuite sans réseau.
FROM base AS models
ARG WHISPER_MODEL=small
COPY download.py ./
RUN python download.py "$WHISPER_MODEL"

FROM base
# Numéro fixé : l'image de lucas-core prépare le même dossier partagé.
RUN useradd --system --no-create-home --uid 10002 lucas \
    && mkdir /voice && chown 10002 /voice
COPY --from=models /models /models
COPY server.py smoke.py ./
ENV HF_HUB_OFFLINE=1 PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
USER lucas
CMD ["python", "server.py"]
