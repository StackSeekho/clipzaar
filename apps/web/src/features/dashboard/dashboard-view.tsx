"use client"

import Link from "next/link"
import { ArrowRight, Clapperboard, FolderKanban, Gauge, Loader2, Sparkles } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { PageContainer, SectionHeader } from "@/components/common/page-header"
import { ProgressBar } from "@/components/common/progress-bar"
import { StatCard, StatCardSkeleton } from "@/components/common/stat-card"
import { EmptyState, ErrorState, QueryView } from "@/components/common/states"
import { ProjectStatusBadge } from "@/components/common/status-badge"
import { VideoThumbnail } from "@/components/common/video-thumbnail"
import { ClipCard, ClipGrid, ClipGridSkeleton } from "@/features/clips/clip-card"
import { ProjectCard, ProjectGridSkeleton } from "@/features/projects/project-card"
import { currentStage, overallProgress } from "@/features/projects/progress"
import { SourceOptionCards } from "@/features/ingest/source-options"
import { useClips, useDashboard, useProjects } from "@/lib/api/queries"
import { formatDuration } from "@/lib/format"

export function DashboardView() {
  return (
    <PageContainer>
      <section className="relative overflow-hidden rounded-2xl border bg-card p-6 sm:p-8">
        <div aria-hidden className="absolute inset-0 bg-grid opacity-60 [mask-image:radial-gradient(ellipse_at_top_right,black,transparent_70%)]" />
        <div aria-hidden className="absolute -top-24 -right-24 size-72 rounded-full bg-primary/25 blur-3xl" />
        <div className="relative space-y-6">
          <div className="max-w-xl space-y-2">
            <p className="inline-flex items-center gap-1.5 rounded-full border bg-background/60 px-2.5 py-0.5 text-xs text-muted-foreground backdrop-blur">
              <Sparkles className="size-3 text-primary" /> 100% local · faster-whisper + Ollama
            </p>
            <h1 className="font-heading text-3xl font-semibold tracking-tight sm:text-4xl">
              Turn long videos into <span className="text-gradient">scroll-stopping clips</span>
            </h1>
            <p className="text-muted-foreground">Drop in a YouTube link, a live stream or a file. ClipForge finds the best moments, reframes them to 9:16 and burns in captions — all on your Mac.</p>
          </div>
          <SourceOptionCards />
        </div>
      </section>

      <Stats />

      <div className="grid gap-6 lg:grid-cols-3">
        <ActiveWork />
        <TopClipsPanel />
      </div>

      <RecentProjects />
    </PageContainer>
  )
}

function Stats() {
  const q = useDashboard()
  if (q.isPending)
    return (
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <StatCardSkeleton key={i} />
        ))}
      </div>
    )
  if (q.isError) return <ErrorState error={q.error} onRetry={() => q.refetch()} compact title="Couldn't load your studio" />
  const d = q.data
  return (
    <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
      <StatCard label="Projects" value={d.projectsTotal} icon={FolderKanban} hint="Across all sources" />
      <StatCard label="Clips ready" value={d.clipsReady} icon={Clapperboard} accent="success" hint="Rendered or exported" />
      <StatCard label="Processing now" value={d.processingNow} icon={Loader2} accent="info" hint="Including live sessions" />
      <StatCard
        label="Minutes today"
        value={
          <span>
            {d.minutesToday}
            <span className="text-base font-normal text-muted-foreground"> / {d.minutesLimit}</span>
          </span>
        }
        icon={Gauge}
        accent="warning"
        hint={<ProgressBar value={d.minutesLimit > 0 ? d.minutesToday / d.minutesLimit : 0} size="xs" tone="gradient" label="Minutes used today" />}
      />
    </div>
  )
}

function ActiveWork() {
  const q = useProjects()
  return (
    <Card className="lg:col-span-2">
      <CardHeader>
        <CardTitle>Active processing</CardTitle>
        <CardAction>
        <Button variant="ghost" size="sm" asChild>
          <Link href="/queue">
            Open queue <ArrowRight />
          </Link>
        </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        <QueryView
          query={q}
          loading={
            <div className="space-y-4">
              {Array.from({ length: 3 }, (_, i) => (
                <div key={i} className="flex gap-3">
                  <Skeleton className="aspect-video w-24 rounded-md" />
                  <div className="flex-1 space-y-2">
                    <Skeleton className="h-4 w-2/3" />
                    <Skeleton className="h-1.5 w-full" />
                  </div>
                </div>
              ))}
            </div>
          }
          isEmpty={(ps) => !ps.some((p) => ["processing", "queued", "live"].includes(p.status))}
          empty={<EmptyState compact icon={Sparkles} title="Nothing processing" description="Start a project and its pipeline progress shows up here." />}
        >
          {(projects) => (
            <ul className="divide-y">
              {projects
                .filter((p) => ["processing", "queued", "live"].includes(p.status))
                .map((p) => {
                  const progress = overallProgress(p)
                  const stage = currentStage(p)
                  return (
                    <li key={p.id}>
                      <Link href={`/projects/${p.id}`} className="-mx-2 flex items-center gap-3 rounded-lg px-2 py-3 transition-colors hover:bg-muted/50">
                        <VideoThumbnail hue={p.hue} src={p.posterUrl} className="w-24 shrink-0 rounded-md" />
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium">{p.name}</span>
                            <ProjectStatusBadge status={p.status} className="ml-auto shrink-0" />
                          </div>
                          {p.status === "live" && p.live ? (
                            <p className="text-xs text-muted-foreground">
                              {formatDuration(p.live.capturedMs)} captured · {Math.round(p.live.lagMs / 1000)}s behind live · {p.clipCount} clips
                            </p>
                          ) : (
                            <>
                              <div className="flex justify-between gap-2 text-xs text-muted-foreground">
                                <span className="truncate">{p.status === "queued" ? "Waiting for a free worker slot" : (stage?.message ?? stage?.label)}</span>
                                <span className="tabular-nums">{Math.round(progress * 100)}%</span>
                              </div>
                              <ProgressBar value={progress} animated={p.status === "processing"} size="xs" label={`${p.name} progress`} />
                            </>
                          )}
                        </div>
                      </Link>
                    </li>
                  )
                })}
            </ul>
          )}
        </QueryView>
      </CardContent>
    </Card>
  )
}

function TopClipsPanel() {
  const q = useClips()
  return (
    <Card>
      <CardHeader>
        <CardTitle>Top clips</CardTitle>
        <CardAction>
        <Button variant="ghost" size="sm" asChild>
          <Link href="/clips">
            View all <ArrowRight />
          </Link>
        </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        <QueryView
          query={q}
          loading={
            <div className="space-y-3">
              {Array.from({ length: 4 }, (_, i) => (
                <Skeleton key={i} className="h-14 w-full" />
              ))}
            </div>
          }
          isEmpty={(c) => c.length === 0}
          empty={<EmptyState compact icon={Clapperboard} title="No clips yet" description="Clips appear once a project finishes scoring." />}
        >
          {(clips) => (
            <ul className="space-y-1">
              {[...clips]
                .filter((c) => c.status !== "discarded")
                .sort((a, b) => b.score - a.score)
                .slice(0, 5)
                .map((c) => (
                  <li key={c.id}>
                    <Link href={`/clips/${c.id}/edit`} className="-mx-2 flex items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-muted/50">
                      <VideoThumbnail hue={c.hue} aspect="9:16" className="w-9 shrink-0 rounded" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium">{c.title}</p>
                        <p className="truncate text-xs text-muted-foreground">
                          {formatDuration(c.endMs - c.startMs)} · {c.projectName}
                        </p>
                      </div>
                      <span className="font-heading text-sm font-semibold text-success tabular-nums">{Math.round(c.score)}</span>
                    </Link>
                  </li>
                ))}
            </ul>
          )}
        </QueryView>
      </CardContent>
    </Card>
  )
}

function RecentProjects() {
  const q = useProjects()
  const clips = useClips()
  return (
    <section className="space-y-4">
      <SectionHeader
        title="Recent projects"
        actions={
          <Button variant="ghost" size="sm" asChild>
            <Link href="/projects">
              All projects <ArrowRight />
            </Link>
          </Button>
        }
      />
      <QueryView
        query={q}
        loading={<ProjectGridSkeleton count={3} />}
        isEmpty={(p) => p.length === 0}
        empty={
          <EmptyState
            icon={FolderKanban}
            title="Your studio is empty"
            description="Create your first project from a YouTube link, a live stream or a local file."
            action={
              <Button asChild>
                <Link href="/new">Create a project</Link>
              </Button>
            }
          />
        }
      >
        {(projects) => (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {projects.slice(0, 6).map((p) => (
              <ProjectCard key={p.id} project={p} />
            ))}
          </div>
        )}
      </QueryView>
      {clips.data && clips.data.length > 0 && (
        <div className="space-y-4 pt-4">
          <SectionHeader title="Fresh from the studio" description="Hover a clip to preview it." />
          <ClipGrid dense>
            {clips.data
              .filter((c) => c.status !== "discarded")
              .slice(0, 6)
              .map((c) => (
                <ClipCard key={c.id} clip={c} />
              ))}
          </ClipGrid>
        </div>
      )}
      {clips.isPending && <ClipGridSkeleton count={6} dense />}
    </section>
  )
}
