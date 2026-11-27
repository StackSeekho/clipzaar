"""Transcript analysis → candidate moments (heuristic part of docs/08 `hybrid-v1`).

Input: committed words on the recording timeline + per-500 ms energy.
Output: sentence-aligned windows within [min, max] duration, scored 0–100 with an
explainable breakdown. Pure functions; no I/O.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from statistics import median

# word = (text, start_ms, end_ms, prob)
WordT = tuple[str, int, int, float]

HOOK_WORDS = {
    "secret", "mistake", "truth", "never", "nobody", "everyone", "biggest", "worst", "best", "why", "how", "what",
    "imagine", "stop", "wrong", "actually", "honestly", "crazy", "insane", "surprising", "lesson", "first", "finally",
    "here's", "listen", "watch", "warning", "changed", "important", "realized", "hack", "trick",
}  # fmt: skip
CONNECTORS = {"and", "but", "so", "because", "which", "also", "then", "or", "like", "um", "uh", "yeah"}
FILLERS = {"um", "uh", "like", "you", "know", "kind", "of", "sort", "basically", "literally", "right", "okay", "so"}
STOP = {"the", "a", "an", "to", "of", "in", "on", "is", "it", "that", "this", "and", "or", "for", "with", "i", "you", "we", "they", "was", "be", "are"}
WEIGHTS = {"hook": 0.24, "energy": 0.14, "pace": 0.10, "completeness": 0.18, "density": 0.10, "durationFit": 0.14, "deadAir": 0.10}


@dataclass
class Sentence:
    words: list[WordT]

    @property
    def start(self) -> int:
        return self.words[0][1]

    @property
    def end(self) -> int:
        return self.words[-1][2]

    @property
    def text(self) -> str:
        return " ".join(w[0] for w in self.words)


@dataclass
class Candidate:
    start_ms: int
    end_ms: int
    words: list[WordT]
    score: float = 0.0
    features: dict[str, float] = field(default_factory=dict)
    title: str = ""
    hook: str = ""
    reason: str = ""

    @property
    def duration_ms(self) -> int:
        return self.end_ms - self.start_ms

    @property
    def text(self) -> str:
        return " ".join(w[0] for w in self.words)


def _clean(w: str) -> str:
    return re.sub(r"[^\w']", "", w.lower())


def sentences(words: list[WordT], gap_ms: int = 900) -> list[Sentence]:
    out: list[Sentence] = []
    cur: list[WordT] = []
    for w in words:
        if cur and (w[1] - cur[-1][2] > gap_ms):
            out.append(Sentence(cur))
            cur = []
        cur.append(w)
        if re.search(r"[.!?]$", w[0]):
            out.append(Sentence(cur))
            cur = []
    if cur:
        out.append(Sentence(cur))
    return out


def generate(sents: list[Sentence], min_ms: int, max_ms: int, *, not_before_ms: int = 0) -> list[Candidate]:
    cands: list[Candidate] = []
    for i, first in enumerate(sents):
        if first.start < not_before_ms:
            continue
        words: list[WordT] = []
        for j in range(i, len(sents)):
            s = sents[j]
            if words and s.start - words[-1][2] > 3000:
                break  # dead air inside a clip
            words = words + s.words
            dur = s.end - first.start
            if dur > max_ms:
                break
            if dur >= min_ms:
                cands.append(Candidate(first.start, s.end, list(words)))
    return cands


def _tri(x: float, lo: float, peak_lo: float, peak_hi: float, hi: float) -> float:
    if x <= lo or x >= hi:
        return 0.0
    if peak_lo <= x <= peak_hi:
        return 1.0
    return (x - lo) / (peak_lo - lo) if x < peak_lo else (hi - x) / (hi - peak_hi)


def score(c: Candidate, *, energy: dict[int, float], target_ms: int) -> Candidate:
    words = c.words
    texts = [_clean(w[0]) for w in words]
    head = texts[:12]
    first_sentence = sentences(words)[0].text if words else ""

    hook = 0.0
    if "?" in first_sentence:
        hook += 0.35
    if any(t in HOOK_WORDS for t in head):
        hook += 0.3
    if any(t in ("you", "your", "you're") for t in head):
        hook += 0.15
    if any(re.match(r"^\d+$", t) or t in ("one", "two", "three", "five", "ten") for t in head):
        hook += 0.15
    if texts and texts[0] in CONNECTORS:
        hook -= 0.25
    hook = max(0.0, min(1.0, hook + 0.2))

    # energy: mean loudness inside vs. the window's median, through a sigmoid
    inside = [v for t, v in energy.items() if c.start_ms <= t < c.end_ms]
    base = median(energy.values()) if energy else -40.0
    e = (sum(inside) / len(inside) - base) if inside else 0.0
    energy_f = 1 / (1 + math.exp(-e / 3))

    secs = max(0.5, c.duration_ms / 1000)
    wps = len(words) / secs
    pace = _tri(wps, 1.0, 2.2, 3.4, 5.0)

    starts_clean = 1.0 if texts and texts[0] not in CONNECTORS else 0.4
    ends_clean = 1.0 if words and re.search(r"[.!?]$", words[-1][0]) else 0.3
    completeness = 0.5 * starts_clean + 0.5 * ends_clean

    content = [t for t in texts if t and t not in STOP and t not in FILLERS]
    density = min(1.0, len(content) / max(1, len(texts)) / 0.55)

    fit = math.exp(-(((c.duration_ms - target_ms) / (0.45 * target_ms)) ** 2))

    gaps = sum(max(0, b[1] - a[2]) for a, b in zip(words, words[1:], strict=False) if b[1] - a[2] > 700)
    dead_air = max(0.0, 1 - gaps / c.duration_ms)

    feats = {"hook": hook, "energy": energy_f, "pace": pace, "completeness": completeness, "density": density, "durationFit": fit, "deadAir": dead_air}
    c.features = {k: round(v, 3) for k, v in feats.items()}
    c.score = round(100 * sum(WEIGHTS[k] * v for k, v in feats.items()), 1)
    c.hook = first_sentence[:300]
    c.title = _title(first_sentence)
    top = sorted(((WEIGHTS[k] * v, k) for k, v in feats.items()), reverse=True)[:2]
    labels = {
        "hook": "strong opening",
        "energy": "energetic delivery",
        "pace": "good pacing",
        "completeness": "complete thought",
        "density": "dense content",
        "durationFit": "good length",
        "deadAir": "no dead air",
    }
    c.reason = f"{labels[top[0][1]].capitalize()} and {labels[top[1][1]]}."
    return c


def _title(sentence: str) -> str:
    t = re.sub(r"^(so|and|but|um|uh|okay|well|like)[, ]+", "", sentence.strip(), flags=re.I)
    t = t.rstrip(".!") if not t.endswith("?") else t
    return (t[:57] + "…") if len(t) > 60 else (t or "Live moment")


def overlap_ratio(a: tuple[int, int], b: tuple[int, int]) -> float:
    """Intersection over the shorter span (stricter than IoU for nested candidates)."""
    inter = max(0, min(a[1], b[1]) - max(a[0], b[0]))
    shorter = max(1, min(a[1] - a[0], b[1] - b[0]))
    return inter / shorter


def _shingles(text: str) -> set[str]:
    toks = [_clean(w) for w in text.split()]
    toks = [t for t in toks if t]
    return {" ".join(toks[i : i + 3]) for i in range(max(1, len(toks) - 2))}


def text_similarity(a: str, b: str) -> float:
    """Word-trigram containment: catches the same lines said again (intros, replays, loops)."""
    sa, sb = _shingles(a), _shingles(b)
    if not sa or not sb:
        return 0.0
    return len(sa & sb) / min(len(sa), len(sb))


def select(
    cands: list[Candidate], existing: list[tuple[int, int]], *, limit: int, min_score: float, max_overlap: float = 0.5, existing_texts: list[str] | None = None, max_similarity: float = 0.6
) -> list[Candidate]:
    """Greedy non-maximum suppression in time and in content, against each other and against
    clips already found."""
    kept: list[Candidate] = []
    taken = list(existing)
    texts = [t for t in (existing_texts or []) if t]
    for c in sorted(cands, key=lambda x: x.score, reverse=True):
        if c.score < min_score:
            break
        if any(overlap_ratio((c.start_ms, c.end_ms), t) > max_overlap for t in taken):
            continue
        if any(text_similarity(c.text, t) > max_similarity for t in texts):
            continue
        kept.append(c)
        taken.append((c.start_ms, c.end_ms))
        texts.append(c.text)
        if len(kept) >= limit:
            break
    return kept
