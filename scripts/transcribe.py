# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "faster-whisper>=1.1",
#   "av<16",  # faster-whisper passes av.open(metadata_errors=...), which PyAV 19 rejects
# ]
# ///
"""Transcribe voice notes or videos on this machine with faster-whisper.

    uv run scripts/transcribe.py [--language es] FILE...

The first run downloads the model (about 1.6 GB for large-v3-turbo).
"""

import argparse
import os

from faster_whisper import WhisperModel

parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument("files", nargs="+")
parser.add_argument("--language", help="e.g. en or es; detected per file when left out")
parser.add_argument("--model", default=os.environ.get("WHISPER_MODEL", "large-v3-turbo"))
args = parser.parse_args()

# int8 on the CPU needs no GPU libraries and keeps a short voice note to seconds.
model = WhisperModel(args.model, device="cpu", compute_type="int8")
for path in args.files:
    segments, info = model.transcribe(path, language=args.language, vad_filter=True)
    text = " ".join(segment.text.strip() for segment in segments)
    print(f"== {os.path.basename(path)} ({info.language}, {info.duration:.0f}s)\n{text}\n")
