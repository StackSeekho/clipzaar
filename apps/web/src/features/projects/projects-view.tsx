"use client"

import Link from "next/link"
import { useMemo, useState } from "react"
import { FolderKanban, LayoutGrid, List, Plus, Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { PageContainer, PageHeader } from "@/components/common/page-header"
import { SourceBadge } from "@/components/common/source-badge"
import { EmptyState, QueryView } from "@/components/common/states"
import { ProjectStatusBadge } from "@/components/common/status-badge"
import { VideoThumbnail } from "@/components/common/video-thumbnail"
import { useProjects } from "@/lib/api/queries"
import { formatBytes, formatDuration, formatRelative } from "@/lib/format"
import type { Project, SourceType } from "@/lib/types"
import { PipelineDots } from "./pipeline-tracker"
import { ProjectCard, ProjectGridSkeleton } from "./project-card"

type StatusFilter = "all" | "active" | "ready" | "failed"

const matchesStatus = (p: Project, f: StatusFilter) =>
  f === "all" ||
  (f === "active" && ["processing", "queued", "live"].includes(p.status)) ||
  (f === "ready" && p.status === "ready") ||
  (f === "failed" && (p.status === "failed" || p.status === "cancelled"))

export function ProjectsView() {
  const q = useProjects()
  const [query, setQuery] = useState("")
  const [status, setStatus] = useState<StatusFilter>("all")
  const [source, setSource] = useState<SourceType | "all">("all")
  const [view, setView] = useState<"grid" | "list">("grid")

  const counts = useMemo(() => {
    const ps = q.data ?? []
    return {
      all: ps.length,
      active: ps.filter((p) => matchesStatus(p, "active")).length,
      ready: ps.filter((p) => matchesStatus(p, "ready")).length,
      failed: ps.filter((p) => matchesStatus(p, "failed")).length,
    }
  }, [q.data])

  return (
    <PageContainer>
      <PageHeader
        title="Projects"
        description="Every source you've imported, with its processing status and clips."
        actions={
          <Button asChild>
            <Link href="/new">
              <Plus /> New project
            </Link>
          </Button>
        }
      />

      <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
        <Tabs value={status} onValueChange={(v) => setStatus(v as StatusFilter)}>
          <TabsList>
            {(["all", "active", "ready", "failed"] as const).map((s) => (
              <TabsTrigger key={s} value={s} className="capitalize">
                {s === "failed" ? "Failed" : s}
                <span className="ml-1 text-xs text-muted-foreground tabular-nums">{counts[s]}</span>
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div className="flex flex-1 gap-2">
          <div className="relative flex-1 lg:max-w-sm lg:ml-auto">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search projects" className="pl-8" aria-label="Search projects" />
          </div>
          <Select value={source} onValueChange={(v) => setSource(v as SourceType | "all")}>
            <SelectTrigger className="w-36" aria-label="Filter by source">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All sources</SelectItem>
              <SelectItem value="youtube">YouTube</SelectItem>
              <SelectItem value="upload">Uploads</SelectItem>
              <SelectItem value="live">Live</SelectItem>
            </SelectContent>
          </Select>
          <ToggleGroup type="single" variant="outline" value={view} onValueChange={(v) => v && setView(v as "grid" | "list")} aria-label="View">
            <ToggleGroupItem value="grid" aria-label="Grid view">
              <LayoutGrid />
            </ToggleGroupItem>
            <ToggleGroupItem value="list" aria-label="List view">
              <List />
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
      </div>

      <QueryView
        query={q}
        loading={<ProjectGridSkeleton />}
        isEmpty={(ps) => ps.length === 0}
        empty={
          <EmptyState
            icon={FolderKanban}
            title="No projects yet"
            description="Import a YouTube video, upload a file or capture a live stream to get started."
            action={
              <Button asChild>
                <Link href="/new">
                  <Plus /> Create your first project
                </Link>
              </Button>
            }
          />
        }
      >
        {(projects) => {
          const filtered = projects.filter(
            (p) => matchesStatus(p, status) && (source === "all" || p.sourceType === source) && p.name.toLowerCase().includes(query.trim().toLowerCase()),
          )
          if (filtered.length === 0)
            return (
              <EmptyState
                icon={Search}
                title="No matching projects"
                description="Try a different search or clear the filters."
                action={
                  <Button variant="outline" onClick={() => { setQuery(""); setStatus("all"); setSource("all") }}>
                    Clear filters
                  </Button>
                }
              />
            )
          return view === "grid" ? (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {filtered.map((p) => (
                <ProjectCard key={p.id} project={p} />
              ))}
            </div>
          ) : (
            <ProjectTable projects={filtered} />
          )
        }}
      </QueryView>
    </PageContainer>
  )
}

function ProjectTable({ projects }: { projects: Project[] }) {
  return (
    <Card className="overflow-hidden p-0">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Project</TableHead>
            <TableHead className="hidden md:table-cell">Pipeline</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="hidden text-right sm:table-cell">Clips</TableHead>
            <TableHead className="hidden text-right lg:table-cell">Size</TableHead>
            <TableHead className="hidden text-right md:table-cell">Created</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {projects.map((p) => (
            <TableRow key={p.id} className="cursor-pointer">
              <TableCell>
                <Link href={`/projects/${p.id}`} className="flex items-center gap-3">
                  <VideoThumbnail hue={p.hue} src={p.posterUrl} className="w-16 shrink-0 rounded" />
                  <span className="min-w-0">
                    <span className="block max-w-[16rem] truncate font-medium">{p.name}</span>
                    <span className="flex items-center gap-2 text-xs text-muted-foreground">
                      <SourceBadge source={p.sourceType} /> {p.durationMs > 0 && <span>{formatDuration(p.durationMs)}</span>}
                    </span>
                  </span>
                </Link>
              </TableCell>
              <TableCell className="hidden md:table-cell">{p.stages.length > 0 ? <PipelineDots stages={p.stages} /> : <span className="text-xs text-muted-foreground">Live capture</span>}</TableCell>
              <TableCell>
                <ProjectStatusBadge status={p.status} />
              </TableCell>
              <TableCell className="hidden text-right tabular-nums sm:table-cell">{p.clipCount}</TableCell>
              <TableCell className="hidden text-right text-muted-foreground tabular-nums lg:table-cell">{formatBytes(p.storageBytes)}</TableCell>
              <TableCell className="hidden text-right text-muted-foreground md:table-cell">{formatRelative(p.createdAt)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  )
}
