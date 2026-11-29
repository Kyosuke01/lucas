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

# Une dictée de quelques minutes tient largement dedans.
MAX_AUDIO = 10 * 1024 * 1024
MAX_TEXT = 5000
MAX_SECONDS = 5 * 60
SAMPLE_RATE = 16_000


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
        resampler = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)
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
    """Les deux modèles, chargés une fois. Un calcul à la fois par modèle."""

    def __init__(self, whisper_dir, voice_file, language):
        # Importés ici : les tests du serveur n'ont pas besoin des modèles.
        import onnxruntime
        from faster_whisper import WhisperModel
        from piper import PiperVoice

        # Aucun réseau de toute façon ; autant ne rien tenter d'envoyer.
        onnxruntime.disable_telemetry_events()

        self.language = language
        self.whisper = WhisperModel(whisper_dir, device="cpu", compute_type="int8")
        self.voice = PiperVoice.load(voice_file)
        self.listening = threading.Lock()
        self.speaking = threading.Lock()

    def transcribe(self, audio):
        with self.listening:
            samples = decode(audio)
            if not len(samples):
                return ""
            # Le filtre de voix évite que Whisper invente du texte sur un silence.
            segments, _ = self.whisper.transcribe(
                samples, language=self.language, vad_filter=True
            )
            return " ".join(segment.text.strip() for segment in segments).strip()

    def speak(self, text):
        output = io.BytesIO()
        with self.speaking, wave.open(output, "wb") as wav:
            self.voice.synthesize_wav(text, wav)
        return output.getvalue()


class Handler(BaseHTTPRequestHandler):
    # Un client muet ne garde pas un fil d'exécution pour toujours.
    timeout = 60
    engine = None

    def do_GET(self):
        if self.path == "/health":
            self.answer({"status": "ok"})
        else:
            self.fail(HTTPStatus.NOT_FOUND, "Adresse inconnue.")

    def do_POST(self):
        routes = {
            "/transcribe": (MAX_AUDIO, self.transcribe),
            "/speak": (MAX_TEXT * 8, self.speak),
        }
        if self.path not in routes:
            return self.fail(HTTPStatus.NOT_FOUND, "Adresse inconnue.")
        limit, run = routes[self.path]
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.fail(HTTPStatus.LENGTH_REQUIRED, "Taille absente.")
        if length <= 0:
            return self.fail(HTTPStatus.BAD_REQUEST, "Demande vide.")
        if length > limit:
            return self.fail(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "Demande trop longue.")
        try:
            run(self.rfile.read(length))
        except Refused as refusal:
            self.fail(HTTPStatus.BAD_REQUEST, str(refusal))
        except Exception as error:  # le détail reste dans le journal du service
            print(f"Échec de {self.path} : {type(error).__name__}", file=sys.stderr)
            self.fail(HTTPStatus.INTERNAL_SERVER_ERROR, "La voix a échoué.")

    def transcribe(self, body):
        self.answer({"text": self.engine.transcribe(body)})

    def speak(self, body):
        try:
            text = json.loads(body)["text"].strip()
        except (ValueError, KeyError, TypeError, AttributeError) as error:
            raise Refused("Texte illisible.") from error
        if not text:
            raise Refused("Rien à lire.")
        if len(text) > MAX_TEXT:
            raise Refused("Texte trop long.")
        self.send(HTTPStatus.OK, "audio/wav", self.engine.speak(text))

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


def server(engine, path):
    # La prise laissée par l'arrêt précédent empêcherait d'écouter.
    if os.path.exists(path):
        os.unlink(path)
    handler = type("Bound", (Handler,), {"engine": engine})
    bound = Server(path, handler)
    # lucas-core tourne sous un autre compte ; seuls ces deux conteneurs voient le dossier.
    os.chmod(path, 0o666)
    return bound


def main():
    engine = Engine(
        os.environ.get("LUCAS_WHISPER_DIR", "/models/whisper"),
        os.environ.get("LUCAS_PIPER_VOICE", "/models/voice.onnx"),
        os.environ.get("LUCAS_VOICE_LANGUAGE", "fr"),
    )
    path = os.environ.get("LUCAS_VOICE_SOCKET", "/voice/voice.sock")
    listening = server(engine, path)
    print("Voix de LUCAS prête.", flush=True)
    listening.serve_forever()


if __name__ == "__main__":
    main()
