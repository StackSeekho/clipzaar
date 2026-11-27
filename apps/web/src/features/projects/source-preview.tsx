"use client"

import { useRef, useState } from "react"
import { AudioLines, Film, Gauge, HardDrive, Loader2, RotateCw, Sun, Timer } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { EmptyState } from "@/components/common/states"
import { formatBytes, formatDuration, formatTimecode } from "@/lib/format"
import type { Project } from "@/lib/types"
import { cn } from "@/lib/utils"

/** Source video player + thumbnail strip from the backend's thumbnail job. */
export function SourcePreview({ project }: { project: Project }) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [active, setActive] = useState<string | null>(null)
  const thumbs = project.thumbnails ?? []
  const vertical = (project.height ?? 0) > (project.width ?? 0)

  if (!project.sourceVideoUrl && project.posterUrl && project.status !== "failed") {
    const msg = project.job?.message
    return (
      <Card className="gap-0 overflow-hidden p-0">
        <div className="relative aspect-video bg-black">
          {/* eslint-disable-next-line @next/next/no-img-element -- local API media */}
          <img src={project.posterUrl} alt="" className="size-full object-cover opacity-50" />
          <div className="absolute inset-0 grid place-items-center p-6 text-center">
            <div className="space-y-2">
              <Loader2 className="mx-auto size-6 animate-spin text-white" />
              <p className="text-sm font-medium text-white">{project.sourceType === "youtube" ? "Downloading from YouTube…" : "Preparing preview…"}</p>
              {msg && <p className="text-xs text-white/80">{msg}</p>}
            </div>
          </div>
        </div>
      </Card>
    )
  }

  if (!project.sourceVideoUrl) {
    return (
      <EmptyState
        compact
        icon={Film}
        title={project.status === "failed" ? "No preview" : "Preparing preview…"}
        description={project.status === "failed" ? "The source couldn't be imported." : "The player and thumbnails appear once the file is imported and analyzed."}
      />
    )
  }

  return (
    <Card className="gap-0 overflow-hidden p-0">
      <div className={cn("bg-black", vertical && "flex justify-center")}>
        <video
          ref={videoRef}
          src={project.sourceVideoUrl}
          poster={project.posterUrl ?? undefined}
          controls
          preload="metadata"
          playsInline
          className={cn("block bg-black", vertical ? "max-h-[520px] w-auto" : "aspect-video w-full")}
          aria-label={`Source video: ${project.name}`}
        />
      </div>
      {thumbs.length > 0 ? (
        <div className="space-y-2 p-4">
          <p className="text-xs font-medium text-muted-foreground">Thumbnails · click to jump</p>
          <div className={cn("grid gap-2", vertical ? "grid-cols-4 sm:grid-cols-8" : "grid-cols-4")}>
            {thumbs.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setActive(t.id)
                  if (videoRef.current && t.tMs !== null) {
                    videoRef.current.currentTime = t.tMs / 1000
                    void videoRef.current.play().catch(() => {})
                  }
                }}
                className={cn("group relative overflow-hidden rounded-md ring-1 ring-border transition hover:ring-primary", active === t.id && "ring-2 ring-primary")}
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- local API media */}
                <img src={t.url} alt={`Frame at ${formatTimecode(t.tMs ?? 0)}`} loading="lazy" className={cn("w-full object-cover", vertical ? "aspect-[9/16]" : "aspect-video")} />
                <span className="absolute right-1 bottom-1 rounded bg-black/70 px-1 font-mono text-[10px] text-white tabular-nums">{formatDuration(t.tMs ?? 0)}</span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <p className="p-4 text-xs text-muted-foreground">Thumbnails are being generated…</p>
      )}
    </Card>
  )
}

/** Full ffprobe metadata: video, audio and container details. */
export function MediaDetails({ project }: { project: Project }) {
  const m = project.media
  if (!m) return null
  const v = m.video
  const rows: { icon: React.ElementType; label: string; value: React.ReactNode }[] = [
    { icon: Film, label: "Video", value: `${v.codec.toUpperCase()}${v.profile ? ` · ${v.profile}` : ""}${v.pixFmt ? ` · ${v.pixFmt}` : ""}` },
    { icon: Gauge, label: "Frame rate", value: `${Math.round(v.fps * 1000) / 1000} fps${v.vfr ? " (variable)" : ""}` },
    { icon: Timer, label: "Duration", value: formatDuration(m.durationMs) },
    { icon: HardDrive, label: "Container", value: `${m.container.split(",")[0]} · ${formatBytes(m.sizeBytes)}${m.bitRate ? ` · ${(m.bitRate / 1e6).toFixed(1)} Mbps` : ""}` },
  ]
  if (v.rotation) rows.push({ icon: RotateCw, label: "Rotation", value: `${v.rotation}° (coded ${v.codedWidth}×${v.codedHeight})` })
  if (v.hdr) rows.push({ icon: Sun, label: "Dynamic range", value: `HDR (${v.colorTransfer})` })

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">Media details</CardTitle>
        <CardDescription>Extracted with ffprobe</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {rows.map((r) => (
          <div key={r.label} className="flex items-start justify-between gap-3">
            <span className="flex shrink-0 items-center gap-2 text-muted-foreground">
              <r.icon className="size-3.5" /> {r.label}
            </span>
            <span className="text-right font-medium break-words">{r.value}</span>
          </div>
        ))}
        <div className="space-y-2 border-t pt-3">
          <span className="flex items-center gap-2 text-muted-foreground">
            <AudioLines className="size-3.5" /> Audio
          </span>
          {m.audio.length === 0 ? (
            <Badge variant="outline" className="border-warning/40 text-warning">
              No audio track
            </Badge>
          ) : (
            m.audio.map((a, i) => (
              <p key={a.index} className="text-xs">
                <span className="font-medium">Track {i + 1}:</span> {a.codec.toUpperCase()} · {a.channels} ch{a.channelLayout ? ` (${a.channelLayout})` : ""} · {(a.sampleRate / 1000).toFixed(1)} kHz
                {a.language && a.language !== "und" ? ` · ${a.language}` : ""}
              </p>
            ))
          )}
        </div>
      </CardContent>
    </Card>
  )
}
