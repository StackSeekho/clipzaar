"""faster-whisper model manager.

* lazy: the model loads on first use (and downloads once into <library>/models/whisper)
* shared: one model per (name, device, compute type) per process
* serialized: one transcription at a time (CPU/RAM bound; protects an 8 GB laptop)
* frees memory: unloaded after `whisper_unload_idle_s` without use (called from maintenance)
"""

from __future__ import annotations

import gc
import logging
import threading
import time
from dataclasses import dataclass
from typing import Any

import numpy as np

from clipforge.config import Settings
from clipforge.core.errors import ClipForgeError

log = logging.getLogger(__name__)

_lock = threading.Lock()  # guards model load/unload and inference
_model: Any = None
_key: tuple[str, str, str] | None = None
_last_used = 0.0


@dataclass
class Word:
    w: str
    s: int  # ms relative to the audio buffer start
    e: int
    p: float


@dataclass
class Result:
    words: list[Word]
    language: str | None
    seconds: float  # wall time spent transcribing


def _load(settings: Settings) -> Any:
    global _model, _key
    key = (settings.whisper_model, settings.whisper_device, settings.whisper_compute_type)
    if _model is not None and _key == key:
        return _model
    try:
        from faster_whisper import WhisperModel
    except ImportError as e:  # pragma: no cover - dependency is pinned
        raise ClipForgeError("faster-whisper isn't installed.", code="TOOL_MISSING") from e
    device = settings.whisper_device
    compute = settings.whisper_compute_type if device == "cpu" else "float16"
    log.info("loading whisper model %s on %s (%s)", settings.whisper_model, device, compute)
    root = settings.models_dir / "whisper"
    root.mkdir(parents=True, exist_ok=True)
    # Once downloaded, never touch the network again (no update checks).
    try:
        _model = WhisperModel(
            settings.whisper_model,
            device="auto" if device == "auto" else device,
            compute_type=compute,
            cpu_threads=settings.whisper_threads,
            download_root=str(root),
            local_files_only=model_cached(settings),
        )
    except Exception as e:  # noqa: BLE001 - network (first download) or bad model name
        raise ClipForgeError(f"Couldn't load the speech model “{settings.whisper_model}”: {e}", code="MODEL_UNAVAILABLE", retryable=True) from e
    _key = key
    return _model


def transcribe(settings: Settings, audio: np.ndarray, *, language: str | None = None, prompt: str | None = None) -> Result:
    """Transcribe 16 kHz mono float32 audio. Thread-safe; callers queue on the lock."""
    global _last_used
    with _lock:
        model = _load(settings)
        t0 = time.monotonic()
        segments, info = model.transcribe(
            audio,
            language=language,
            word_timestamps=True,
            vad_filter=True,
            beam_size=1,
            condition_on_previous_text=False,
            initial_prompt=prompt,
        )
        words: list[Word] = []
        for seg in segments:
            if seg.no_speech_prob > 0.6 and seg.avg_logprob < -1.0:
                continue  # likely hallucination on silence/music
            for w in seg.words or []:
                text = w.word.strip()
                if text:
                    words.append(Word(text, int(w.start * 1000), int(w.end * 1000), round(float(w.probability), 3)))
        _last_used = time.monotonic()
        return Result(words=_drop_repeats(words), language=getattr(info, "language", None), seconds=time.monotonic() - t0)


def _drop_repeats(words: list[Word], max_run: int = 3) -> list[Word]:
    """Whisper sometimes loops on silence ('thank you thank you thank you…'): cap n-gram runs."""
    out: list[Word] = []
    for w in words:
        if len(out) >= max_run and all(o.w.lower() == w.w.lower() for o in out[-max_run:]):
            continue
        out.append(w)
    return out


def loaded_model() -> str | None:
    return _key[0] if _key else None


def maybe_unload(idle_s: int) -> bool:
    global _model, _key
    if not _lock.acquire(blocking=False):
        return False  # transcribing right now: not idle (and never block the supervisor)
    try:
        if _model is not None and time.monotonic() - _last_used > idle_s:
            log.info("unloading idle whisper model %s", _key)
            _model, _key = None, None
            gc.collect()
            return True
        return False
    finally:
        _lock.release()


def model_cached(settings: Settings) -> bool:
    root = settings.models_dir / "whisper"
    return any(root.glob(f"models--*faster-whisper-{settings.whisper_model}*")) if root.exists() else False
