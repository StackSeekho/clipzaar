"use client"

import Link from "next/link"
import { Download, Film, Radio } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { ProgressBar } from "@/components/common/progress-bar"
import { ScoreBadge } from "@/components/common/score-badge"
import { isMockMode } from "@/lib/api/client"
import { useLiveClips } from "@/lib/api/queries"
import { formatRelative } from "@/lib/format"

/** Clips found or marked on live recordings (Phase 4B, real backend). */
export function LiveClipsSection() {
  const q = useLiveClips(["rendered", "rendering", "candidate"], !isMockMode)
  const clips = q.data ?? []
  if (isMockMode || !clips.length) return null
  const rendered = clips.filter((c) => c.status !== "candidate")
  const waiting = clips.length - rendered.length
  return (
    <section className="space-y-3" aria-labelledby="live-clips">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="live-clips" className="flex items-center gap-2 font-heading text-base font-semibold">
          <Radio className="size-4 text-destructive" /> From live streams
        </h2>
        {waiting > 0 && <p className="text-sm text-muted-foreground">{waiting} more suggestion{waiting === 1 ? "" : "s"} waiting to be rendered on their recordings</p>}
      </div>
      {rendered.length === 0 ? (
        <Card className="p-4 text-sm text-muted-foreground">Live suggestions appear here once rendered. Open a recording to render them.</Card>
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-6">
          {rendered.map((c) => (
            <Card key={c.id} className="gap-0 overflow-hidden p-0">
              <a href={c.fileUrl ?? undefined} target="_blank" rel="noreferrer" className="relative block aspect-[9/16] bg-muted" aria-label={`Open ${c.title}`}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {c.thumbnailUrl ? <img src={c.thumbnailUrl} alt="" className="size-full object-cover" /> : <Film className="absolute inset-0 m-auto size-6 text-muted-foreground" />}
                <span className="absolute top-2 left-2">{c.origin === "live_ai" ? <ScoreBadge score={c.score} overlay /> : <Badge className="bg-black/65 text-white">Marked</Badge>}</span>
                <span className="absolute right-2 bottom-2 rounded bg-black/65 px-1.5 py-0.5 font-mono text-[11px] text-white">{Math.round(c.durationMs / 1000)}s</span>
              </a>
              <div className="space-y-1.5 p-2.5">
                <p className="line-clamp-2 text-sm leading-snug font-medium">{c.title}</p>
                {c.status === "rendering" ? (
                  <ProgressBar value={c.renderProgress ?? 0.05} animated label={`Rendering ${c.title}`} />
                ) : (
                  <div className="flex items-center justify-between gap-1">
                    <Link href={`/recordings/${c.recordingId}`} className="truncate text-xs text-muted-foreground hover:underline">
                      {c.recordingTitle ?? "Recording"} · {formatRelative(c.renderedAt ?? c.createdAt)}
                    </Link>
                    {c.fileUrl && (
                      <Button size="icon-sm" variant="ghost" asChild>
                        <a href={c.fileUrl} download aria-label={`Download ${c.title}`}>
                          <Download />
                        </a>
                      </Button>
                    )}
                  </div>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}
    </section>
  )
}
