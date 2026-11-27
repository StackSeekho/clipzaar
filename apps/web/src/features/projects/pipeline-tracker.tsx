"use client"

import { Brain, Check, Clapperboard, Crop, Download, FileSearch, Film, Images, Loader2, Mic, ScanSearch, X } from "lucide-react"
import { ProgressBar } from "@/components/common/progress-bar"
import { formatDuration } from "@/lib/format"
import type { Stage, StageKey } from "@/lib/types"
import { cn } from "@/lib/utils"
import { useNow } from "@/hooks/use-now"

const ICONS: Record<StageKey, React.ElementType> = {
  ingest: Download,
  probe: FileSearch,
  prepare_media: Film,
  transcribe: Mic,
  analyze: ScanSearch,
  score: Brain,
  reframe: Crop,
  render: Clapperboard,
  thumbnails: Images,
  download: Download,
}

const DESCRIPTIONS: Record<StageKey, string> = {
  ingest: "Fetch or import the source video",
  probe: "Validate streams with ffprobe",
  prepare_media: "16 kHz audio, 480p proxy, waveform",
  transcribe: "faster-whisper with word timestamps",
  analyze: "Scene cuts and audio energy",
  score: "Heuristics + local LLM ranking",
  reframe: "MediaPipe face tracking for 9:16",
  render: "Captions, crop and encode",
  thumbnails: "Poster frame and preview strip",
  download: "yt-dlp download from YouTube",
}

/** Vertical stage list with per-stage status, progress and timings. */
export function PipelineTracker({ stages }: { stages: Stage[] }) {
  const now = useNow()
  return (
    <ol className="relative space-y-1">
      {stages.map((stage, i) => {
        const Icon = ICONS[stage.key]
        const last = i === stages.length - 1
        const elapsed = stage.startedAt ? (stage.finishedAt ?? now) - stage.startedAt : undefined
        return (
          <li key={stage.key} className="relative flex gap-3 pb-3">
            {!last && (
              <span
                aria-hidden
                className={cn("absolute top-9 bottom-0 left-[17px] w-px", stage.state === "done" ? "bg-success/40" : "bg-border")}
              />
            )}
            <span
              className={cn(
                "relative z-10 grid size-9 shrink-0 place-items-center rounded-full border",
                stage.state === "done" && "border-success/40 bg-success/10 text-success",
                stage.state === "running" && "border-primary/50 bg-primary/10 text-primary shadow-[0_0_0_4px] shadow-primary/10",
                stage.state === "failed" && "border-destructive/40 bg-destructive/10 text-destructive",
                (stage.state === "pending" || stage.state === "skipped") && "bg-muted/50 text-muted-foreground",
              )}
            >
              {stage.state === "done" ? <Check className="size-4" /> : stage.state === "failed" ? <X className="size-4" /> : stage.state === "running" ? <Loader2 className="size-4 animate-spin" /> : <Icon className="size-4" />}
            </span>
            <div className="min-w-0 flex-1 pt-1">
              <div className="flex items-baseline justify-between gap-2">
                <span className={cn("text-sm font-medium", stage.state === "pending" && "text-muted-foreground")}>{stage.label}</span>
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                  {stage.state === "running" ? `${Math.round(stage.progress * 100)}%` : elapsed !== undefined ? formatDuration(elapsed) : ""}
                </span>
              </div>
              <p className={cn("truncate text-xs", stage.state === "failed" ? "text-destructive" : "text-muted-foreground")}>
                {stage.message ?? DESCRIPTIONS[stage.key]}
              </p>
              {stage.state === "running" && <ProgressBar value={stage.progress} animated size="xs" className="mt-2" label={`${stage.label} progress`} />}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

/** Compact horizontal dots used in tables and cards. */
export function PipelineDots({ stages }: { stages: Stage[] }) {
  return (
    <div className="flex items-center gap-1" aria-label="Pipeline stages">
      {stages.map((s) => (
        <span
          key={s.key}
          title={`${s.label}: ${s.state}`}
          className={cn(
            "h-1.5 w-4 rounded-full",
            s.state === "done" && "bg-success",
            s.state === "running" && "animate-pulse bg-primary",
            s.state === "failed" && "bg-destructive",
            (s.state === "pending" || s.state === "skipped") && "bg-muted",
          )}
        />
      ))}
    </div>
  )
}
