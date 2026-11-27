"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { useState } from "react"
import { useMutation } from "@tanstack/react-query"
import {
  AlertTriangle,
  Ban,
  CalendarDays,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  HardDrive,
  ListOrdered,
  Loader2,
  Lock,
  MonitorPlay,
  Radio,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  WifiOff,
  X,
} from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { VideoThumbnail } from "@/components/common/video-thumbnail"
import { api, isMockMode, parseYouTubeUrl, type ApiError } from "@/lib/api/client"
import { useCreateProject } from "@/lib/api/queries"
import { DEFAULT_CLIP_SETTINGS } from "@/lib/mock/db"
import { formatBytes, formatDuration } from "@/lib/format"
import type { ClipSettings, YouTubeInspectResult } from "@/lib/types"
import { ClipSettingsPanel } from "./clip-settings-panel"
import { ImportLayout, QuotaEstimate, WhatHappensNext } from "./import-layout"

const EXAMPLES = isMockMode
  ? [
      { label: "Podcast episode", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
      { label: "Recorded livestream", url: "https://youtu.be/stream-q4-recap" },
      { label: "Currently live", url: "https://www.youtube.com/live/launch-day" },
      { label: "Private video", url: "https://www.youtube.com/watch?v=private-123" },
    ]
  : [
      { label: "Oldest video on YouTube (2005)", url: "https://www.youtube.com/watch?v=jNQXAC9IVRw" },
      { label: "Big Buck Bunny · 1080p", url: "https://www.youtube.com/watch?v=YE7VzlLtp-4" },
      { label: "Recorded livestream", url: "https://www.youtube.com/watch?v=Bx4Op9olxlg" },
    ]

/** Plain-language titles for the backend's error codes (docs/api.md). */
const ERROR_TITLES: Record<string, { title: string; icon: React.ElementType }> = {
  VIDEO_PRIVATE: { title: "This video is private", icon: Lock },
  VIDEO_RESTRICTED: { title: "This video is restricted", icon: Lock },
  AGE_RESTRICTED: { title: "This video is age-restricted", icon: ShieldAlert },
  GEO_RESTRICTED: { title: "Not available in your region", icon: Ban },
  DRM_PROTECTED: { title: "This video is DRM-protected", icon: ShieldAlert },
  VIDEO_UNAVAILABLE: { title: "Video unavailable", icon: Ban },
  NETWORK_ERROR: { title: "Couldn't reach YouTube", icon: WifiOff },
  RATE_LIMITED: { title: "YouTube is rate-limiting requests", icon: Clock },
  YOUTUBE_BOT_CHECK: { title: "YouTube wants a sign-in check", icon: ShieldAlert },
  SOURCE_UPCOMING: { title: "This stream hasn't started yet", icon: Radio },
  SOURCE_PROCESSING: { title: "YouTube is still processing this stream", icon: Clock },
  MEDIA_TOO_LONG: { title: "This video is too long", icon: Clock },
  FORMAT_UNAVAILABLE: { title: "No downloadable format", icon: Ban },
  INVALID_URL: { title: "That link doesn't look right", icon: AlertTriangle },
  NOT_A_VIDEO_URL: { title: "That's not a single video", icon: AlertTriangle },
  UNSUPPORTED_SOURCE_HOST: { title: "Only YouTube links are supported here", icon: AlertTriangle },
  BACKEND_UNAVAILABLE: { title: "The ClipForge backend isn't running", icon: WifiOff },
}

function errorTitle(code?: string) {
  return ERROR_TITLES[code ?? ""] ?? { title: "Couldn't import this video", icon: AlertTriangle }
}

export function YouTubeImport() {
  const router = useRouter()
  const [url, setUrl] = useState("")
  const [touched, setTouched] = useState(false)
  const [name, setName] = useState("")
  const [settings, setSettings] = useState<ClipSettings>(DEFAULT_CLIP_SETTINGS)
  const inspect = useMutation({
    mutationFn: (u: string) => api.inspectYouTube(u),
    onSuccess: (r) => setName(r.title),
  })
  const create = useCreateProject()

  const localValid = parseYouTubeUrl(url) !== null || /^[\w-]{11}$/.test(url.trim())
  const showLocalError = touched && url.length > 0 && !localValid
  const result = inspect.data
  const liveNow = result?.liveStatus === "is_live"
  const eligible = result ? result.eligible !== false && !liveNow && result.liveStatus !== "is_upcoming" : false

  function run(u: string) {
    create.reset()
    inspect.mutate(u)
  }

  function onInspect(e?: React.FormEvent) {
    e?.preventDefault()
    setTouched(true)
    if (localValid) run(url)
  }

  function onCreate() {
    if (!result) return
    create.mutate(
      {
        sourceType: "youtube",
        name: name.trim() || result.title,
        sourceUrl: result.url,
        channel: result.channel ?? undefined,
        durationMs: result.durationMs ?? 0,
        hue: result.hue,
        settings,
      },
      { onSuccess: (p) => router.push(`/projects/${p.id}`) },
    )
  }

  const minutes = result?.durationMs ? Math.ceil(result.durationMs / 60000) : 0
  const err = inspect.error as ApiError | null
  const createErr = create.error as ApiError | null

  return (
    <ImportLayout
      title="Import from YouTube"
      description="Paste a link to any public video or recorded livestream. ClipForge checks it first, then downloads it with yt-dlp and processes it on this Mac."
      icon={MonitorPlay}
      aside={
        <>
          <QuotaEstimate amount={minutes} />
          <WhatHappensNext />
          <p className="px-1 text-xs text-muted-foreground">
            Only publicly accessible videos can be imported. ClipForge never signs in to YouTube or bypasses private, members-only, age-restricted or DRM-protected content. Make sure you have the
            rights to clip what you import.
          </p>
        </>
      }
    >
      <Card>
        <CardHeader>
          <CardTitle>Video link</CardTitle>
          <CardDescription>youtube.com/watch, youtu.be, /shorts/, /live/ and /embed/ links — or just the 11-character video ID.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <form onSubmit={onInspect} className="flex flex-col gap-2 sm:flex-row">
            <Field className="flex-1" data-invalid={showLocalError || undefined}>
              <FieldLabel htmlFor="yt-url" className="sr-only">
                YouTube URL
              </FieldLabel>
              <div className="relative">
                <MonitorPlay className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id="yt-url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  onBlur={() => setTouched(true)}
                  placeholder="https://www.youtube.com/watch?v=…"
                  className="h-10 pl-9"
                  aria-invalid={showLocalError}
                  autoComplete="off"
                  inputMode="url"
                />
                {url && (
                  <button
                    type="button"
                    onClick={() => {
                      setUrl("")
                      inspect.reset()
                    }}
                    className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground"
                    aria-label="Clear URL"
                  >
                    <X className="size-4" />
                  </button>
                )}
              </div>
              {showLocalError && <FieldDescription className="text-destructive">Enter a YouTube video link (youtube.com or youtu.be).</FieldDescription>}
            </Field>
            <Button type="submit" size="lg" className="h-10" disabled={inspect.isPending || !url}>
              {inspect.isPending ? <Loader2 className="animate-spin" /> : <Search />}
              Check video
            </Button>
          </form>
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            Try:
            {EXAMPLES.map((ex) => (
              <button
                key={ex.label}
                type="button"
                onClick={() => {
                  setUrl(ex.url)
                  setTouched(true)
                  run(ex.url)
                }}
                className="rounded-full border px-2 py-0.5 transition-colors hover:border-primary/40 hover:text-foreground"
              >
                {ex.label}
              </button>
            ))}
          </div>

          {inspect.isPending && <InspectSkeleton />}

          {inspect.isError && err && <ErrorAlert error={err} onRetry={() => run(url)} />}

          {result && !inspect.isPending && <InspectPreview result={result} />}
        </CardContent>
      </Card>

      {result && !inspect.isPending && liveNow && (
        <Alert className="border-warning/40 bg-warning/5">
          <Radio className="text-warning" />
          <AlertTitle>This stream is live right now</AlertTitle>
          <AlertDescription className="space-y-3">
            <p>A stream that&apos;s still broadcasting can&apos;t be imported as a file yet. Import it here after it ends, or capture it live.</p>
            <Button size="sm" asChild>
              <Link href={`/new/live?url=${encodeURIComponent(result.url)}`}>
                <Radio /> Capture live instead
              </Link>
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {result && !inspect.isPending && !liveNow && result.eligible === false && result.ineligible && (
        <ErrorAlert error={{ code: result.ineligible.code, message: result.ineligible.message, retryable: false } as ApiError} />
      )}

      {result && !inspect.isPending && result.duplicateOf && (
        <Alert>
          <Copy />
          <AlertTitle>You&apos;ve imported this video before</AlertTitle>
          <AlertDescription>
            It&apos;s already in{" "}
            <Link href={`/projects/${result.duplicateOf.project_id}`} className="underline">
              {result.duplicateOf.name}
            </Link>
            . You can still import it again as a new project.
          </AlertDescription>
        </Alert>
      )}

      {result && !inspect.isPending && eligible && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>Project</CardTitle>
            </CardHeader>
            <CardContent>
              <Field>
                <FieldLabel htmlFor="name">Project name</FieldLabel>
                <Input id="name" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
              </Field>
            </CardContent>
          </Card>
          <ClipSettingsPanel value={settings} onChange={setSettings} />
          {create.isError && createErr && <ErrorAlert error={createErr} onRetry={createErr.retryable ? onCreate : undefined} />}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" asChild>
              <Link href="/new">Cancel</Link>
            </Button>
            <Button size="lg" onClick={onCreate} disabled={create.isPending}>
              {create.isPending ? <Loader2 className="animate-spin" /> : <Sparkles />}
              Import &amp; process
            </Button>
          </div>
        </>
      )}
    </ImportLayout>
  )
}

function ErrorAlert({ error, onRetry }: { error: Pick<ApiError, "code" | "message" | "retryable">; onRetry?: () => void }) {
  const { title, icon: Icon } = errorTitle(error.code)
  return (
    <Alert variant="destructive">
      <Icon />
      <AlertTitle>{error.code === "QUOTA_EXCEEDED" ? "Daily limit reached" : title}</AlertTitle>
      <AlertDescription className="space-y-2">
        <p>{error.message}</p>
        <div className="flex flex-wrap items-center gap-2">
          <code className="rounded bg-destructive/10 px-1.5 py-0.5 font-mono text-[11px]">{error.code}</code>
          {error.retryable && onRetry && (
            <Button size="sm" variant="outline" onClick={onRetry}>
              <RefreshCw /> Try again
            </Button>
          )}
        </div>
      </AlertDescription>
    </Alert>
  )
}

function InspectSkeleton() {
  return (
    <div className="space-y-2" aria-busy>
      <div className="flex flex-col gap-4 rounded-xl border p-3 sm:flex-row">
        <Skeleton className="aspect-video w-full rounded-lg sm:w-56" />
        <div className="flex-1 space-y-3 py-1">
          <Skeleton className="h-5 w-3/4" />
          <Skeleton className="h-4 w-1/3" />
          <div className="flex gap-2">
            <Skeleton className="h-5 w-16" />
            <Skeleton className="h-5 w-20" />
          </div>
        </div>
      </div>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="size-3 animate-spin" /> Asking YouTube about this video…
      </p>
    </div>
  )
}

function InspectPreview({ result }: { result: YouTubeInspectResult }) {
  const live = result.liveStatus
  return (
    <div className="@container space-y-3 rounded-xl border bg-muted/30 p-3">
      <div className="flex flex-col gap-4 @lg:flex-row">
        <VideoThumbnail
          hue={result.hue}
          src={result.thumbnailUrl}
          alt={`Thumbnail for ${result.title}`}
          durationMs={live === "is_live" || !result.durationMs ? undefined : result.durationMs}
          className="w-full shrink-0 @lg:w-56"
        />
        <div className="min-w-0 flex-1 space-y-2 py-1">
          <h3 className="leading-snug font-medium">{result.title}</h3>
          {result.channel && (
            <p className="text-sm text-muted-foreground">
              {result.channelUrl ? (
                <a href={result.channelUrl} target="_blank" rel="noreferrer noopener" className="hover:text-foreground hover:underline">
                  {result.channel}
                </a>
              ) : (
                result.channel
              )}
            </p>
          )}
          <div className="flex flex-wrap gap-1.5">
            {live === "was_live" && (
              <Badge variant="secondary" className="bg-info/15 text-info">
                <Radio /> Recorded livestream
              </Badge>
            )}
            {live === "is_live" && (
              <Badge className="bg-destructive text-white">
                <Radio /> Live now
              </Badge>
            )}
            {live === "is_upcoming" && <Badge variant="secondary">Upcoming</Badge>}
            {result.durationMs ? (
              <Badge variant="outline">
                <Clock /> {formatDuration(result.durationMs)}
              </Badge>
            ) : null}
            {result.uploadDate && (
              <Badge variant="outline">
                <CalendarDays /> {result.uploadDate}
              </Badge>
            )}
            {typeof result.viewCount === "number" && (
              <Badge variant="outline">
                <Eye /> {new Intl.NumberFormat("en", { notation: "compact" }).format(result.viewCount)} views
              </Badge>
            )}
            {result.chapters > 0 && (
              <Badge variant="outline">
                <ListOrdered /> {result.chapters} chapters
              </Badge>
            )}
            {result.availability === "unlisted" && <Badge variant="outline">Unlisted</Badge>}
          </div>
        </div>
      </div>
      {(result.formatLabel || result.estimatedBytes) && result.eligible !== false && live !== "is_live" && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t pt-3 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <HardDrive className="size-3.5" /> Will download {result.formatLabel ?? "best quality"}
            {result.estimatedBytes ? ` · about ${formatBytes(result.estimatedBytes)}` : ""}
          </span>
          <a href={result.url} target="_blank" rel="noreferrer noopener" className="flex items-center gap-1 hover:text-foreground">
            <ExternalLink className="size-3" /> Open on YouTube
          </a>
        </p>
      )}
      {result.warnings
        ?.filter((w) => !w.startsWith("RECORDED_LIVESTREAM"))
        .map((w) => (
          <p key={w} className="text-xs text-warning">
            {w.split(": ").slice(1).join(": ") || w}
          </p>
        ))}
    </div>
  )
}
