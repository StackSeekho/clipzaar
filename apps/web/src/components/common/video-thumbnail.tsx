"use client"

import { Film, Play } from "lucide-react"
import { useRef, useState } from "react"
import { formatDuration } from "@/lib/format"
import type { AspectPreset } from "@/lib/types"
import { cn } from "@/lib/utils"

export const SAMPLE_VIDEO = "/mock/sample.mp4"

interface VideoThumbnailProps {
  hue: number
  /** Real poster/thumbnail image; falls back to the generated gradient frame. */
  src?: string | null
  alt?: string
  aspect?: AspectPreset
  durationMs?: number
  /** Play the sample video on hover (clip previews). */
  previewOnHover?: boolean
  /** Horizontal focus for vertical crops, 0..100. */
  focusX?: number
  overlay?: React.ReactNode
  caption?: string
  className?: string
  rounded?: boolean
}

const aspectClass: Record<AspectPreset, string> = {
  "9:16": "aspect-[9/16]",
  "1:1": "aspect-square",
  "16:9": "aspect-video",
}

/**
 * Generated thumbnail: a seeded gradient "frame" with a subject silhouette.
 * Real thumbnails replace the gradient with a JPG from /api/media in Phase 2.
 */
export function VideoThumbnail({
  hue,
  src,
  alt = "",
  aspect = "16:9",
  durationMs,
  previewOnHover,
  focusX = 50,
  overlay,
  caption,
  className,
  rounded = true,
}: VideoThumbnailProps) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [playing, setPlaying] = useState(false)

  const bg = `radial-gradient(120% 90% at 30% 20%, oklch(0.62 0.19 ${hue}) 0%, transparent 55%),
    radial-gradient(90% 80% at 85% 85%, oklch(0.55 0.2 ${(hue + 60) % 360}) 0%, transparent 60%),
    linear-gradient(160deg, oklch(0.3 0.08 ${hue}) 0%, oklch(0.16 0.04 ${(hue + 30) % 360}) 100%)`

  return (
    <div
      className={cn("group/thumb relative isolate overflow-hidden bg-muted", aspectClass[aspect], rounded && "rounded-lg", className)}
      style={{ backgroundImage: bg }}
      onMouseEnter={() => {
        if (!previewOnHover || !videoRef.current) return
        videoRef.current.currentTime = 0
        void videoRef.current.play().then(() => setPlaying(true)).catch(() => {})
      }}
      onMouseLeave={() => {
        if (!previewOnHover || !videoRef.current) return
        videoRef.current.pause()
        setPlaying(false)
      }}
    >
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element -- local API media, not optimisable by next/image
        <img src={src} alt={alt} loading="lazy" decoding="async" className="absolute inset-0 size-full object-cover" style={{ objectPosition: `${focusX}% 50%` }} />
      ) : (
        <>
          {/* subject silhouette */}
          <div aria-hidden className="absolute bottom-0 h-[62%] w-[46%] -translate-x-1/2 rounded-t-full bg-black/25 blur-[1px]" style={{ left: `${focusX}%` }}>
            <div className="absolute -top-[34%] left-1/2 size-[46%] -translate-x-1/2 rounded-full bg-black/25" />
          </div>
          <div aria-hidden className="absolute inset-0 bg-grid opacity-40 mix-blend-overlay" />
        </>
      )}

      {previewOnHover && (
        <video
          ref={videoRef}
          src={SAMPLE_VIDEO}
          muted
          loop
          playsInline
          preload="none"
          className={cn("absolute inset-0 size-full object-cover transition-opacity duration-300", playing ? "opacity-90" : "opacity-0")}
          style={{ objectPosition: `${focusX}% 50%` }}
        />
      )}

      {caption && (
        <div className="absolute inset-x-3 bottom-[18%] text-center">
          <span className="rounded-md bg-black/55 px-1.5 py-0.5 text-[11px] font-extrabold tracking-tight text-white uppercase shadow-sm [text-shadow:0_1px_2px_rgb(0_0_0/60%)] sm:text-xs">
            {caption}
          </span>
        </div>
      )}

      {!overlay && !previewOnHover && !src && (
        <div className="absolute inset-0 grid place-items-center text-white/70">
          <Film className="size-6" />
        </div>
      )}

      {previewOnHover && !playing && (
        <div className="absolute inset-0 grid place-items-center opacity-0 transition-opacity group-hover/thumb:opacity-100">
          <div className="grid size-10 place-items-center rounded-full bg-black/50 text-white backdrop-blur">
            <Play className="size-4 fill-current" />
          </div>
        </div>
      )}

      {overlay}

      {durationMs !== undefined && (
        <span className="absolute right-2 bottom-2 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] font-medium text-white tabular-nums">
          {formatDuration(durationMs)}
        </span>
      )}
    </div>
  )
}
