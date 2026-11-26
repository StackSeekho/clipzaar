"use client"

import { useCallback, useMemo, useState } from "react"
import { rngFor } from "@/lib/mock/random"
import type { AspectPreset, CaptionStyleId, Clip, Word } from "@/lib/types"

export const WINDOW_PAD_MS = 10_000
export const MIN_CLIP_MS = 5_000

export type ReframeMode = "auto" | "center" | "manual"
export type CaptionPosition = "top" | "middle" | "bottom"

export interface EditorState {
  title: string
  startMs: number // absolute in source timeline
  endMs: number
  captionStyle: CaptionStyleId
  captionSize: number // px at preview scale
  captionPosition: CaptionPosition
  highlight: string
  uppercase: boolean
  captionsEnabled: boolean
  aspect: AspectPreset
  reframeMode: ReframeMode
  manualOffset: number // 0..100
  words: Word[] // ms relative to the clip's original start
  snap: boolean
}

export const HIGHLIGHTS = ["#facc15", "#a78bfa", "#34d399", "#f472b6", "#38bdf8", "#ffffff"]

function initial(clip: Clip): EditorState {
  return {
    title: clip.title,
    startMs: clip.startMs,
    endMs: clip.endMs,
    captionStyle: clip.captionStyle,
    captionSize: 22,
    captionPosition: "bottom",
    highlight: HIGHLIGHTS[0],
    uppercase: clip.captionStyle === "bold-pop",
    captionsEnabled: true,
    aspect: clip.aspect,
    reframeMode: "auto",
    manualOffset: 50,
    words: clip.words,
    snap: true,
  }
}

/** Editor state for one clip: trim window, caption and reframe settings, dirty tracking. */
export function useEditor(clip: Clip) {
  const [base, setBase] = useState(() => initial(clip))
  const [state, setState] = useState(base)
  const set = useCallback(<K extends keyof EditorState>(key: K, value: EditorState[K]) => setState((s) => ({ ...s, [key]: value })), [])

  // Fixed timeline window around the AI-proposed bounds.
  const window = useMemo(() => {
    const start = Math.max(0, clip.startMs - WINDOW_PAD_MS)
    const end = clip.endMs + WINDOW_PAD_MS
    return { start, end, length: end - start }
  }, [clip.startMs, clip.endMs])

  /** Words in absolute source time, for timeline and captions. */
  const absWords = useMemo(() => state.words.map((w) => ({ ...w, s: w.s + clip.startMs, e: w.e + clip.startMs })), [state.words, clip.startMs])

  const snapStart = useCallback(
    (ms: number) => {
      if (!state.snap || absWords.length === 0) return ms
      let best = ms
      let bestDist = 400
      for (const w of absWords) {
        const d = Math.abs(w.s - 120 - ms)
        if (d < bestDist) {
          bestDist = d
          best = w.s - 120
        }
      }
      return best
    },
    [absWords, state.snap],
  )
  const snapEnd = useCallback(
    (ms: number) => {
      if (!state.snap || absWords.length === 0) return ms
      let best = ms
      let bestDist = 400
      for (const w of absWords) {
        const d = Math.abs(w.e + 250 - ms)
        if (d < bestDist) {
          bestDist = d
          best = w.e + 250
        }
      }
      return best
    },
    [absWords, state.snap],
  )

  const setBounds = useCallback(
    (start: number, end: number) =>
      setState((s) => ({
        ...s,
        startMs: Math.round(Math.max(window.start, Math.min(start, end - MIN_CLIP_MS))),
        endMs: Math.round(Math.min(window.end, Math.max(end, start + MIN_CLIP_MS))),
      })),
    [window],
  )

  const dirty = JSON.stringify(state) !== JSON.stringify(base)
  const reset = () => setState(base)
  const markSaved = () => setBase(state)
  const resetBounds = () => setBounds(clip.startMs, clip.endMs)

  return { state, set, setBounds, window, absWords, snapStart, snapEnd, dirty, reset, markSaved, resetBounds }
}

export type Editor = ReturnType<typeof useEditor>

/** Deterministic pseudo-waveform (peaks 0..1) at 10 samples per second. */
export function useWaveform(clipId: string, lengthMs: number) {
  return useMemo(() => {
    const rng = rngFor(`${clipId}:wave`)
    const n = Math.max(1, Math.round(lengthMs / 100))
    const out: number[] = []
    let env = 0.5
    for (let i = 0; i < n; i++) {
      env += (rng() - 0.5) * 0.18
      env = Math.min(0.95, Math.max(0.15, env))
      const silence = Math.sin(i / 23) > 0.93
      out.push(silence ? 0.04 + rng() * 0.05 : env * (0.45 + rng() * 0.55))
    }
    return out
  }, [clipId, lengthMs])
}

export function useSceneCuts(clipId: string, windowStart: number, lengthMs: number) {
  return useMemo(() => {
    const rng = rngFor(`${clipId}:scenes`)
    const cuts: number[] = []
    let t = windowStart + 3000 + rng() * 6000
    while (t < windowStart + lengthMs) {
      cuts.push(Math.round(t))
      t += 4000 + rng() * 9000
    }
    return cuts
  }, [clipId, windowStart, lengthMs])
}
