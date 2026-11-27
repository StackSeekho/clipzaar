"use client"

import Link from "next/link"
import { useParams, useRouter } from "next/navigation"
import { useMemo, useState } from "react"
import { toast } from "sonner"
import {
  CalendarDays,
  Eye,
  Radio,
  AlertTriangle,
  ArrowLeft,
  Ban,
  Brain,
  Clapperboard,
  Clock,
  ExternalLink,
  FileVideo,
  FolderSearch,
  HardDrive,
  Languages,
  Loader2,
  MonitorSmartphone,
  RotateCcw,
  Search,
  Trash2,
} from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { PageContainer } from "@/components/common/page-header"
import { ProgressBar } from "@/components/common/progress-bar"
import { SourceBadge } from "@/components/common/source-badge"
import { EmptyState, ErrorState, QueryView } from "@/components/common/states"
import { ProjectStatusBadge } from "@/components/common/status-badge"
import { VideoThumbnail } from "@/components/common/video-thumbnail"
import { ClipCard, ClipGrid, ClipGridSkeleton } from "@/features/clips/clip-card"
import { LivePanel } from "@/features/live/live-panel"
import { PREVIEW_FEATURES, type ApiError } from "@/lib/api/client"
import { useClips, useProject, useProjectActions, useProjectEvents, useTranscript } from "@/lib/api/queries"
import { formatBytes, formatDateTime, formatDuration, formatRelative, formatTimecode } from "@/lib/format"
import type { Project } from "@/lib/types"
import { cn } from "@/lib/utils"
import { PipelineTracker } from "./pipeline-tracker"
import { currentStage, overallProgress } from "./progress"
import { MediaDetails, SourcePreview } from "./source-preview"

export function ProjectDetail() {
  const { id } = useParams<{ id: string }>()
  const q = useProject(id)

  if (q.isPending) return <ProjectDetailSkeleton />
  if (q.isError) {
    const notFound = (q.error as ApiError).code === "NOT_FOUND"
    return (
      <PageContainer>
        {notFound ? (
          <EmptyState
            icon={FolderSearch}
            title="Project not found"
            description="It may have been deleted, or the link is wrong."
            action={
              <Button asChild variant="outline">
                <Link href="/projects">
                  <ArrowLeft /> Back to projects
                </Link>
              </Button>
            }
          />
        ) : (
          <ErrorState error={q.error} onRetry={() => q.refetch()} title="Couldn't load this project" />
        )}
      </PageContainer>
    )
  }
  return <ProjectDetailContent project={q.data} />
}

function ProjectDetailContent({ project }: { project: Project }) {
  const active = project.status === "processing" || project.status === "queued"
  // The mock live-session panel; real projects from recordings behave like any other source.
  const isLive = project.sourceType === "live" && !!project.live
  const progress = overallProgress(project)
  const stage = currentStage(project)
  const hasSourcePreview = !isLive && "thumbnails" in project
  const hasTranscript = !isLive && project.stages.some((s) => s.key === "transcribe")

  return (
    <PageContainer className="space-y-6">
      <ProjectHeader project={project} />

      {project.status === "failed" && project.error && <FailureAlert project={project} />}
      {project.degraded?.includes("heuristic_only") && (
        <Alert className="border-warning/40 bg-warning/5">
          <Brain className="text-warning" />
          <AlertTitle>Ranked without AI</AlertTitle>
          <AlertDescription className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <span>Ollama wasn&apos;t reachable when this project was scored, so clips were ranked with heuristics only.</span>
            <Button size="sm" variant="outline" onClick={() => toast.success("Re-scoring queued", { description: "Clips will be re-ranked with your local LLM." })}>
              <RotateCcw /> Re-score with AI
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {project.warnings && project.warnings.length > 0 && (
        <Alert className="border-warning/40 bg-warning/5">
          <AlertTriangle className="text-warning" />
          <AlertTitle>Heads up about this video</AlertTitle>
          <AlertDescription>
            <ul className="list-disc space-y-0.5 pl-4">
              {project.warnings.map((w) => (
                <li key={w}>{w.split(": ").slice(1).join(": ") || w}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {active && (
        <Card className="gap-3 border-primary/30 bg-primary/5 p-4">
          <div className="flex items-center justify-between gap-4 text-sm">
            <span className="flex min-w-0 items-center gap-2">
              <Loader2 className="size-4 shrink-0 animate-spin text-primary" />
              <span className="truncate">{project.status === "queued" ? "Queued — waiting for a free worker slot" : `${stage?.label}: ${stage?.message ?? ""}`}</span>
            </span>
            <span className="font-heading font-semibold tabular-nums">{Math.round(progress * 100)}%</span>
          </div>
          <ProgressBar value={progress} animated size="md" tone="gradient" label="Overall progress" />
        </Card>
      )}

      {isLive && project.live && <LivePanel project={project} />}

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <Tabs defaultValue={hasSourcePreview ? "overview" : "clips"} className="min-w-0 gap-4">
          <TabsList>
            {hasSourcePreview && <TabsTrigger value="overview">Overview</TabsTrigger>}
            <TabsTrigger value="clips">
              Clips <span className="ml-1 text-xs text-muted-foreground tabular-nums">{project.clipCount}</span>
            </TabsTrigger>
            {hasTranscript && <TabsTrigger value="transcript">Transcript</TabsTrigger>}
            <TabsTrigger value="activity">Activity</TabsTrigger>
          </TabsList>
          {hasSourcePreview && (
            <TabsContent value="overview">
              <SourcePreview project={project} />
            </TabsContent>
          )}
          <TabsContent value="clips">
            <ProjectClips project={project} />
          </TabsContent>
          {hasTranscript && (
            <TabsContent value="transcript">
              <TranscriptPanel project={project} />
            </TabsContent>
          )}
          <TabsContent value="activity">
            <ActivityPanel project={project} />
          </TabsContent>
        </Tabs>

        <aside className="space-y-6">
          {!isLive && (
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">Pipeline</CardTitle>
              </CardHeader>
              <CardContent>
                <PipelineTracker stages={project.stages} />
              </CardContent>
            </Card>
          )}
          <SourceDetails project={project} />
          <MediaDetails project={project} />
        </aside>
      </div>
    </PageContainer>
  )
}

function ProjectHeader({ project }: { project: Project }) {
  const router = useRouter()
  const actions = useProjectActions(project.id)
  const canCancel = project.status === "processing" || project.status === "queued"
  const canRetry = project.status === "failed" || project.status === "cancelled"

  return (
    <div className="space-y-4">
      <Button variant="ghost" size="sm" asChild className="-ml-2 text-muted-foreground">
        <Link href="/projects">
          <ArrowLeft /> Projects
        </Link>
      </Button>
      <div className="flex flex-col gap-4 md:flex-row md:items-center">
        <VideoThumbnail hue={project.hue} src={project.posterUrl} durationMs={project.durationMs || undefined} className="w-full shrink-0 md:w-48" />
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <ProjectStatusBadge status={project.status} />
            <SourceBadge source={project.sourceType} />
          </div>
          <h1 className="font-heading text-2xl font-semibold tracking-tight">{project.name}</h1>
          <p className="text-sm text-muted-foreground">
            {project.sourceMeta?.recordingId ? (
              <Link href={`/recordings/${project.sourceMeta.recordingId}`} className="hover:text-foreground hover:underline">
                Live recording
              </Link>
            ) : (
              (project.channel ?? project.fileName)
            )}
            {(project.sourceMeta?.recordingId || project.channel || project.fileName) && " · "}created {formatRelative(project.createdAt)}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {canRetry && (
            <Button onClick={() => actions.retry.mutate()} disabled={actions.retry.isPending}>
              {actions.retry.isPending ? <Loader2 className="animate-spin" /> : <RotateCcw />} Retry
            </Button>
          )}
          {canCancel && (
            <Button variant="outline" onClick={() => actions.cancel.mutate()} disabled={actions.cancel.isPending}>
              {actions.cancel.isPending ? <Loader2 className="animate-spin" /> : <Ban />} Cancel
            </Button>
          )}
          {project.status === "ready" && !PREVIEW_FEATURES.clips && (
            <Button asChild>
              <Link href={`/clips?project=${project.id}`}>
                <Clapperboard /> Open in gallery
              </Link>
            </Button>
          )}
          <Dialog>
            <DialogTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="Delete project" className="text-muted-foreground hover:text-destructive">
                <Trash2 />
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Delete “{project.name}”?</DialogTitle>
                <DialogDescription>
                  The source video, analysis and rendered clips ({formatBytes(project.storageBytes)}) are removed after a 24-hour undo window. Files you already exported to
                  ~/Movies/ClipForge are kept.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="outline">Keep project</Button>
                </DialogClose>
                <Button
                  variant="destructive"
                  onClick={() => actions.remove.mutate(undefined, { onSuccess: () => router.push("/projects") })}
                  disabled={actions.remove.isPending}
                >
                  {actions.remove.isPending && <Loader2 className="animate-spin" />} Delete project
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      </div>
    </div>
  )
}

function FailureAlert({ project }: { project: Project }) {
  const actions = useProjectActions(project.id)
  const err = project.error!
  return (
    <Alert variant="destructive">
      <AlertTriangle />
      <AlertTitle>Processing failed at {currentStage(project)?.label ?? "a stage"}</AlertTitle>
      <AlertDescription className="space-y-3">
        <p>{err.message}</p>
        <div className="flex flex-wrap items-center gap-2">
          <code className="rounded bg-destructive/10 px-1.5 py-0.5 font-mono text-xs">{err.code}</code>
          {err.retryable && <span className="text-xs">This error is usually temporary.</span>}
          <Button size="sm" variant="outline" className="ml-auto" onClick={() => actions.retry.mutate()} disabled={actions.retry.isPending}>
            <RotateCcw /> Retry from failed stage
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  )
}

function ProjectClips({ project }: { project: Project }) {
  const clips = useClips(project.id)
  if (project.status === "processing" || project.status === "queued") {
    const scoring = project.stages.find((s) => s.key === "score")
    return (
      <div className="space-y-4">
        <EmptyState
          compact
          icon={Brain}
          title="Finding the best moments…"
          description={scoring?.state === "running" ? "Your local LLM is rating candidate clips right now." : "Clips appear here once transcription and scoring finish."}
        />
        <div className="opacity-40">
          <ClipGridSkeleton count={5} />
        </div>
      </div>
    )
  }
  if (project.status === "failed" || project.status === "cancelled")
    return <EmptyState compact icon={Clapperboard} title="No clips" description="Retry processing to generate clips for this project." />
  if (PREVIEW_FEATURES.clips && project.sourceType !== "live")
    return (
      <EmptyState
        compact
        icon={Brain}
        title="AI clip detection is coming next"
        description="This video is imported and analyzed. Transcription and clip scoring arrive in the next phases — clips will appear here automatically."
      />
    )
  return (
    <QueryView
      query={clips}
      loading={<ClipGridSkeleton count={5} />}
      isEmpty={(c) => c.length === 0}
      empty={<EmptyState compact icon={Clapperboard} title="No clips yet" description={project.sourceType === "live" ? "Use Mark moment or accept a suggestion to create clips." : "No moments scored above the minimum."} />}
    >
      {(list) => (
        <ClipGrid>
          {list.map((c) => (
            <ClipCard key={c.id} clip={c} showProject={false} />
          ))}
        </ClipGrid>
      )}
    </QueryView>
  )
}

function TranscriptPanel({ project }: { project: Project }) {
  const transcribed = project.stages.find((s) => s.key === "transcribe")?.state === "done"
  const q = useTranscript(project.id)
  const [search, setSearch] = useState("")
  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase()
    return (q.data ?? []).filter((s) => !term || s.text.toLowerCase().includes(term))
  }, [q.data, search])

  if (!transcribed) return <EmptyState compact icon={Languages} title="Transcript not ready" description="It will appear here as soon as the Transcribe stage finishes." />

  return (
    <Card className="gap-0 p-0">
      <div className="border-b p-3">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search the transcript" className="pl-8" aria-label="Search transcript" />
        </div>
      </div>
      <QueryView
        query={q}
        loading={
          <div className="space-y-3 p-4">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </div>
        }
      >
        {() => (
          <ScrollArea className="h-[480px]">
            {filtered.length === 0 ? (
              <p className="p-6 text-center text-sm text-muted-foreground">No lines match “{search}”.</p>
            ) : (
              <ul className="divide-y">
                {filtered.map((s) => (
                  <li key={s.startMs} className="group flex gap-4 px-4 py-3 hover:bg-muted/40">
                    <span className="w-14 shrink-0 pt-0.5 font-mono text-xs text-primary tabular-nums">{formatTimecode(s.startMs).slice(0, -2)}</span>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-medium text-muted-foreground">{s.speaker}</p>
                      <p className="text-sm leading-relaxed">{highlight(s.text, search)}</p>
                    </div>
                    <Button
                      variant="ghost"
                      size="xs"
                      className="self-center opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                      onClick={() => toast.success("Manual clip created", { description: `From ${formatTimecode(s.startMs)} to ${formatTimecode(s.endMs)}` })}
                    >
                      <Clapperboard /> Clip
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </ScrollArea>
        )}
      </QueryView>
    </Card>
  )
}

function highlight(text: string, term: string) {
  const t = term.trim()
  if (!t) return text
  const i = text.toLowerCase().indexOf(t.toLowerCase())
  if (i < 0) return text
  return (
    <>
      {text.slice(0, i)}
      <mark className="rounded bg-primary/30 px-0.5 text-foreground">{text.slice(i, i + t.length)}</mark>
      {text.slice(i + t.length)}
    </>
  )
}

function ActivityPanel({ project }: { project: Project }) {
  const q = useProjectEvents(project.id, project.status === "processing" || project.status === "live")
  return (
    <Card className="gap-0 p-0">
      <QueryView
        query={q}
        loading={
          <div className="space-y-3 p-4">
            {Array.from({ length: 5 }, (_, i) => (
              <Skeleton key={i} className="h-6 w-full" />
            ))}
          </div>
        }
        isEmpty={(e) => e.length === 0}
        empty={<p className="p-6 text-center text-sm text-muted-foreground">No activity yet.</p>}
      >
        {(events) => (
          <ul className="divide-y font-mono text-xs">
            {events.map((e) => (
              <li key={e.id} className="flex gap-3 px-4 py-2.5">
                <span className="w-28 shrink-0 text-muted-foreground">{formatDateTime(e.ts)}</span>
                <span
                  className={cn(
                    "w-12 shrink-0 uppercase",
                    e.level === "error" ? "text-destructive" : e.level === "warn" ? "text-warning" : "text-muted-foreground",
                  )}
                >
                  {e.level}
                </span>
                <span className="min-w-0 flex-1 break-words">
                  {e.stage && <span className="text-primary">[{e.stage}] </span>}
                  {e.message}
                </span>
              </li>
            ))}
          </ul>
        )}
      </QueryView>
    </Card>
  )
}

function SourceDetails({ project }: { project: Project }) {
  const rows = [
    { icon: Clock, label: "Duration", value: project.durationMs ? formatDuration(project.durationMs) : "—" },
    { icon: MonitorSmartphone, label: "Resolution", value: `${project.resolution} · ${project.fps} fps` },
    { icon: Languages, label: "Language", value: project.language.toUpperCase() },
    { icon: HardDrive, label: "Disk usage", value: formatBytes(project.storageBytes) },
    { icon: Clapperboard, label: "Clip settings", value: `${project.settings.targetDurationS}s · ${project.settings.aspect} · ${project.settings.captionStyle}` },
  ]
  const meta = project.sourceMeta
  if (meta?.uploadDate) rows.unshift({ icon: CalendarDays, label: "Published", value: meta.uploadDate })
  if (typeof meta?.viewCount === "number") rows.unshift({ icon: Eye, label: "Views", value: new Intl.NumberFormat("en").format(meta.viewCount) })
  if (meta?.liveStatus === "was_live") rows.unshift({ icon: Radio, label: "Type", value: "Recorded livestream" })
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">Source</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {rows.map((r) => (
          <div key={r.label} className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-2 text-muted-foreground">
              <r.icon className="size-3.5" /> {r.label}
            </span>
            <span className="truncate text-right font-medium">{r.value}</span>
          </div>
        ))}
        {project.sourceUrl ? (
          <Button variant="outline" size="sm" className="w-full" asChild>
            <a href={project.sourceUrl} target="_blank" rel="noreferrer noopener">
              <ExternalLink /> Open original
            </a>
          </Button>
        ) : (
          <p className="flex items-center gap-2 border-t pt-3 text-xs text-muted-foreground">
            <FileVideo className="size-3.5" /> {project.fileName}
          </p>
        )}
      </CardContent>
    </Card>
  )
}

function ProjectDetailSkeleton() {
  return (
    <PageContainer className="space-y-6" aria-busy>
      <div className="flex flex-col gap-4 md:flex-row md:items-center">
        <Skeleton className="aspect-video w-full rounded-lg md:w-48" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-5 w-32" />
          <Skeleton className="h-7 w-2/3" />
          <Skeleton className="h-4 w-1/3" />
        </div>
      </div>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <ClipGridSkeleton count={5} />
        <Skeleton className="h-96 rounded-xl" />
      </div>
    </PageContainer>
  )
}
