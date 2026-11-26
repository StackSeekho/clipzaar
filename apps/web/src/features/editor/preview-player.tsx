"use client"

import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react"
import { Pause, Play, Repeat, SkipBack, SkipForward, Volume2, VolumeX } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { SAMPLE_VIDEO } from "@/components/common/video-thumbnail"
import { CAPTION_STYLES } from "@/features/ingest/clip-settings-panel"
import { formatTimecode } from "@/lib/format"
import type { Word } from "@/lib/types"
import { cn } from "@/lib/utils"
import type { Editor } from "./use-editor"

export interface PlayerHandle {
  seek: (absMs: number) => void
  toggle: () => void
}

interface PreviewPlayerProps {
  editor: Editor
  playheadMs: number
  onTime: (absMs: number) => void
  hue: number
}

const aspectBox = { "9:16": "aspect-[9/16] w-full max-w-[300px]", "1:1": "aspect-square w-full max-w-[360px]", "16:9": "aspect-video w-full max-w-[520px]" }

/**
 * Plays the sample video mapped onto the clip's timeline window and overlays
 * live word-by-word captions, emulating the final render.
 */
export const PreviewPlayer = forwardRef<PlayerHandle, PreviewPlayerProps>(function PreviewPlayer({ editor, playheadMs, onTime, hue }, ref) {
  const { state, window, absWords } = editor
  const videoRef = useRef<HTMLVideoElement>(null)
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(true)
  const [loop, setLoop] = useState(true)
  const boundsRef = useRef({ start: state.startMs, end: state.endMs, loop })
  useEffect(() => {
    boundsRef.current = { start: state.startMs, end: state.endMs, loop }
  }, [state.startMs, state.endMs, loop])

  const toVideo = (abs: number) => (abs - window.start) / 1000
  const seek = (abs: number) => {
    const v = videoRef.current
    if (v) v.currentTime = Math.max(0, toVideo(abs))
    onTime(abs)
  }
  const toggle = () => {
    const v = videoRef.current
    if (!v) return
    if (v.paused) {
      const now = window.start + v.currentTime * 1000
      if (now < state.startMs || now >= state.endMs - 100) v.currentTime = toVideo(state.startMs)
      void v.play()
    } else v.pause()
  }
  useImperativeHandle(ref, () => ({ seek, toggle }))

  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    let raf = 0
    const tick = () => {
      const abs = window.start + v.currentTime * 1000
      const b = boundsRef.current
      if (!v.paused && abs >= b.end) {
        if (b.loop) v.currentTime = (b.start - window.start) / 1000
        else v.pause()
      }
      onTime(window.start + v.currentTime * 1000)
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [window.start, onTime])

  // Initial position at the clip start.
  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    const onLoaded = () => {
      v.currentTime = toVideo(state.startMs)
    }
    v.addEventListener("loadedmetadata", onLoaded)
    return () => v.removeEventListener("loadedmetadata", onLoaded)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const focusX = useMemo(() => {
    if (state.reframeMode === "center") return 50
    if (state.reframeMode === "manual") return state.manualOffset
    // "auto": a slow, smoothed drift that mimics face tracking between cuts.
    return 50 + Math.sin(playheadMs / 4200) * 14 + Math.sin(playheadMs / 1700) * 3
  }, [state.reframeMode, state.manualOffset, playheadMs])

  const captionChunk = useCaptionChunk(absWords, playheadMs)
  const style = CAPTION_STYLES.find((s) => s.id === state.captionStyle) ?? CAPTION_STYLES[0]
  const clipLen = state.endMs - state.startMs
  const rel = Math.max(0, Math.min(clipLen, playheadMs - state.startMs))

  return (
    <div className="flex flex-col items-center gap-3">
      <div
        className={cn("relative overflow-hidden rounded-2xl bg-black shadow-2xl shadow-primary/10 ring-1 ring-white/10", aspectBox[state.aspect])}
        style={{ backgroundImage: `linear-gradient(160deg, oklch(0.32 0.1 ${hue}), oklch(0.15 0.04 ${hue}))` }}
      >
        <video
          ref={videoRef}
          src={SAMPLE_VIDEO}
          muted={muted}
          playsInline
          preload="auto"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onClick={toggle}
          className="absolute inset-0 size-full cursor-pointer object-cover transition-[object-position] duration-500 ease-out"
          style={{ objectPosition: `${focusX}% 50%` }}
          aria-label="Clip preview"
        />
        {state.captionsEnabled && captionChunk && (
          <div
            className={cn(
              "pointer-events-none absolute inset-x-4 text-center leading-tight",
              state.captionPosition === "top" && "top-[14%]",
              state.captionPosition === "middle" && "top-1/2 -translate-y-1/2",
              state.captionPosition === "bottom" && "bottom-[18%]",
            )}
            style={{ fontSize: `${state.captionSize}px` }}
          >
            <span className={cn(style.className, state.uppercase && "uppercase")}>
              {captionChunk.words.map((w, i) => (
                <span key={`${w.s}-${i}`}>
                  {i > 0 && " "}
                  <span
                    className={cn(i === captionChunk.active && style.id === "karaoke" && "rounded bg-primary px-1")}
                    style={i === captionChunk.active && style.id !== "karaoke" ? { color: state.highlight } : undefined}
                  >
                    {w.w}
                  </span>
                </span>
              ))}
            </span>
          </div>
        )}
        {!playing && (
          <button type="button" onClick={toggle} className="absolute inset-0 grid place-items-center bg-black/10" aria-label="Play preview">
            <span className="grid size-14 place-items-center rounded-full bg-black/50 text-white backdrop-blur transition-transform hover:scale-105">
              <Play className="size-6 translate-x-0.5 fill-current" />
            </span>
          </button>
        )}
        <div className="absolute inset-x-0 bottom-0 h-1 bg-white/15">
          <div className="h-full bg-primary" style={{ width: `${(rel / clipLen) * 100}%` }} />
        </div>
      </div>

      <div className="flex w-full max-w-[360px] items-center justify-between gap-2">
        <span className="w-20 font-mono text-xs text-muted-foreground tabular-nums">
          {formatTimecode(rel)} / {formatTimecode(clipLen)}
        </span>
        <div className="flex items-center gap-1">
          <IconBtn label="Back 5s (J)" onClick={() => seek(Math.max(state.startMs, playheadMs - 5000))}>
            <SkipBack />
          </IconBtn>
          <Button size="icon" className="rounded-full" onClick={toggle} aria-label={playing ? "Pause (K)" : "Play (K)"}>
            {playing ? <Pause className="fill-current" /> : <Play className="translate-x-px fill-current" />}
          </Button>
          <IconBtn label="Forward 5s (L)" onClick={() => seek(Math.min(state.endMs - 200, playheadMs + 5000))}>
            <SkipForward />
          </IconBtn>
        </div>
        <div className="flex w-20 justify-end gap-1">
          <IconBtn label={loop ? "Loop on" : "Loop off"} onClick={() => setLoop((l) => !l)} active={loop}>
            <Repeat />
          </IconBtn>
          <IconBtn label={muted ? "Unmute" : "Mute"} onClick={() => setMuted((m) => !m)}>
            {muted ? <VolumeX /> : <Volume2 />}
          </IconBtn>
        </div>
      </div>
    </div>
  )
})

function IconBtn({ label, onClick, children, active }: { label: string; onClick: () => void; children: React.ReactNode; active?: boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-sm" onClick={onClick} aria-label={label} aria-pressed={active} className={cn(active && "text-primary")}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/** Groups words into 1–3 word chunks (breaking on pauses) and finds the active one. */
function useCaptionChunk(words: Word[], atMs: number) {
  const chunks = useMemo(() => {
    const out: Word[][] = []
    let cur: Word[] = []
    for (const w of words) {
      const prev = cur.at(-1)
      const chars = cur.reduce((a, x) => a + x.w.length + 1, 0)
      if (cur.length && (cur.length >= 3 || chars + w.w.length > 18 || (prev && w.s - prev.e > 300))) {
        out.push(cur)
        cur = []
      }
      cur.push(w)
    }
    if (cur.length) out.push(cur)
    return out
  }, [words])
  for (const c of chunks) {
    if (atMs >= c[0].s - 50 && atMs <= c[c.length - 1].e + 150) {
      const active = c.findIndex((w) => atMs >= w.s && atMs <= w.e + 60)
      return { words: c, active: active < 0 ? 0 : active }
    }
  }
  return null
}
