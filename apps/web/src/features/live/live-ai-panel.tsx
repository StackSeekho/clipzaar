"use client"

import { useEffect, useRef, useState } from "react"
import { AlertTriangle, Bookmark, Brain, Clock, Download, Film, HardDrive, Loader2, Play, RotateCcw, Sparkles, Trash2, X } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { ProgressBar } from "@/components/common/progress-bar"
import { ScoreBadge } from "@/components/common/score-badge"
import { isAiRunning, isRecordingActive, useLiveAi, useLiveAiActions, useLiveClipActions, useLiveTranscript, useRecordingClips } from "@/lib/api/queries"
import { formatBytes, formatDuration, formatRelative, formatTimecode } from "@/lib/format"
import type { LiveAIState, LiveAIStatus, LiveClip, Recording } from "@/lib/types"
import { cn } from "@/lib/utils"

const STATUS: Record<LiveAIStatus, { label: string; tone: string }> = {
  off: { label: "Off", tone: "bg-muted text-muted-foreground" },
  starting: { label: "Starting", tone: "bg-muted text-foreground" },
  listening: { label: "Listening", tone: "bg-success/15 text-success" },
  transcribing: { label: "Transcribing", tone: "bg-primary/15 text-primary" },
  analyzing: { label: "Finding moments", tone: "bg-primary/15 text-primary" },
  catching_up: { label: "Catching up", tone: "bg-warning/15 text-warning" },
  done: { label: "Finished", tone: "bg-muted text-foreground" },
  disabled: { label: "Turned off", tone: "bg-muted text-muted-foreground" },
  failed: { label: "Failed", tone: "bg-destructive/15 text-destructive" },
}

export function LiveAIPanel({ rec }: { rec: Recording }) {
  const recording = isRecordingActive(rec.status)
  const ai = useLiveAi(rec.id, recording)
  const running = isAiRunning(ai.data?.status)
  const transcript = useLiveTranscript(rec.id, running)
  const clips = useRecordingClips(rec.id, running)
  const actions = useLiveAiActions(rec.id)

  if (ai.isPending) return <Skeleton className="h-48 rounded-xl" />
  if (ai.isError || !ai.data) return null
  const st = ai.data
  if (!rec.aiEnabled && st.status === "off" && !recording && !(clips.data?.length)) return null

  return (
    <div className="space-y-4">
      <Card className="gap-0 p-0">
        <div className="flex flex-col gap-4 p-4 md:flex-row md:items-center">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className={cn("relative grid size-10 shrink-0 place-items-center rounded-full", running ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground")}>
              {running && <span className="absolute inset-0 animate-ping rounded-full bg-primary/15" />}
              <Brain className="relative size-5" />
            </span>
            <div className="min-w-0">
              <p className="flex flex-wrap items-center gap-2 font-medium">
                Live clip detection
                <span className={cn("rounded-md px-1.5 py-0.5 text-xs font-medium", STATUS[st.status].tone)}>{STATUS[st.status].label}</span>
              </p>
              <p className="truncate text-xs text-muted-foreground">
                {st.model ?? "faster-whisper"} · {st.scorer === "heuristic-v1" || !st.scorer ? "heuristic ranking" : st.scorer.replace("hybrid-v1+", "heuristics + ")}
                {st.language ? ` · ${st.language}` : ""}
                {st.rtf ? ` · ${st.rtf < 1 ? `${(1 / st.rtf).toFixed(0)}× faster than real time` : "slower than real time"}` : ""}
              </p>
            </div>
          </div>
          {recording && (
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2 text-sm">
                <Switch checked={st.enabled} disabled={!st.available || actions.update.isPending} onCheckedChange={(enabled) => actions.update.mutate({ enabled })} aria-label="Live clip detection" />
                {st.enabled ? "On" : "Off"}
              </label>
              <label className="flex items-center gap-2 text-sm">
                <Switch checked={st.config.autoRender} disabled={actions.update.isPending} onCheckedChange={(autoRender) => actions.update.mutate({ enabled: st.enabled, autoRender })} aria-label="Render suggestions automatically" />
                Auto-render
              </label>
            </div>
          )}
        </div>
        {st.error && (
          <p className="flex items-start gap-2 border-t px-4 py-3 text-sm text-destructive">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" /> {st.error}
          </p>
        )}
        <AIStats st={st} recording={recording} />
        {recording && <MarkBar pending={actions.mark.isPending} onMark={(durationS) => actions.mark.mutate({ durationS })} />}
      </Card>

      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        <TranscriptCard chunks={transcript.data} pending={transcript.isPending} words={st.words} live={running} />
        <ClipsCard clips={clips.data} pending={clips.isPending} running={running} maxCandidates={st.config.maxCandidates} />
      </div>
    </div>
  )
}

function AIStats({ st, recording }: { st: LiveAIState; recording: boolean }) {
  const lagS = Math.round(st.lagMs / 1000)
  const window = st.liveEdgeMs - st.bufferStartMs
  return (
    <div className="grid grid-cols-2 gap-4 border-t p-4 text-sm sm:grid-cols-4">
      <Stat label="Behind live" value={recording && st.enabled ? `${lagS}s` : "—"} tone={lagS > 120 ? "text-warning" : undefined} hint={st.skippedMs > 0 ? `${formatDuration(st.skippedMs)} skipped to keep up` : undefined} />
      <Stat label="Transcribed" value={`${st.words.toLocaleString()} words`} hint={st.transcribedUntilMs ? `up to ${formatTimecode(st.transcribedUntilMs)}` : undefined} />
      <Stat label="Suggestions" value={`${st.candidates} / ${st.config.maxCandidates}`} hint={st.lastAnalysisAt ? `checked ${formatRelative(st.lastAnalysisAt)}` : `every ${formatDuration(st.config.detectionIntervalS * 1000)}`} />
      <Stat
        label={st.retainMode === "buffer" ? "Rolling buffer" : "On disk"}
        value={formatBytes(st.bufferBytes + st.pinnedBytes)}
        hint={
          !recording && st.bufferBytes + st.pinnedBytes === 0
            ? "segments cleaned up"
            : st.retainMode === "buffer"
              ? `last ${formatDuration(Math.max(0, window))} of ${formatDuration(st.config.bufferS * 1000)}${st.pinnedBytes ? ` + ${formatBytes(st.pinnedBytes)} held for clips` : ""}`
              : "full recording kept"
        }
      />
      {st.retainMode === "buffer" && recording && st.liveEdgeMs > 0 && (
        <div className="col-span-full space-y-1">
          <ProgressBar value={Math.min(1, window / (st.config.bufferS * 1000))} tone="muted" label="Rolling buffer fill" />
          <p className="flex items-center gap-1 text-xs text-muted-foreground">
            <HardDrive className="size-3" /> Video older than {formatDuration(st.config.bufferS * 1000)} is deleted while recording, except moments waiting to be rendered.
          </p>
        </div>
      )}
    </div>
  )
}

function Stat({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: string }) {
  return (
    <div className="min-w-0 space-y-0.5">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={cn("font-heading text-base font-semibold tabular-nums", tone)}>{value}</p>
      {hint && <p className="truncate text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

function MarkBar({ onMark, pending }: { onMark: (s: number) => void; pending: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-t bg-muted/30 px-4 py-3">
      <Bookmark className="size-4 text-muted-foreground" />
      <span className="mr-1 text-sm">Clip what just happened:</span>
      {[15, 30, 60].map((s) => (
        <Button key={s} size="sm" variant="outline" disabled={pending} onClick={() => onMark(s)}>
          {pending ? <Loader2 className="animate-spin" /> : null} Last {s}s
        </Button>
      ))}
      <span className="text-xs text-muted-foreground">Uses only video that’s fully on disk (≈ 10 s behind live).</span>
    </div>
  )
}

function TranscriptCard({ chunks, pending, words, live }: { chunks?: { idx: number; startMs: number; text: string }[]; pending: boolean; words: number; live: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const last = chunks?.at(-1)?.idx
  useEffect(() => {
    const el = ref.current
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 120) el.scrollTop = el.scrollHeight
  }, [last])
  return (
    <Card className="gap-0 p-0">
      <CardHeader className="border-b p-4">
        <CardTitle className="flex items-center gap-2 text-sm">
          Live transcript {live && <span className="size-1.5 animate-pulse rounded-full bg-destructive" aria-label="live" />}
        </CardTitle>
        <CardDescription>{words ? `${words.toLocaleString()} words · transcribed on this Mac` : "Appears a few seconds behind the stream."}</CardDescription>
      </CardHeader>
      <div ref={ref} className="max-h-96 space-y-3 overflow-y-auto p-4 text-sm leading-relaxed" aria-live="polite">
        {pending && <Skeleton className="h-16" />}
        {!pending && !chunks?.length && <p className="text-muted-foreground">Nothing transcribed yet — waiting for speech.</p>}
        {chunks?.map((c) => (
          <p key={c.idx}>
            <span className="mr-2 font-mono text-xs text-muted-foreground">{formatTimecode(c.startMs)}</span>
            {c.text || <span className="text-muted-foreground italic">(no speech)</span>}
          </p>
        ))}
      </div>
    </Card>
  )
}

function ClipsCard({ clips, pending, running, maxCandidates }: { clips?: LiveClip[]; pending: boolean; running: boolean; maxCandidates: number }) {
  const [showHidden, setShowHidden] = useState(false)
  const visible = (clips ?? []).filter((c) => showHidden || c.status !== "discarded")
  const hidden = (clips ?? []).length - (clips ?? []).filter((c) => c.status !== "discarded").length
  return (
    <Card className="gap-0 p-0">
      <CardHeader className="flex-row items-center justify-between gap-2 border-b p-4">
        <div>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Sparkles className="size-4 text-primary" /> Moments
          </CardTitle>
          <CardDescription>Best first, up to {maxCandidates} at a time. Render the ones you want.</CardDescription>
        </div>
        {hidden > 0 && (
          <Button size="sm" variant="ghost" onClick={() => setShowHidden((v) => !v)}>
            {showHidden ? "Hide" : "Show"} {hidden} dismissed
          </Button>
        )}
      </CardHeader>
      <div className="max-h-[36rem] divide-y overflow-y-auto">
        {pending && <Skeleton className="m-4 h-24" />}
        {!pending && visible.length === 0 && (
          <p className="p-4 text-sm text-muted-foreground">{running ? "Listening for moments with a strong hook and a complete thought…" : "No moments were found."}</p>
        )}
        {[...visible]
          .sort((a, b) => rank(a) - rank(b) || b.score - a.score || b.startMs - a.startMs)
          .map((c) => (
            <ClipRow key={c.id} clip={c} />
          ))}
      </div>
    </Card>
  )
}

function rank(c: LiveClip) {
  return { rendering: 0, rendered: 1, candidate: 2, failed: 3, expired: 4, discarded: 5 }[c.status]
}

function ClipRow({ clip: c }: { clip: LiveClip }) {
  const a = useLiveClipActions()
  const [playing, setPlaying] = useState(false)
  const busy = a.render.isPending || a.discard.isPending || a.restore.isPending || a.remove.isPending
  const ratio = c.aspect === "9:16" ? "aspect-[9/16] w-14" : c.aspect === "1:1" ? "aspect-square w-20" : "aspect-video w-28"
  return (
    <div className={cn("flex gap-3 p-4", (c.status === "discarded" || c.status === "expired") && "opacity-60")}>
      <button
        type="button"
        disabled={!c.fileUrl}
        onClick={() => setPlaying(true)}
        className={cn("relative grid shrink-0 place-items-center overflow-hidden rounded-md bg-muted", ratio, c.fileUrl && "cursor-pointer")}
        aria-label={c.fileUrl ? `Play ${c.title}` : undefined}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {c.thumbnailUrl ? <img src={c.thumbnailUrl} alt="" className="size-full object-cover" /> : <Film className="size-5 text-muted-foreground" />}
        {c.fileUrl && <Play className="absolute size-5 fill-white text-white drop-shadow" />}
      </button>
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {c.origin === "live_ai" ? <ScoreBadge score={c.score} /> : <Badge variant="outline"><Bookmark /> Marked</Badge>}
          <span className="font-mono text-xs text-muted-foreground">
            {formatTimecode(c.startMs)} · {Math.round(c.durationMs / 1000)}s
          </span>
          {c.status === "rendered" && <Badge className="bg-success/15 text-success">Ready</Badge>}
          {c.status === "expired" && <Badge variant="outline">Expired</Badge>}
          {c.status === "failed" && <Badge variant="destructive">Render failed</Badge>}
          {c.status === "discarded" && <Badge variant="outline">Dismissed</Badge>}
        </div>
        <p className="line-clamp-2 text-sm font-medium">{c.title}</p>
        {c.reason && c.origin === "live_ai" && <p className="text-xs text-muted-foreground">{c.reason}</p>}
        {c.transcript && <p className="line-clamp-2 text-xs text-muted-foreground italic">“{c.transcript}”</p>}
        {c.status === "rendering" && <ProgressBar value={c.renderProgress ?? 0.05} animated label={`Rendering ${c.title}`} />}
        {c.error && c.status !== "discarded" && <p className="text-xs text-destructive">{c.error}</p>}
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {(c.status === "candidate" || c.status === "failed") && (
            <Button size="sm" onClick={() => a.render.mutate(c.id)} disabled={busy || !c.available}>
              {a.render.isPending ? <Loader2 className="animate-spin" /> : <Film />} Render
            </Button>
          )}
          {c.status === "rendering" && (
            <Button size="sm" variant="outline" disabled>
              <Loader2 className="animate-spin" /> Rendering
            </Button>
          )}
          {c.fileUrl && (
            <Button size="sm" variant="outline" asChild>
              <a href={c.fileUrl} download>
                <Download /> MP4
              </a>
            </Button>
          )}
          {c.status !== "discarded" && c.status !== "expired" && (
            <Button size="sm" variant="ghost" onClick={() => a.discard.mutate(c.id)} disabled={busy}>
              <X /> Dismiss
            </Button>
          )}
          {c.status === "discarded" && (
            <Button size="sm" variant="ghost" onClick={() => a.restore.mutate(c.id)} disabled={busy}>
              <RotateCcw /> Restore
            </Button>
          )}
          {(c.status === "discarded" || c.status === "expired" || c.status === "failed") && (
            <Button size="sm" variant="ghost" className="text-muted-foreground hover:text-destructive" onClick={() => a.remove.mutate(c.id)} disabled={busy} aria-label="Delete clip">
              <Trash2 />
            </Button>
          )}
          {c.status === "candidate" && !c.available && (
            <span className="flex items-center gap-1 text-xs text-warning">
              <Clock className="size-3" /> Video no longer available
            </span>
          )}
        </div>
      </div>
      {c.fileUrl && (
        <Dialog open={playing} onOpenChange={setPlaying}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle className="line-clamp-2">{c.title}</DialogTitle>
              <DialogDescription>
                {Math.round(c.durationMs / 1000)}s · {c.aspect}
                {c.sizeBytes ? ` · ${formatBytes(c.sizeBytes)}` : ""} · captions included
              </DialogDescription>
            </DialogHeader>
            <video src={c.fileUrl} controls autoPlay playsInline crossOrigin="anonymous" className="max-h-[70vh] w-full rounded-md bg-black">
              {c.captionsUrl && <track kind="captions" src={`${c.captionsUrl}?format=vtt`} srcLang="en" label="Captions" default />}
            </video>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}
