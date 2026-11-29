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
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import server as voice  # noqa: E402


class FakeEngine:
    def __init__(self):
        self.heard = []
        self.said = []
        self.languages = []
        self.voices = []
        self.calls = []

    def transcribe(self, audio, language, call=False):
        if audio == b"illisible":
            raise voice.Refused("Enregistrement illisible.")
        if audio == b"panne":
            raise RuntimeError("secret interne")
        self.heard.append(audio)
        self.languages.append(language)
        self.calls.append(call)
        return "bonjour"

    def speak(self, text, voice):
        self.said.append(text)
        self.voices.append(voice)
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


class EngineTest(unittest.TestCase):
    """Le vrai moteur, avec de faux modules à la place des modèles."""

    def setUp(self):
        self.loaded, self.calls = [], []
        test = self

        class Model:
            def __init__(self, directory, **options):
                pass

            def transcribe(self, samples, **options):
                test.calls.append(("transcribe", samples, options))
                return [SimpleNamespace(text=" Bonjour "), SimpleNamespace(text="toi ")], None

        class Voice:
            @staticmethod
            def load(path):
                test.loaded.append(os.path.basename(path))
                return Voice()

            def synthesize_wav(self, text, wav, syn_config=None):
                test.calls.append(("speak", text, syn_config))
                wav.setnchannels(1)
                wav.setsampwidth(2)
                wav.setframerate(22050)
                wav.writeframes(b"ab")

        class Samples(list):
            def reshape(self, *_):
                return self

            def clip(self, *_):
                return self

            def __mul__(self, _):
                return self

            def astype(self, _):
                return SimpleNamespace(tobytes=lambda: b"cd")

        class Natural:
            sample_rate = 44100

            def __init__(self, **options):
                test.natural_options = options

            def get_voice_style(self, voice_name):
                return f"style-{voice_name}"

            def synthesize(self, text, **options):
                test.natural.append((text, options))
                return Samples(), None

        self.natural = []
        modules = {
            "supertonic": SimpleNamespace(TTS=Natural),
            "onnxruntime": SimpleNamespace(disable_telemetry_events=lambda: None),
            "faster_whisper": SimpleNamespace(WhisperModel=Model),
            "piper": SimpleNamespace(PiperVoice=Voice, SynthesisConfig=lambda **kw: kw),
        }
        patch = mock.patch.dict(sys.modules, modules)
        patch.start()
        self.addCleanup(patch.stop)
        self.engine = voice.Engine("w", "v")

    def test_the_natural_voice_works_offline_in_both_languages(self):
        self.assertFalse(self.natural_options["auto_download"])
        self.natural.clear()
        self.assertTrue(self.engine.speak("a", "claire").startswith(b"RIFF"))
        self.engine.speak("b", "claire-en")
        self.assertEqual(
            [(text, o["lang"], o["voice_style"], o["total_steps"]) for text, o in self.natural],
            [("a", "fr", "style-F1", 5), ("b", "en", "style-F1", 5)],
        )

    def test_hesitations_are_prepared_once_in_better_quality(self):
        # Écrites en dur : comparer la liste à elle-même ne prouverait rien.
        phrases = [
            "Hmm, alors…", "Euh… voyons…", "Alors, attends…",
            "Laisse-moi réfléchir…", "Je réfléchis à la question…", "Oui ?",
        ]
        self.assertEqual([text for text, _ in self.natural], phrases)
        self.assertEqual({o["total_steps"] for _, o in self.natural}, {16})
        self.natural.clear()
        self.assertTrue(self.engine.speak(phrases[0], "claire").startswith(b"RIFF"))
        self.assertEqual(self.natural, [])
        # Une autre voix ne reprend pas l'enregistrement de celle-ci.
        self.engine.speak(phrases[0], "siwis")
        self.assertEqual(self.calls[-1][0], "speak")

    def test_each_voice_uses_its_file_and_speaker_once_loaded(self):
        for name in ["siwis", "pierre", "alba", "pierre"]:
            self.assertTrue(self.engine.speak("a", name).startswith(b"RIFF"))
        self.assertEqual(self.loaded, ["siwis.onnx", "upmc.onnx", "alba.onnx"])
        speakers = [call[2] for call in self.calls]
        self.assertEqual(speakers, [None, {"speaker_id": 1}, None, {"speaker_id": 1}])

    def test_transcribes_in_the_asked_language(self):
        with mock.patch.object(voice, "decode", return_value=[0.0]):
            self.assertEqual(self.engine.transcribe(b"a", "en"), "Bonjour toi")
        heard = {"language": "en", "vad_filter": True, "hotwords": None}
        self.assertEqual(self.calls[0][2], heard)
        with mock.patch.object(voice, "decode", return_value=[0.0]):
            self.engine.transcribe(b"a", "fr", call=True)
        self.assertEqual(self.calls.pop()[2]["hotwords"], "Dis Lucas")
        with mock.patch.object(voice, "decode", return_value=[]):
            self.assertEqual(self.engine.transcribe(b"a", "en"), "")
        self.assertEqual(len(self.calls), 1)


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

    def test_uses_the_chosen_language_and_voice(self):
        self.call("POST", "/transcribe", b"audio")
        self.call("POST", "/transcribe?language=en", b"audio")
        self.assertEqual(self.engine.languages, ["fr", "en"])
        self.call("POST", "/transcribe?language=fr&call=1", b"audio")
        self.assertEqual(self.engine.calls, [False, False, True])
        self.call("POST", "/speak", json.dumps({"text": "a"}))
        self.call("POST", "/speak", json.dumps({"text": "a", "voice": "alba"}))
        self.assertEqual(self.engine.voices, ["claire", "alba"])

    def test_refuses_unknown_language_and_voice(self):
        answer = self.call("POST", "/transcribe?language=de", b"audio")
        self.assertEqual(self.error(answer), (400, "Langue inconnue."))
        for name in ["../siwis", 3, ["alba"]]:
            answer = self.call("POST", "/speak", json.dumps({"text": "a", "voice": name}))
            self.assertEqual(self.error(answer), (400, "Voix inconnue."))
        self.assertEqual((self.engine.heard, self.engine.said), ([], []))

    def test_downloads_every_offered_voice(self):
        source = (Path(__file__).resolve().parent.parent / "download.py").read_text()
        for file, _ in voice.VOICES.values():
            self.assertIn(f'"{file}": "', source)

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

    def test_refuses_to_queue_without_end(self):
        release, entered = threading.Event(), threading.Semaphore(0)

        def slow(audio, language, call):
            entered.release()
            release.wait(5)
            return "ok"

        self.engine.transcribe = slow
        answers = []
        send = lambda: answers.append(self.call("POST", "/transcribe", b"a")[0])
        waiting = [threading.Thread(target=send) for _ in range(8)]
        for thread in waiting:
            thread.start()
        for _ in waiting:
            self.assertTrue(entered.acquire(timeout=5))
        self.assertEqual(
            self.error(self.call("POST", "/transcribe", b"a")),
            (503, "La voix est occupée."),
        )
        # La santé du service reste lisible.
        self.assertEqual(self.call("GET", "/health")[0], 200)
        release.set()
        for thread in waiting:
            thread.join(5)
        self.assertEqual(answers, [200] * 8)
        # Les places sont rendues.
        self.assertEqual(self.call("POST", "/transcribe", b"a")[0], 200)

    def test_unknown_addresses(self):
        self.assertEqual(self.call("GET", "/")[0], 404)
        # Sans corps : refusé avant lecture, son envoi pouvait couper la liaison.
        self.assertEqual(self.call("POST", "/autre")[0], 404)


if __name__ == "__main__":
    unittest.main()
