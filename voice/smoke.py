"""Vérifie les vrais modèles, dans l'image : ce que LUCAS dit, il doit le comprendre."""

import server

engine = server.Engine("/models/whisper", "/models")
samples = {
    "claire": ("fr", "Bonjour, quelle est la capitale de la France ?", ["capitale", "france"]),
    "claire-en": ("en", "Hello, what is the capital of France?", ["capital", "france"]),
    "siwis": ("fr", "Bonjour, quelle est la capitale de la France ?", ["capitale", "france"]),
    "pierre": ("fr", "Bonjour, quelle est la capitale de la France ?", ["capitale", "france"]),
    "alba": ("en", "Hello, what is the capital of France?", ["capital", "france"]),
}
assert set(samples) == {*server.NATURAL, *server.VOICES}
assert all(engine.prepared.values())
for name, (language, said, words) in samples.items():
    heard = engine.transcribe(engine.speak(said, name), language)
    print(name, ":", heard)
    assert all(word in heard.lower() for word in words), heard
