"use client"

import Link from "next/link"
import { AlertTriangle, Clapperboard } from "lucide-react"
import { Card } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { ProgressBar } from "@/components/common/progress-bar"
import { SourceBadge } from "@/components/common/source-badge"
import { ProjectStatusBadge } from "@/components/common/status-badge"
import { VideoThumbnail } from "@/components/common/video-thumbnail"
import { formatDuration, formatRelative } from "@/lib/format"
import type { Project } from "@/lib/types"
import { cn } from "@/lib/utils"
import { overallProgress, currentStage } from "./progress"

export function ProjectCard({ project, className }: { project: Project; className?: string }) {
  const progress = overallProgress(project)
  const stage = currentStage(project)
  return (
    <Link href={`/projects/${project.id}`} className={cn("group block rounded-xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none", className)}>
      <Card className="gap-0 overflow-hidden p-0 transition-all group-hover:-translate-y-0.5 group-hover:border-primary/40 group-hover:shadow-lg group-hover:shadow-primary/5">
        <VideoThumbnail
          hue={project.hue}
          src={project.posterUrl}
          durationMs={project.durationMs || undefined}
          rounded={false}
          overlay={
            <div className="absolute top-2 left-2 flex gap-1.5">
              <ProjectStatusBadge status={project.status} className="shadow-sm backdrop-blur" />
            </div>
          }
        />
        <div className="space-y-3 p-4">
          <div className="space-y-1">
            <h3 className="line-clamp-1 font-medium tracking-tight">{project.name}</h3>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <SourceBadge source={project.sourceType} />
              <span aria-hidden>·</span>
              <span>{formatRelative(project.createdAt)}</span>
            </div>
          </div>
          <ProjectCardFooter project={project} progress={progress} stageLabel={stage?.label} />
        </div>
      </Card>
    </Link>
  )
}

function ProjectCardFooter({ project, progress, stageLabel }: { project: Project; progress: number; stageLabel?: string }) {
  if (project.status === "processing" || project.status === "queued") {
    return (
      <div className="space-y-1.5">
        <div className="flex justify-between text-xs">
          <span className="text-muted-foreground">{project.status === "queued" ? "Waiting for worker" : stageLabel}</span>
          <span className="font-medium tabular-nums">{Math.round(progress * 100)}%</span>
        </div>
        <ProgressBar value={progress} animated={project.status === "processing"} label="Pipeline progress" />
      </div>
    )
  }
  if (project.status === "failed") {
    return (
      <p className="flex items-center gap-1.5 text-xs text-destructive">
        <AlertTriangle className="size-3.5 shrink-0" />
        <span className="line-clamp-1">{project.error?.message ?? "Processing failed"}</span>
      </p>
    )
  }
  if (project.status === "live" && project.live) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <span className="size-1.5 animate-pulse rounded-full bg-destructive" />
        Capturing · {formatDuration(project.live.capturedMs)} · {project.clipCount} clips
      </p>
    )
  }
  return (
    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <Clapperboard className="size-3.5" />
      {project.status === "ready" ? `${project.clipCount} clips` : "No clips"}
      {project.degraded?.includes("heuristic_only") && <span className="ml-auto text-warning">Heuristic only</span>}
    </p>
  )
}

export function ProjectCardSkeleton() {
  return (
    <Card className="gap-0 overflow-hidden p-0">
      <Skeleton className="aspect-video rounded-none" />
      <div className="space-y-3 p-4">
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-3 w-1/2" />
        <Skeleton className="h-1.5 w-full" />
      </div>
    </Card>
  )
}

export function ProjectGridSkeleton({ count = 6 }: { count?: number }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {Array.from({ length: count }, (_, i) => (
        <ProjectCardSkeleton key={i} />
      ))}
    </div>
  )
}
