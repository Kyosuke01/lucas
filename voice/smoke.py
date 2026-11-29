"""Vérifie les vrais modèles, dans l'image : ce que LUCAS dit, il doit le comprendre."""

import server

engine = server.Engine("/models/whisper", "/models/voice.onnx", "fr")
heard = engine.transcribe(engine.speak("Bonjour, quelle est la capitale de la France ?"))
print(heard)
assert "capitale" in heard.lower() and "france" in heard.lower(), heard
