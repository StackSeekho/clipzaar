"use client"

import Link from "next/link"
import { useState } from "react"
import { MonitorPlay, Ban, Brain, Clapperboard, Crop, Download, FileSearch, Film, ListVideo, Mic, MoreHorizontal, Radio, RotateCcw, ScanSearch, Trash2, Upload } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { PageContainer, PageHeader } from "@/components/common/page-header"
import { ProgressBar } from "@/components/common/progress-bar"
import { EmptyState, QueryView } from "@/components/common/states"
import { JobStatusBadge } from "@/components/common/status-badge"
import { useJobActions, useJobs } from "@/lib/api/queries"
import { formatDuration, formatRelative } from "@/lib/format"
import type { Job, JobStatus, JobType, ResourceClass, WorkerSlot } from "@/lib/types"
import { cn } from "@/lib/utils"
import { useNow } from "@/hooks/use-now"

const JOB_META: Record<JobType, { label: string; icon: React.ElementType }> = {
  ingest: { label: "Ingest", icon: Download },
  probe: { label: "Probe", icon: FileSearch },
  prepare_media: { label: "Prepare media", icon: Film },
  transcribe: { label: "Transcribe", icon: Mic },
  analyze: { label: "Analyze", icon: ScanSearch },
  score: { label: "Score clips", icon: Brain },
  reframe: { label: "Reframe", icon: Crop },
  render: { label: "Render", icon: Clapperboard },
  export: { label: "Export", icon: Upload },
  live_capture: { label: "Live capture", icon: Radio },
  gc: { label: "Storage cleanup", icon: Trash2 },
  thumbnails: { label: "Thumbnails", icon: Film },
  ingest_upload: { label: "Import & analyze", icon: Upload },
  import_youtube: { label: "YouTube import", icon: MonitorPlay },
  download: { label: "Download", icon: Download },
  live_record: { label: "Live recording", icon: Radio },
  ingest_recording: { label: "Import recording", icon: Upload },
  live_ai: { label: "Live clip detection", icon: Brain },
  render_clip: { label: "Render clip", icon: Clapperboard },
}

const CLASS_META: Record<ResourceClass, { label: string; hint: string }> = {
  io: { label: "I/O", hint: "Downloads and file moves" },
  ffmpeg: { label: "FFmpeg", hint: "Probe, proxy, render" },
  ml: { label: "ML", hint: "Whisper and LLM — one at a time" },
  cv: { label: "Vision", hint: "Scenes and face tracking" },
  live: { label: "Live", hint: "Live capture sessions" },
  system: { label: "System", hint: "Cleanup and reconciliation" },
}

type Filter = "active" | "failed" | "done" | "all"

const inFilter = (s: JobStatus, f: Filter) =>
  f === "all" || (f === "active" && (s === "preparing" || s === "processing" || s === "queued")) || (f === "failed" && (s === "failed" || s === "cancelled")) || (f === "done" && s === "completed")

export function QueueView() {
  const q = useJobs()
  const [filter, setFilter] = useState<Filter>("active")

  return (
    <PageContainer>
      <PageHeader
        title="Processing queue"
        description="Processing runs as jobs on the local worker — retried automatically on transient errors and resumed if the worker restarts."
      />

      {q.isPending ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="h-20 rounded-xl" />
          ))}
        </div>
      ) : q.data ? (
        <WorkerSlots slots={q.data.slots} />
      ) : null}

      <div className="space-y-4">
        <Tabs value={filter} onValueChange={(v) => setFilter(v as Filter)}>
          <TabsList>
            {(
              [
                ["active", "Active"],
                ["failed", "Failed"],
                ["done", "Completed"],
                ["all", "All"],
              ] as const
            ).map(([v, label]) => (
              <TabsTrigger key={v} value={v}>
                {label}
                {q.data && <span className="ml-1 text-xs text-muted-foreground tabular-nums">{q.data.jobs.filter((j) => inFilter(j.status, v)).length}</span>}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        <QueryView
          query={q}
          loading={
            <Card className="space-y-3 p-4">
              {Array.from({ length: 6 }, (_, i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </Card>
          }
        >
          {({ jobs }) => {
            const list = jobs.filter((j) => inFilter(j.status, filter))
            if (list.length === 0)
              return (
                <EmptyState
                  icon={ListVideo}
                  title={filter === "active" ? "The queue is empty" : filter === "failed" ? "No failed jobs" : "Nothing here yet"}
                  description={filter === "active" ? "The worker is idle. New projects start processing immediately." : "Jobs show up here as projects are processed."}
                  action={
                    filter === "active" ? (
                      <Button asChild>
                        <Link href="/new">New project</Link>
                      </Button>
                    ) : undefined
                  }
                />
              )
            return <JobTable jobs={list} />
          }}
        </QueryView>
      </div>
    </PageContainer>
  )
}

function WorkerSlots({ slots }: { slots: WorkerSlot[] }) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
      {slots.map((s) => (
        <Tooltip key={s.resourceClass}>
          <TooltipTrigger asChild>
            <Card className="gap-2 p-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium">{CLASS_META[s.resourceClass].label}</span>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {s.busy}/{s.total}
                </span>
              </div>
              <div className="flex gap-1">
                {Array.from({ length: s.total }, (_, i) => (
                  <span key={i} className={cn("h-2 flex-1 rounded-full", i < s.busy ? "animate-pulse bg-primary" : "bg-muted")} />
                ))}
              </div>
            </Card>
          </TooltipTrigger>
          <TooltipContent>{CLASS_META[s.resourceClass].hint}</TooltipContent>
        </Tooltip>
      ))}
    </div>
  )
}

function JobTable({ jobs }: { jobs: Job[] }) {
  const actions = useJobActions()
  const now = useNow()
  return (
    <Card className="overflow-hidden p-0">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Job</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="w-[32%] min-w-48">Progress</TableHead>
            <TableHead className="hidden md:table-cell">Class</TableHead>
            <TableHead className="hidden lg:table-cell">Attempts</TableHead>
            <TableHead className="hidden sm:table-cell">Started</TableHead>
            <TableHead className="w-10">
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {jobs.map((job) => {
            const meta = JOB_META[job.type]
            const elapsed = job.startedAt ? (job.finishedAt ?? now) - job.startedAt : undefined
            const canCancel = (job.status === "preparing" || job.status === "processing" || job.status === "queued") && job.type !== "live_capture" && job.type !== "gc" && !job.id.endsWith("_render")
            const canRetry = job.status === "failed" || job.status === "cancelled"
            return (
              <TableRow key={job.id}>
                <TableCell>
                  <div className="flex items-center gap-3">
                    <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted">
                      <meta.icon className="size-4 text-muted-foreground" />
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{meta.label}</p>
                      {job.projectId ? (
                        <Link href={`/projects/${job.projectId}`} className="block max-w-[14rem] truncate text-xs text-muted-foreground hover:text-primary">
                          {job.projectName}
                        </Link>
                      ) : (
                        <span className="text-xs text-muted-foreground">System</span>
                      )}
                    </div>
                  </div>
                </TableCell>
                <TableCell>
                  <JobStatusBadge status={job.status} />
                </TableCell>
                <TableCell>
                  <div className="space-y-1.5">
                    {job.type !== "live_capture" && (
                      <ProgressBar
                        value={job.progress}
                        tone={job.status === "failed" ? "destructive" : job.status === "completed" ? "success" : job.status === "cancelled" ? "muted" : "primary"}
                        animated={job.status === "preparing" || job.status === "processing"}
                        size="xs"
                        label={`${meta.label} progress`}
                      />
                    )}
                    <p className={cn("max-w-[22rem] truncate text-xs", job.status === "failed" ? "text-destructive" : "text-muted-foreground")}>
                      {job.error ? `${job.error.code}: ${job.error.message}` : (job.message ?? (job.status === "completed" ? "Completed" : ""))}
                    </p>
                  </div>
                </TableCell>
                <TableCell className="hidden md:table-cell">
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{job.resourceClass}</code>
                </TableCell>
                <TableCell className="hidden text-sm text-muted-foreground tabular-nums lg:table-cell">
                  {job.attempts}/{job.maxAttempts}
                </TableCell>
                <TableCell className="hidden text-xs text-muted-foreground sm:table-cell">
                  {job.startedAt ? (
                    <>
                      <span className="block">{formatRelative(job.startedAt)}</span>
                      {elapsed !== undefined && <span className="font-mono tabular-nums">{formatDuration(elapsed)}</span>}
                    </>
                  ) : (
                    "—"
                  )}
                </TableCell>
                <TableCell>
                  {(canCancel || canRetry) && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon-sm" aria-label="Job actions">
                          <MoreHorizontal />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {canRetry && (
                          <DropdownMenuItem onSelect={() => actions.retry.mutate(job)}>
                            <RotateCcw /> Retry
                          </DropdownMenuItem>
                        )}
                        {canCancel && (
                          <DropdownMenuItem variant="destructive" onSelect={() => actions.cancel.mutate(job)}>
                            <Ban /> Cancel project
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </Card>
  )
}
