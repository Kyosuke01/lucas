"""Le serveur, avec des modèles de remplacement : `python3 -m unittest`."""

import json
import os
import socket
import sys
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import server as voice  # noqa: E402


class FakeEngine:
    def __init__(self):
        self.heard = []
        self.said = []

    def transcribe(self, audio):
        if audio == b"illisible":
            raise voice.Refused("Enregistrement illisible.")
        if audio == b"panne":
            raise RuntimeError("secret interne")
        self.heard.append(audio)
        return "bonjour"

    def speak(self, text):
        self.said.append(text)
        return b"RIFFfaux"


class UnixConnection(HTTPConnection):
    def __init__(self, path):
        super().__init__("voice", timeout=5)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


class BoundedTest(unittest.TestCase):
    def test_stops_decoding_as_soon_as_too_long(self):
        self.assertEqual(voice.bounded([b"ab", b"cd"], limit=4), [b"ab", b"cd"])
        read = []

        def chunks():
            for index in range(100):
                read.append(index)
                yield b"abc"

        endless = chunks()
        with self.assertRaisesRegex(voice.Refused, "trop long"):
            voice.bounded(endless, limit=4)
        self.assertEqual(read, [0, 1])


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.engine = FakeEngine()
        self.folder = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.folder.name, "v.sock")
        # Reste d'un arrêt précédent.
        open(self.path, "w").close()
        self.server = voice.server(self.engine, self.path)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.folder.cleanup()

    def call(self, method, path, body=None, headers=None):
        connection = UnixConnection(self.path)
        try:
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            return response.status, response.getheader("Content-Type"), response.read()
        finally:
            connection.close()

    def error(self, answer):
        return answer[0], json.loads(answer[2])["error"]

    def test_the_core_account_may_connect(self):
        self.assertEqual(os.stat(self.path).st_mode & 0o777, 0o660)

    def test_health(self):
        status, _, body = self.call("GET", "/health")
        self.assertEqual((status, json.loads(body)), (200, {"status": "ok"}))

    def test_transcribes_the_recording(self):
        status, _, body = self.call("POST", "/transcribe", b"audio")
        self.assertEqual((status, json.loads(body)), (200, {"text": "bonjour"}))
        self.assertEqual(self.engine.heard, [b"audio"])

    def test_speaks_the_text(self):
        body = json.dumps({"text": "  Salut  "})
        answer = self.call("POST", "/speak", body)
        self.assertEqual(answer, (200, "audio/wav", b"RIFFfaux"))
        self.assertEqual(self.engine.said, ["Salut"])

    def test_refuses_bad_speech_requests(self):
        for body, message in [
            ("pas du json", "Texte illisible."),
            (json.dumps({}), "Texte illisible."),
            (json.dumps({"text": 3}), "Texte illisible."),
            (json.dumps({"text": "   "}), "Rien à lire."),
            (json.dumps({"text": "a" * (voice.MAX_TEXT + 1)}), "Texte trop long."),
        ]:
            with self.subTest(message=message, body=body[:20]):
                self.assertEqual(self.error(self.call("POST", "/speak", body)), (400, message))
        self.assertEqual(self.engine.said, [])

    def test_bounds_what_it_reads(self):
        # Refusé d'après la taille annoncée, sans attendre le corps.
        headers = {"Content-Length": str(voice.MAX_AUDIO + 1)}
        self.assertEqual(self.call("POST", "/transcribe", headers=headers)[0], 413)
        self.assertEqual(self.call("POST", "/transcribe", b"")[0], 400)
        headers = {"Content-Length": "beaucoup"}
        self.assertEqual(self.call("POST", "/transcribe", headers=headers)[0], 411)
        self.assertEqual(self.engine.heard, [])

    def test_hides_internal_failures(self):
        self.assertEqual(
            self.error(self.call("POST", "/transcribe", b"illisible")),
            (400, "Enregistrement illisible."),
        )
        self.assertEqual(
            self.error(self.call("POST", "/transcribe", b"panne")),
            (500, "La voix a échoué."),
        )

    def test_unknown_addresses(self):
        self.assertEqual(self.call("GET", "/")[0], 404)
        self.assertEqual(self.call("POST", "/autre", b"x")[0], 404)


if __name__ == "__main__":
    unittest.main()
