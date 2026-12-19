"""Voix locale de LUCAS : transcription (Whisper) et synthèse (Piper).

Sans aucun réseau : seul lucas-core l'appelle, par une prise Unix sur un volume
qu'eux seuls partagent. Rien n'est enregistré : l'audio et le texte restent en mémoire le temps de la demande.
"""

import io
import json
import os
import socketserver
import sys
import threading
import wave
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qsl, urlsplit

# Une dictée de quelques minutes tient largement dedans.
MAX_AUDIO = 10 * 1024 * 1024
MAX_TEXT = 5000
MAX_SECONDS = 5 * 60
# Demandes en cours ou en attente, au plus : chacune occupe un fil d'exécution.
MAX_WAITING = 8
SAMPLE_RATE = 16_000
LANGUAGES = ("fr", "en")
# Indice donné à Whisper quand on attend l'appel : dit seul, « Dis Lucas » est sinon
# écrit « Deluca » ou « Dinuk ».
CALLS = {"fr": "Dis Lucas", "en": "Hey Lucas"}
# Voix naturelles (Supertonic) : (style, langue). La première sert par défaut.
NATURAL = {"claire": ("F1", "fr"), "claire-en": ("F1", "en")}
# Voix légères (Piper) : (fichier, locuteur du fichier).
VOICES = {"siwis": ("siwis", None), "pierre": ("upmc", 1), "alba": ("alba", None)}
DEFAULT_VOICE = "claire"
# Plus d'étapes : plus naturel et plus lent (5 : environ 0,6 s pour une phrase courte).
STEPS = 5
# Les hésitations ne changent jamais : préparées au démarrage, en meilleure qualité,
# elles partent aussitôt. Mêmes textes que dans l'interface (converse.js).
PREPARED_STEPS = 16
PREPARED = {
    "claire": [
        "Hmm, alors…", "Euh… voyons…", "Alors, attends…",
        "Laisse-moi réfléchir…", "Je réfléchis à la question…", "Oui ?",
    ],
}


class Refused(Exception):
    """Demande refusée ; le message est montré à la personne."""


def bounded(chunks, limit=MAX_SECONDS * SAMPLE_RATE):
    """Rassemble les échantillons décodés et s'arrête dès que c'est trop long :
    quelques Mo très compressés peuvent représenter des heures de silence."""
    kept, total = [], 0
    for chunk in chunks:
        total += len(chunk)
        if total > limit:
            raise Refused("Enregistrement trop long.")
        kept.append(chunk)
    return kept


def frames(audio):
    """Échantillons mono 16 kHz de l'enregistrement, au fil du décodage."""
    import av

    with av.open(io.BytesIO(audio)) as container:
        # Sinon un fil par cœur, gardé jusqu'au passage du ramasse-miettes : en quelques
        # demandes, le plafond de fils du conteneur est atteint.
        resampler = av.AudioResampler(
            format="s16", layout="mono", rate=SAMPLE_RATE, threads=1
        )
        for frame in container.decode(audio=0):
            for output in resampler.resample(frame):
                yield output.to_ndarray().reshape(-1)
        for output in resampler.resample(None):
            yield output.to_ndarray().reshape(-1)


def decode(audio):
    import numpy

    try:
        kept = bounded(frames(audio))
    except Refused:
        raise
    except Exception as error:
        # Le type seul : un défaut du service ne doit pas passer inaperçu.
        print(f"Décodage impossible : {type(error).__name__}", file=sys.stderr)
        raise Refused("Enregistrement illisible.") from error
    if not kept:
        return numpy.zeros(0, dtype=numpy.float32)
    return numpy.concatenate(kept).astype(numpy.float32) / 32768.0


class Engine:
    """Whisper et la voix naturelle chargés au départ, les voix légères au premier
    usage. Un calcul à la fois."""

    def __init__(self, whisper_dir, voices_dir):
        # Importés ici : les tests du serveur n'ont pas besoin des modèles.
        import onnxruntime
        from faster_whisper import WhisperModel
        from piper import PiperVoice, SynthesisConfig
        from supertonic import TTS

        # Aucun réseau de toute façon ; autant ne rien tenter d'envoyer.
        onnxruntime.disable_telemetry_events()
        self.whisper = WhisperModel(whisper_dir, device="cpu", compute_type="int8")
        self.load = lambda file: PiperVoice.load(os.path.join(voices_dir, f"{file}.onnx"))
        self.settings = SynthesisConfig
        self.voices = {}
        self.listening = threading.Lock()
        self.speaking = threading.Lock()
        self.natural = TTS(
            model_dir=os.path.join(voices_dir, "supertonic"), auto_download=False
        )
        self.styles = {
            style: self.natural.get_voice_style(voice_name=style)
            for style, _ in NATURAL.values()
        }
        self.prepared = {
            (name, text): self.render(text, name, PREPARED_STEPS)
            for name, texts in PREPARED.items()
            for text in texts
        }

    def voice(self, file):
        if file not in self.voices:
            self.voices[file] = self.load(file)
        return self.voices[file]

    def transcribe(self, audio, language, call=False):
        with self.listening:
            samples = decode(audio)
            if not len(samples):
                return ""
            # Le filtre de voix évite que Whisper invente du texte sur un silence.
            segments, _ = self.whisper.transcribe(
                samples,
                language=language,
                vad_filter=True,
                hotwords=CALLS[language] if call else None,
            )
            return " ".join(segment.text.strip() for segment in segments).strip()

    def speak(self, text, name):
        ready = self.prepared.get((name, text))
        if ready:
            return ready
        with self.speaking:
            return self.render(text, name, STEPS)

    def render(self, text, name, steps):
        output = io.BytesIO()
        with wave.open(output, "wb") as wav:
            if name in NATURAL:
                self.write_natural(wav, text, name, steps)
            else:
                file, speaker = VOICES[name]
                settings = None if speaker is None else self.settings(speaker_id=speaker)
                self.voice(file).synthesize_wav(text, wav, syn_config=settings)
        return output.getvalue()

    def write_natural(self, wav, text, name, steps):
        style, language = NATURAL[name]
        samples, _ = self.natural.synthesize(
            text, voice_style=self.styles[style], lang=language, total_steps=steps
        )
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(self.natural.sample_rate)
        # Échantillons entre -1 et 1, en entiers de 16 bits.
        wav.writeframes((samples.reshape(-1).clip(-1, 1) * 32767).astype("<i2").tobytes())


class Handler(BaseHTTPRequestHandler):
    # Un client muet ne garde pas un fil d'exécution pour toujours.
    timeout = 60
    engine = None
    places = None

    def do_GET(self):
        if self.path == "/health":
            self.answer({"status": "ok"})
        else:
            self.fail(HTTPStatus.NOT_FOUND, "Adresse inconnue.")

    def do_POST(self):
        address = urlsplit(self.path)
        routes = {
            "/transcribe": (MAX_AUDIO, self.transcribe),
            "/speak": (MAX_TEXT * 8, self.speak),
        }
        if address.path not in routes:
            return self.fail(HTTPStatus.NOT_FOUND, "Adresse inconnue.")
        self.query = dict(parse_qsl(address.query))
        limit, run = routes[address.path]
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.fail(HTTPStatus.LENGTH_REQUIRED, "Taille absente.")
        if length <= 0:
            return self.fail(HTTPStatus.BAD_REQUEST, "Demande vide.")
        if length > limit:
            return self.fail(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "Demande trop longue.")
        body = self.rfile.read(length)
        # Au-delà, refuser : une file sans fin épuiserait les fils d'exécution.
        if not self.places.acquire(blocking=False):
            return self.fail(HTTPStatus.SERVICE_UNAVAILABLE, "La voix est occupée.")
        try:
            run(body)
        except Refused as refusal:
            self.fail(HTTPStatus.BAD_REQUEST, str(refusal))
        except Exception as error:  # le détail reste dans le journal du service
            print(f"Échec de {self.path} : {type(error).__name__}", file=sys.stderr)
            self.fail(HTTPStatus.INTERNAL_SERVER_ERROR, "La voix a échoué.")
        finally:
            self.places.release()

    def transcribe(self, body):
        language = self.query.get("language", "fr")
        if language not in LANGUAGES:
            raise Refused("Langue inconnue.")
        call = self.query.get("call") == "1"
        self.answer({"text": self.engine.transcribe(body, language, call)})

    def speak(self, body):
        try:
            request = json.loads(body)
            text = request["text"].strip()
        except (ValueError, KeyError, TypeError, AttributeError) as error:
            raise Refused("Texte illisible.") from error
        if not text:
            raise Refused("Rien à lire.")
        if len(text) > MAX_TEXT:
            raise Refused("Texte trop long.")
        name = request.get("voice", DEFAULT_VOICE)
        if not isinstance(name, str) or name not in {**NATURAL, **VOICES}:
            raise Refused("Voix inconnue.")
        self.send(HTTPStatus.OK, "audio/wav", self.engine.speak(text, name))

    def answer(self, value, status=HTTPStatus.OK):
        self.send(status, "application/json", json.dumps(value).encode())

    def fail(self, status, message):
        self.answer({"error": message}, status)

    def send(self, status, kind, body):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        """Pas de journal des demandes."""


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    # Cinq par défaut : quelques demandes arrivant ensemble seraient refusées à l'entrée.
    request_queue_size = 64


def server(engine, path):
    # La prise laissée par l'arrêt précédent empêcherait d'écouter.
    if os.path.exists(path):
        os.unlink(path)
    places = threading.BoundedSemaphore(MAX_WAITING)
    handler = type("Bound", (Handler,), {"engine": engine, "places": places})
    bound = Server(path, handler)
    # lucas-core tourne sous un autre compte : il y accède par le groupe partagé.
    os.chmod(path, 0o660)
    return bound


def main():
    engine = Engine(
        os.environ.get("LUCAS_WHISPER_DIR", "/models/whisper"),
        os.environ.get("LUCAS_VOICES_DIR", "/models"),
    )
    path = os.environ.get("LUCAS_VOICE_SOCKET", "/voice/voice.sock")
    listening = server(engine, path)
    print("Voix de LUCAS prête.", flush=True)
    listening.serve_forever()


if __name__ == "__main__":
    main()
