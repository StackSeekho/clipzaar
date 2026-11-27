"""Live AI clip detection (Phase 4B).

Runs as its own job type (`live_ai`) on its own worker slots, alongside — never inside —
the recorder. Disable globally with CLIPFORGE_LIVE_AI_ENABLED=false or per recording;
recording keeps working either way.

    buffer.py       complete, contiguous segments → what may be transcribed / clipped
    audio.py        rolling audio buffer: PCM chunks + energy from segments
    transcriber.py  faster-whisper model manager (lazy load, idle unload, one at a time)
    scoring.py      transcript analysis → candidate moments (heuristics)
    llm.py          optional local LLM re-ranking via Ollama (skipped when unavailable)
    session.py      the live_ai job: chunked transcription + periodic detection
    render.py       the render_clip job: background rendering of a clip
"""
