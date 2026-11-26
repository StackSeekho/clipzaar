"use client"

import Link from "next/link"
import { Clapperboard, EyeOff, MoreHorizontal, Pencil, RotateCcw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Skeleton } from "@/components/ui/skeleton"
import { ProgressBar } from "@/components/common/progress-bar"
import { ScoreBadge } from "@/components/common/score-badge"
import { ClipStatusBadge } from "@/components/common/status-badge"
import { VideoThumbnail } from "@/components/common/video-thumbnail"
import { useClipActions } from "@/lib/api/queries"
import type { Clip } from "@/lib/types"
import { cn } from "@/lib/utils"

interface ClipCardProps {
  clip: Clip
  showProject?: boolean
  selected?: boolean
  onSelectedChange?: (selected: boolean) => void
}

export function ClipCard({ clip, showProject = true, selected, onSelectedChange }: ClipCardProps) {
  const { render, update } = useClipActions()
  const duration = clip.endMs - clip.startMs
  const caption = clip.hook.split(" ").slice(0, 3).join(" ")
  const discarded = clip.status === "discarded"

  return (
    <div className={cn("group relative space-y-2.5", discarded && "opacity-55")}>
      <div className="relative">
        <Link href={`/clips/${clip.id}/edit`} className="block rounded-xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none" aria-label={`Edit ${clip.title}`}>
          <VideoThumbnail
            hue={clip.hue}
            aspect="9:16"
            durationMs={duration}
            previewOnHover
            focusX={35 + (clip.hue % 30)}
            caption={caption}
            className={cn("rounded-xl ring-1 ring-border transition-all group-hover:ring-primary/50", selected && "ring-2 ring-primary")}
            overlay={
              <>
                <div className="absolute top-2 right-2">
                  <ScoreBadge score={clip.score} overlay />
                </div>
                <div className="absolute bottom-2 left-2 rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-medium text-white">#{clip.rank}</div>
                {clip.status === "rendering" && (
                  <div className="absolute inset-x-2 bottom-8">
                    <ProgressBar value={clip.renderProgress ?? 0} animated size="xs" label="Render progress" />
                  </div>
                )}
              </>
            }
          />
        </Link>
        {onSelectedChange && (
          <div className={cn("absolute top-2 left-2 transition-opacity", selected ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100")}>
            <Checkbox
              checked={selected}
              onCheckedChange={(v) => onSelectedChange(v === true)}
              aria-label={`Select ${clip.title}`}
              className="size-5 border-white/70 bg-black/40 backdrop-blur data-[state=checked]:border-primary"
            />
          </div>
        )}
      </div>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <Link href={`/clips/${clip.id}/edit`} className="line-clamp-2 text-sm leading-snug font-medium hover:text-primary">
            {clip.title}
          </Link>
          {showProject && <p className="truncate text-xs text-muted-foreground">{clip.projectName}</p>}
          <ClipStatusBadge status={clip.status} />
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" className="-mr-1 shrink-0" aria-label="Clip actions">
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem asChild>
              <Link href={`/clips/${clip.id}/edit`}>
                <Pencil /> Edit clip
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem disabled={clip.status === "rendering" || discarded} onSelect={() => render.mutate(clip)}>
              <Clapperboard /> {clip.status === "rendered" || clip.status === "exported" ? "Re-render" : "Render"}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {discarded ? (
              <DropdownMenuItem onSelect={() => update.mutate({ id: clip.id, patch: { status: "selected" } })}>
                <RotateCcw /> Restore
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem onSelect={() => update.mutate({ id: clip.id, patch: { status: "discarded" } })}>
                <EyeOff /> Discard
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  )
}

export function ClipCardSkeleton() {
  return (
    <div className="space-y-2.5">
      <Skeleton className="aspect-[9/16] rounded-xl" />
      <Skeleton className="h-4 w-11/12" />
      <Skeleton className="h-3 w-2/3" />
    </div>
  )
}

export function ClipGrid({ children, dense }: { children: React.ReactNode; dense?: boolean }) {
  return (
    <div className={cn("grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 md:grid-cols-4", dense ? "lg:grid-cols-6" : "lg:grid-cols-5 2xl:grid-cols-6")}>{children}</div>
  )
}

export function ClipGridSkeleton({ count = 10, dense }: { count?: number; dense?: boolean }) {
  return (
    <ClipGrid dense={dense}>
      {Array.from({ length: count }, (_, i) => (
        <ClipCardSkeleton key={i} />
      ))}
    </ClipGrid>
  )
}
