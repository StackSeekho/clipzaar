"use client"

import { useCallback, useRef } from "react"
import { Magnet, Undo2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { formatDuration, formatTimecode } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useSceneCuts, useWaveform, type Editor } from "./use-editor"

interface TimelineProps {
  editor: Editor
  clipId: string
  playheadMs: number
  onSeek: (absMs: number) => void
}

type DragKind = "start" | "end" | "playhead" | "region"

/** Trim timeline: waveform, word and scene markers, draggable in/out handles and playhead. */
export function Timeline({ editor, clipId, playheadMs, onSeek }: TimelineProps) {
  const { state, window, absWords, setBounds, snapStart, snapEnd, set, resetBounds } = editor
  const trackRef = useRef<HTMLDivElement>(null)
  const peaks = useWaveform(clipId, window.length)
  const cuts = useSceneCuts(clipId, window.start, window.length)
  const dragRef = useRef<{ kind: DragKind; originX: number; start: number; end: number } | null>(null)

  const pct = (abs: number) => ((abs - window.start) / window.length) * 100
  const msFromClientX = useCallback(
    (clientX: number) => {
      const el = trackRef.current
      if (!el) return window.start
      const r = el.getBoundingClientRect()
      const x = Math.min(r.width, Math.max(0, clientX - r.left))
      return window.start + (x / r.width) * window.length
    },
    [window],
  )

  const startDrag = (kind: DragKind, e: React.PointerEvent) => {
    e.stopPropagation()
    ;(e.target as Element).setPointerCapture(e.pointerId)
    dragRef.current = { kind, originX: e.clientX, start: state.startMs, end: state.endMs }
    if (kind === "playhead") onSeek(msFromClientX(e.clientX))
  }
  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current
    if (!d) return
    const ms = msFromClientX(e.clientX)
    if (d.kind === "start") setBounds(snapStart(ms), d.end)
    else if (d.kind === "end") setBounds(d.start, snapEnd(ms))
    else if (d.kind === "playhead") onSeek(ms)
    else if (d.kind === "region") {
      const delta = ms - msFromClientX(d.originX)
      const len = d.end - d.start
      const s = Math.max(window.start, Math.min(window.end - len, d.start + delta))
      setBounds(s, s + len)
    }
  }
  const onPointerUp = () => {
    dragRef.current = null
  }

  const onKey = (kind: "start" | "end") => (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 1000 : 100
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
    e.preventDefault()
    const dir = e.key === "ArrowLeft" ? -step : step
    if (kind === "start") setBounds(state.startMs + dir, state.endMs)
    else setBounds(state.startMs, state.endMs + dir)
  }

  const ticks: number[] = []
  const first = Math.ceil(window.start / 5000) * 5000
  for (let t = first; t <= window.end; t += 5000) ticks.push(t)

  const duration = state.endMs - state.startMs

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-4 text-sm">
          <span>
            <span className="text-muted-foreground">In </span>
            <span className="font-mono tabular-nums">{formatTimecode(state.startMs)}</span>
          </span>
          <span>
            <span className="text-muted-foreground">Out </span>
            <span className="font-mono tabular-nums">{formatTimecode(state.endMs)}</span>
          </span>
          <span className="rounded-md bg-primary/12 px-2 py-0.5 font-mono text-xs font-medium text-primary tabular-nums">{formatDuration(duration)}</span>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <Magnet className="size-3.5" /> Snap to words
            <Switch checked={state.snap} onCheckedChange={(v) => set("snap", v)} size="sm" />
          </label>
          <Button variant="ghost" size="xs" onClick={resetBounds}>
            <Undo2 /> AI bounds
          </Button>
        </div>
      </div>

      <div className="relative touch-none select-none" onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
        {/* ruler */}
        <div className="relative h-5 text-[10px] text-muted-foreground">
          {ticks.map((t) => (
            <span key={t} className="absolute -translate-x-1/2 font-mono tabular-nums" style={{ left: `${pct(t)}%` }}>
              {formatDuration(t)}
            </span>
          ))}
        </div>

        <div ref={trackRef} className="relative h-28 cursor-text overflow-hidden rounded-lg border bg-muted/30" onPointerDown={(e) => startDrag("playhead", e)}>
          {/* waveform */}
          <div className="absolute inset-x-0 top-2 bottom-9 flex items-center gap-px px-px">
            {peaks.map((p, i) => {
              const abs = window.start + i * 100
              const inside = abs >= state.startMs && abs <= state.endMs
              return <span key={i} className={cn("flex-1 rounded-full", inside ? "bg-primary/70" : "bg-muted-foreground/25")} style={{ height: `${Math.max(4, p * 100)}%` }} />
            })}
          </div>

          {/* scene cuts */}
          {cuts.map((c) => (
            <span key={c} className="absolute top-0 bottom-0 w-px bg-chart-4/60" style={{ left: `${pct(c)}%` }} title="Scene cut">
              <span className="absolute top-0 -left-1 size-2 rotate-45 bg-chart-4" />
            </span>
          ))}

          {/* word track */}
          <div className="absolute inset-x-0 bottom-1 h-6">
            {absWords.map((w, i) => (
              <span
                key={i}
                className={cn("absolute top-0 h-full truncate rounded-sm px-0.5 text-[9px] leading-6", w.s >= state.startMs && w.e <= state.endMs ? "bg-primary/20 text-foreground/80" : "bg-muted text-muted-foreground/60")}
                style={{ left: `${pct(w.s)}%`, width: `${Math.max(0.2, pct(w.e) - pct(w.s))}%` }}
                title={w.w}
              >
                {w.w}
              </span>
            ))}
          </div>

          {/* dimmed outside regions */}
          <div className="pointer-events-none absolute inset-y-0 left-0 bg-background/55" style={{ width: `${pct(state.startMs)}%` }} />
          <div className="pointer-events-none absolute inset-y-0 right-0 bg-background/55" style={{ width: `${100 - pct(state.endMs)}%` }} />

          {/* selection region */}
          <div
            className="absolute inset-y-0 cursor-grab border-y-2 border-primary active:cursor-grabbing"
            style={{ left: `${pct(state.startMs)}%`, width: `${pct(state.endMs) - pct(state.startMs)}%` }}
            onPointerDown={(e) => startDrag("region", e)}
          />

          {/* handles */}
          {(["start", "end"] as const).map((kind) => (
            <div
              key={kind}
              role="slider"
              tabIndex={0}
              aria-label={kind === "start" ? "Clip in point" : "Clip out point"}
              aria-valuemin={window.start}
              aria-valuemax={window.end}
              aria-valuenow={kind === "start" ? state.startMs : state.endMs}
              aria-valuetext={formatTimecode(kind === "start" ? state.startMs : state.endMs)}
              onKeyDown={onKey(kind)}
              onPointerDown={(e) => startDrag(kind, e)}
              className={cn(
                "absolute inset-y-0 z-10 grid w-3 cursor-ew-resize place-items-center bg-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                kind === "start" ? "-translate-x-full rounded-l-md" : "rounded-r-md",
              )}
              style={{ left: `${pct(kind === "start" ? state.startMs : state.endMs)}%` }}
            >
              <span className="h-6 w-0.5 rounded-full bg-primary-foreground/80" />
            </div>
          ))}

          {/* playhead */}
          <div className="pointer-events-none absolute inset-y-0 z-20 w-0.5 bg-white shadow-[0_0_6px_rgb(255_255_255/60%)]" style={{ left: `${pct(playheadMs)}%` }}>
            <span className="absolute -top-0.5 -left-[5px] size-3 rounded-full bg-white" />
          </div>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        Drag the handles to trim, drag the highlighted region to move, click to seek. Focus a handle and use ←/→ (Shift for 1s steps).
      </p>
    </div>
  )
}
