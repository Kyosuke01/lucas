"""Vérifie les vrais modèles, dans l'image : ce que LUCAS dit, il doit le comprendre."""

import server

engine = server.Engine("/models/whisper", "/models")
FRENCH = "Bonjour, quelle est la capitale de la France ?"
samples = {
    "claire": ("fr", FRENCH, ["capitale", "france"]),
    "claire-en": ("en", "Hello, what is the capital of France?", ["capital", "france"]),
    "siwis": ("fr", FRENCH, ["capitale", "france"]),
    "pierre": ("fr", FRENCH, ["capitale", "france"]),
    "alba": ("en", "Hello, what is the capital of France?", ["capital", "france"]),
}
assert set(samples) == {*server.NATURAL, *server.VOICES}
assert all(engine.prepared.values())
for name, (language, said, words) in samples.items():
    heard = engine.transcribe(engine.speak(said, name), language)
    print(name, ":", heard)
    assert all(word in heard.lower() for word in words), heard
