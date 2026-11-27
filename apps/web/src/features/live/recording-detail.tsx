"use client"

import Link from "next/link"
import { useParams, useRouter } from "next/navigation"
import { useState } from "react"
import { toast } from "sonner"
import { AlertTriangle, ArrowLeft, Clapperboard, Copy, FolderOpen, Gauge, HardDrive, Layers, Loader2, RefreshCw, RotateCcw, SearchX, Square, Timer, Trash2, Wifi } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { PageContainer } from "@/components/common/page-header"
import { ProgressBar } from "@/components/common/progress-bar"
import { EmptyState, ErrorState } from "@/components/common/states"
import { ProjectStatusBadge } from "@/components/common/status-badge"
import type { ApiError } from "@/lib/api/client"
import { isRecordingActive, useRecording, useRecordingActions, useRecordingEvents } from "@/lib/api/queries"
import { formatBytes, formatDateTime, formatDuration, formatRelative } from "@/lib/format"
import type { Recording } from "@/lib/types"
import { cn } from "@/lib/utils"
import { LiveAIPanel } from "./live-ai-panel"
import { RecordingStatusBadge, STOP_REASONS, formatClock } from "./recording-status"

export function RecordingDetail() {
  const { id } = useParams<{ id: string }>()
  const q = useRecording(id)
  if (q.isPending)
    return (
      <PageContainer aria-busy>
        <Skeleton className="h-10 w-1/2" />
        <Skeleton className="h-40 rounded-xl" />
        <Skeleton className="h-64 rounded-xl" />
      </PageContainer>
    )
  if (q.isError)
    return (
      <PageContainer>
        {(q.error as ApiError).code === "NOT_FOUND" ? (
          <EmptyState icon={SearchX} title="Recording not found" description="It may have been deleted." action={<Button asChild variant="outline"><Link href="/recordings"><ArrowLeft /> All recordings</Link></Button>} />
        ) : (
          <ErrorState error={q.error} onRetry={() => q.refetch()} title="Couldn't load the recording" />
        )}
      </PageContainer>
    )
  return <RecordingView rec={q.data} />
}

function RecordingView({ rec }: { rec: Recording }) {
  const router = useRouter()
  const actions = useRecordingActions(rec.id)
  const active = isRecordingActive(rec.status)
  const events = useRecordingEvents(rec.id, active)
  const pct = rec.maxDurationS ? rec.durationMs / (rec.maxDurationS * 1000) : 0

  return (
    <PageContainer className="space-y-6">
      <div className="space-y-4">
        <Button variant="ghost" size="sm" asChild className="-ml-2 text-muted-foreground">
          <Link href="/recordings">
            <ArrowLeft /> Recordings
          </Link>
        </Button>
        <div className="flex flex-col gap-3 md:flex-row md:items-center">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <RecordingStatusBadge status={rec.status} />
              <span className="text-xs text-muted-foreground">{rec.sourceLabel}</span>
            </div>
            <h1 className="font-heading text-2xl font-semibold tracking-tight">{rec.title}</h1>
            <p className="truncate text-sm text-muted-foreground">
              {rec.sourceUrl ? <span className="font-mono text-xs">{rec.sourceUrl}</span> : "Local RTMP ingest"} · created {formatRelative(rec.createdAt)}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {active && rec.status !== "finalizing" && (
              <Dialog>
                <DialogTrigger asChild>
                  <Button variant="destructive" disabled={rec.stopRequested || actions.stop.isPending}>
                    {rec.stopRequested ? <Loader2 className="animate-spin" /> : <Square className="fill-current" />} {rec.stopRequested ? "Stopping…" : "Stop recording"}
                  </Button>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>Stop recording?</DialogTitle>
                    <DialogDescription>The current segment is closed cleanly and everything captured so far is saved as one MP4{rec.autoConvert ? ", then processed" : ""}.</DialogDescription>
                  </DialogHeader>
                  <DialogFooter>
                    <DialogClose asChild>
                      <Button variant="outline">Keep recording</Button>
                    </DialogClose>
                    <DialogClose asChild>
                      <Button variant="destructive" onClick={() => actions.stop.mutate()}>
                        Stop & save
                      </Button>
                    </DialogClose>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            )}
            {rec.status === "failed" && rec.segmentCount > 0 && (
              <Button onClick={() => actions.finalize.mutate()} disabled={actions.finalize.isPending}>
                <RotateCcw /> Save captured segments
              </Button>
            )}
            {rec.status === "completed" && !rec.projectId && (
              <Button onClick={() => actions.convert.mutate(undefined, { onSuccess: (p) => router.push(`/projects/${p.id}`) })} disabled={actions.convert.isPending}>
                {actions.convert.isPending ? <Loader2 className="animate-spin" /> : <Clapperboard />} Create project
              </Button>
            )}
            {rec.projectId && (
              <Button asChild>
                <Link href={`/projects/${rec.projectId}`}>
                  <FolderOpen /> Open project
                </Link>
              </Button>
            )}
            {!active && (
              <Dialog>
                <DialogTrigger asChild>
                  <Button variant="ghost" size="icon" aria-label="Delete recording" className="text-muted-foreground hover:text-destructive">
                    <Trash2 />
                  </Button>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>Delete “{rec.title}”?</DialogTitle>
                    <DialogDescription>
                      {rec.projectId ? "The recording entry and leftover files are removed. Its project keeps its own copy of the video." : `The recording (${formatBytes(rec.sizeBytes)}) is deleted from this Mac.`}
                    </DialogDescription>
                  </DialogHeader>
                  <DialogFooter>
                    <DialogClose asChild>
                      <Button variant="outline">Keep</Button>
                    </DialogClose>
                    <Button variant="destructive" onClick={() => actions.remove.mutate(undefined, { onSuccess: () => router.push("/recordings") })}>
                      Delete
                    </Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            )}
          </div>
        </div>
      </div>

      {rec.ingest && active && <IngestCard rec={rec} />}

      {rec.status === "reconnecting" && (
        <Alert className="border-warning/40 bg-warning/5">
          <RefreshCw className="animate-spin text-warning" />
          <AlertTitle>Connection interrupted — reconnecting</AlertTitle>
          <AlertDescription>
            {rec.error?.message ?? "The stream stopped sending data."} ClipForge keeps retrying for up to 5 minutes; everything recorded so far is safe.
          </AlertDescription>
        </Alert>
      )}
      {rec.status === "failed" && (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertTitle>Recording failed</AlertTitle>
          <AlertDescription className="space-y-2">
            <p>{rec.error?.message ?? "The recording couldn't be completed."}</p>
            {rec.error?.code && <code className="rounded bg-destructive/10 px-1.5 py-0.5 font-mono text-[11px]">{rec.error.code}</code>}
          </AlertDescription>
        </Alert>
      )}

      <Card className={cn("gap-4 p-5", rec.status === "recording" && "border-destructive/30")}>
        <div className="flex flex-col gap-6 md:flex-row md:items-end">
          <div>
            <p className="text-xs font-medium text-muted-foreground">Recorded</p>
            <p className="font-mono text-4xl font-semibold tracking-tight tabular-nums" aria-live="polite">
              {formatClock(rec.durationMs)}
            </p>
          </div>
          <div className="grid flex-1 grid-cols-2 gap-4 sm:grid-cols-4">
            <Stat icon={HardDrive} label="File size" value={formatBytes(rec.sizeBytes)} />
            <Stat icon={Gauge} label="Bitrate" value={rec.bitrateKbps ? `${(rec.bitrateKbps / 1000).toFixed(1)} Mb/s` : "—"} />
            <Stat icon={Layers} label="Segments" value={String(rec.segmentCount)} />
            <Stat icon={Wifi} label="Reconnects" value={String(rec.reconnects)} />
          </div>
        </div>
        {active && (
          <div className="space-y-1.5">
            <ProgressBar value={pct} tone={rec.status === "recording" ? "destructive" : "muted"} animated={rec.status === "recording"} label="Recording progress toward the maximum duration" />
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>{rec.jobMessage}</span>
              <span>
                <Timer className="mr-1 inline size-3" />
                stops automatically at {formatDuration(rec.maxDurationS * 1000)}
              </span>
            </div>
          </div>
        )}
        {!active && rec.stopReason && (
          <p className="text-sm text-muted-foreground">
            {STOP_REASONS[rec.stopReason]}
            {rec.stoppedAt ? ` · ${formatDateTime(rec.stoppedAt)}` : ""}
          </p>
        )}
      </Card>

      {rec.warnings.length > 0 && !active && (
        <Alert className="border-warning/40 bg-warning/5">
          <AlertTriangle className="text-warning" />
          <AlertTitle>Notes about this recording</AlertTitle>
          <AlertDescription>
            <ul className="list-disc space-y-0.5 pl-4">
              {rec.warnings.map((w) => (
                <li key={w}>{w.split(": ").slice(1).join(": ") || w}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      <LiveAIPanel rec={rec} />

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="space-y-6">
          {rec.fileUrl && (
            <Card className="gap-0 overflow-hidden p-0">
              <video src={rec.fileUrl} controls preload="metadata" playsInline className="aspect-video w-full bg-black" aria-label={`Recording: ${rec.title}`} />
              <div className="flex flex-wrap items-center justify-between gap-2 p-4 text-sm">
                <span className="text-muted-foreground">
                  {rec.media ? `${rec.media.video.width}×${rec.media.video.height} · ${Math.round(rec.media.video.fps)} fps · ${rec.media.video.codec.toUpperCase()}${rec.media.hasAudio ? ` + ${rec.media.audio[0]?.codec.toUpperCase()}` : " · no audio"}` : ""}
                </span>
                {rec.projectStatus && <ProjectStatusBadge status={rec.projectStatus} />}
              </div>
            </Card>
          )}
          <Card className="gap-0 p-0">
            <CardHeader className="border-b p-4">
              <CardTitle className="text-sm">Activity</CardTitle>
            </CardHeader>
            {events.isPending ? (
              <div className="space-y-2 p-4">
                <Skeleton className="h-5" />
                <Skeleton className="h-5" />
              </div>
            ) : (
              <ul className="max-h-80 divide-y overflow-y-auto font-mono text-xs">
                {(events.data ?? []).map((e) => (
                  <li key={e.id} className="flex gap-3 px-4 py-2">
                    <span className="w-28 shrink-0 text-muted-foreground">{formatDateTime(e.ts)}</span>
                    <span className={cn("min-w-0 flex-1 break-words", e.level === "error" && "text-destructive", e.level === "warn" && "text-warning")}>{e.message}</span>
                  </li>
                ))}
                {events.data?.length === 0 && <li className="p-4 text-muted-foreground">No activity yet.</li>}
              </ul>
            )}
          </Card>
        </div>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Details</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <Row label="Source" value={rec.sourceLabel} />
            {rec.sourceInfo?.video?.width && <Row label="Source video" value={`${rec.sourceInfo.video.width}×${rec.sourceInfo.video.height}${rec.sourceInfo.video.codec ? ` · ${rec.sourceInfo.video.codec}` : ""}`} />}
            <Row label="Started" value={rec.startedAt ? formatDateTime(rec.startedAt) : "—"} />
            {rec.elapsedMs !== null && <Row label="Elapsed" value={formatClock(rec.elapsedMs)} />}
            <Row label="Max duration" value={formatDuration(rec.maxDurationS * 1000)} />
            <Row label="After stopping" value={rec.autoConvert ? "Create a project" : "Save only"} />
            <Row label="Raw segments" value={rec.keepSegments ? "Kept" : "Deleted after joining"} />
            <Row label="Keep on disk" value={rec.retainMode === "buffer" ? "Rolling buffer" : "Whole recording"} />
            <Row label="Live clip detection" value={rec.aiEnabled ? "On" : "Off"} />
          </CardContent>
        </Card>
      </div>
    </PageContainer>
  )
}

function IngestCard({ rec }: { rec: Recording }) {
  const [shown, setShown] = useState(false)
  const ingest = rec.ingest!
  const copy = (text: string, what: string) => {
    void navigator.clipboard?.writeText(text)
    toast.success(`${what} copied`)
  }
  return (
    <Card className={cn(rec.status === "waiting" && "border-warning/40")}>
      <CardHeader>
        <CardTitle>Stream from OBS to ClipForge</CardTitle>
        <CardDescription>In OBS: Settings → Stream → Service “Custom…”, paste these, then Start Streaming. Recording begins as soon as data arrives; if OBS reconnects, ClipForge picks it up again.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {[
          { label: "Server", value: ingest.server, secret: false },
          { label: "Stream key", value: ingest.streamKey, secret: true },
        ].map((f) => (
          <div key={f.label} className="flex items-center gap-2">
            <span className="w-24 shrink-0 text-sm text-muted-foreground">{f.label}</span>
            <code className="min-w-0 flex-1 truncate rounded-md border bg-muted/40 px-2 py-1.5 font-mono text-sm">{f.secret && !shown ? "••••••••••••••••" : f.value}</code>
            {f.secret && (
              <Button variant="ghost" size="sm" onClick={() => setShown((s) => !s)}>
                {shown ? "Hide" : "Show"}
              </Button>
            )}
            <Button variant="outline" size="icon-sm" aria-label={`Copy ${f.label}`} onClick={() => copy(f.value, f.label)}>
              <Copy />
            </Button>
          </div>
        ))}
        <p className="text-xs text-muted-foreground">
          Test without OBS: <code className="font-mono">ffmpeg -re -i video.mp4 -c copy -f flv {shown ? ingest.url : `${ingest.server}/<stream key>`}</code>
        </p>
      </CardContent>
    </Card>
  )
}

function Stat({ icon: Icon, label, value }: { icon: React.ElementType; label: string; value: string }) {
  return (
    <div className="space-y-1">
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon className="size-3.5" /> {label}
      </p>
      <p className="font-heading text-lg font-semibold tabular-nums">{value}</p>
    </div>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="truncate text-right font-medium">{value}</span>
    </div>
  )
}
