"""Télécharge les modèles pendant la construction de l'image : à l'usage, aucun réseau."""

import shutil
import sys

from faster_whisper import download_model
from huggingface_hub import hf_hub_download, snapshot_download

# Révisions fixées : un dépôt modifié ne change pas l'image sans qu'on le décide.
WHISPER_REVISIONS = {
    "tiny": "d90ca5fe260221311c53c58e660288d3deb8d356",
    "base": "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66",
    "small": "536b0662742c02347bc0e980a01041f333bce120",
    "medium": "08e178d48790749d25932bbc082711ddcfdfbc4f",
}
VOICES = "rhasspy/piper-voices"
VOICES_REVISION = "7d1912925c997866f80a3948d2122926c87a6058"
SUPERTONIC = "Supertone/supertonic-3"
SUPERTONIC_REVISION = "724fb5abbf5502583fb520898d45929e62f02c0b"
# Le modèle, sa licence et les seules voix proposées.
SUPERTONIC_FILES = ["onnx/*", "config.json", "LICENSE", "voice_styles/F1.json"]

# Fichiers des voix ; leurs noms doivent suivre VOICES dans server.py.
VOICE_FILES = {
    "siwis": "fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx",
    "upmc": "fr/fr_FR/upmc/medium/fr_FR-upmc-medium.onnx",
    "alba": "en/en_GB/alba/medium/en_GB-alba-medium.onnx",
}


def main(size):
    download_model(size, output_dir="/models/whisper", revision=WHISPER_REVISIONS[size])
    snapshot_download(
        SUPERTONIC,
        revision=SUPERTONIC_REVISION,
        local_dir="/models/supertonic",
        allow_patterns=SUPERTONIC_FILES,
    )
    for name, source in VOICE_FILES.items():
        for suffix in ["", ".json"]:
            path = hf_hub_download(VOICES, source + suffix, revision=VOICES_REVISION)
            shutil.copyfile(path, f"/models/{name}.onnx{suffix}")

if __name__ == "__main__":
    main(sys.argv[1])
