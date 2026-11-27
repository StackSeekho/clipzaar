"use client"

import Link from "next/link"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useMemo, useState } from "react"
import { toast } from "sonner"
import { Clapperboard, Download, EyeOff, Search, SlidersHorizontal, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Slider } from "@/components/ui/slider"
import { PageContainer, PageHeader } from "@/components/common/page-header"
import { EmptyState, QueryView } from "@/components/common/states"
import { useClipActions, useClips, useProjects } from "@/lib/api/queries"
import { PREVIEW_FEATURES } from "@/lib/api/client"
import type { Clip, ClipStatus } from "@/lib/types"
import { ClipCard, ClipGrid, ClipGridSkeleton } from "./clip-card"
import { LiveClipsSection } from "./live-clips-section"

type Sort = "score" | "recent" | "duration"
type StatusFilter = "all" | "rendered" | "pending" | "discarded"

const statusMatch = (s: ClipStatus, f: StatusFilter) =>
  f === "all" ? s !== "discarded" : f === "rendered" ? s === "rendered" || s === "exported" : f === "pending" ? s === "selected" || s === "rendering" : s === "discarded"

export function ClipsGallery() {
  const router = useRouter()
  const pathname = usePathname()
  const params = useSearchParams()
  const projectId = params.get("project") ?? "all"
  const clips = useClips()
  const projects = useProjects()
  const { render, update } = useClipActions()

  const [search, setSearch] = useState("")
  const [status, setStatus] = useState<StatusFilter>("all")
  const [sort, setSort] = useState<Sort>("score")
  const [minScore, setMinScore] = useState(0)
  const [selected, setSelected] = useState<Set<string>>(new Set())

  const setProject = (v: string) => {
    const next = new URLSearchParams(params)
    if (v === "all") next.delete("project")
    else next.set("project", v)
    router.replace(`${pathname}${next.size ? `?${next}` : ""}`, { scroll: false })
  }

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase()
    const list = (clips.data ?? []).filter(
      (c) =>
        (projectId === "all" || c.projectId === projectId) &&
        statusMatch(c.status, status) &&
        c.score >= minScore &&
        (!term || c.title.toLowerCase().includes(term) || c.hook.toLowerCase().includes(term)),
    )
    const sorters: Record<Sort, (a: Clip, b: Clip) => number> = {
      score: (a, b) => b.score - a.score,
      recent: (a, b) => b.createdAt - a.createdAt,
      duration: (a, b) => a.endMs - a.startMs - (b.endMs - b.startMs),
    }
    return [...list].sort(sorters[sort])
  }, [clips.data, projectId, status, minScore, search, sort])

  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  const selectedClips = (clips.data ?? []).filter((c) => selected.has(c.id))
  const filtersActive = search || status !== "all" || minScore > 0 || projectId !== "all"
  const projectOptions = (projects.data ?? []).filter((p) => p.clipCount > 0)

  return (
    <PageContainer>
      <PageHeader title="Clips" description="AI-ranked moments from all your projects. Hover to preview, click to edit." />
      <LiveClipsSection />

      <div className="flex flex-col gap-2 md:flex-row">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input placeholder="Search titles and hooks" value={search} onChange={(e) => setSearch(e.target.value)} className="pl-8" aria-label="Search clips" />
        </div>
        <div className="flex flex-wrap gap-2">
          <Select value={projectId} onValueChange={setProject}>
            <SelectTrigger className="w-full sm:w-56" aria-label="Filter by project">
              <SelectValue placeholder="All projects" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All projects</SelectItem>
              {projectOptions.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={status} onValueChange={(v) => setStatus(v as StatusFilter)}>
            <SelectTrigger className="w-36" aria-label="Filter by status">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All clips</SelectItem>
              <SelectItem value="rendered">Rendered</SelectItem>
              <SelectItem value="pending">Not rendered</SelectItem>
              <SelectItem value="discarded">Discarded</SelectItem>
            </SelectContent>
          </Select>
          <Select value={sort} onValueChange={(v) => setSort(v as Sort)}>
            <SelectTrigger className="w-36" aria-label="Sort clips">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="score">Highest score</SelectItem>
              <SelectItem value="recent">Newest</SelectItem>
              <SelectItem value="duration">Shortest</SelectItem>
            </SelectContent>
          </Select>
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="outline" aria-label="More filters">
                <SlidersHorizontal /> {minScore > 0 ? `Score ≥ ${minScore}` : "Score"}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-64 space-y-3">
              <div className="flex justify-between text-sm">
                <span className="font-medium">Minimum score</span>
                <span className="tabular-nums">{minScore}</span>
              </div>
              <Slider min={0} max={95} step={5} value={[minScore]} onValueChange={([v]) => setMinScore(v)} aria-label="Minimum score" />
            </PopoverContent>
          </Popover>
          {filtersActive && (
            <Button
              variant="ghost"
              onClick={() => {
                setSearch("")
                setStatus("all")
                setMinScore(0)
                setProject("all")
              }}
            >
              <X /> Reset
            </Button>
          )}
        </div>
      </div>

      {selected.size > 0 && (
        <div className="sticky top-16 z-10 flex flex-wrap items-center gap-2 rounded-xl border border-primary/30 bg-card/95 p-2 pl-4 shadow-lg backdrop-blur">
          <span className="text-sm font-medium">{selected.size} selected</span>
          <div className="ml-auto flex flex-wrap gap-2">
            <Button
              size="sm"
              onClick={() => {
                selectedClips.filter((c) => c.status !== "rendering").forEach((c) => render.mutate(c))
                setSelected(new Set())
              }}
            >
              <Clapperboard /> Render
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                toast.success(`Exported ${selectedClips.length} clips`, { description: "Saved to ~/Movies/ClipForge" })
                setSelected(new Set())
              }}
            >
              <Download /> Export
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                selectedClips.forEach((c) => update.mutate({ id: c.id, patch: { status: "discarded" } }))
                setSelected(new Set())
              }}
            >
              <EyeOff /> Discard
            </Button>
            <Button size="icon-sm" variant="ghost" aria-label="Clear selection" onClick={() => setSelected(new Set())}>
              <X />
            </Button>
          </div>
        </div>
      )}

      <QueryView
        query={clips}
        loading={<ClipGridSkeleton count={12} />}
        isEmpty={(c) => c.length === 0}
        empty={
          <EmptyState
            icon={Clapperboard}
            title="No clips yet"
            description={PREVIEW_FEATURES.clips ? "AI clip detection arrives in a later phase. Your uploaded videos are imported and analyzed — clips will appear here once scoring is available." : "Clips show up here once a project finishes processing."}
            action={
              <Button asChild>
                <Link href="/new">Create a project</Link>
              </Button>
            }
          />
        }
      >
        {() =>
          filtered.length === 0 ? (
            <EmptyState icon={Search} title="No clips match these filters" description="Lower the minimum score or clear the search." />
          ) : (
            <>
              <p className="text-sm text-muted-foreground">{filtered.length} clips</p>
              <ClipGrid>
                {filtered.map((c) => (
                  <ClipCard key={c.id} clip={c} showProject={projectId === "all"} selected={selected.has(c.id)} onSelectedChange={(on) => toggle(c.id, on)} />
                ))}
              </ClipGrid>
            </>
          )
        }
      </QueryView>
    </PageContainer>
  )
}
