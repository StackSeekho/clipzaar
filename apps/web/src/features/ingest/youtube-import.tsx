"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { useState } from "react"
import { useMutation } from "@tanstack/react-query"
import { AlertTriangle, CalendarDays, Clock, ListOrdered, Loader2, MonitorPlay, Radio, Search, Sparkles, X } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { VideoThumbnail } from "@/components/common/video-thumbnail"
import { api, parseYouTubeUrl, PREVIEW_FEATURES, type ApiError } from "@/lib/api/client"
import { PreviewNotice } from "@/components/common/preview-notice"
import { useCreateProject } from "@/lib/api/queries"
import { DEFAULT_CLIP_SETTINGS } from "@/lib/mock/db"
import { formatDuration } from "@/lib/format"
import type { ClipSettings, YouTubeInspectResult } from "@/lib/types"
import { ClipSettingsPanel } from "./clip-settings-panel"
import { ImportLayout, QuotaEstimate, WhatHappensNext } from "./import-layout"

const EXAMPLES = [
  { label: "Podcast episode", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
  { label: "Recorded livestream", url: "https://youtu.be/stream-q4-recap" },
  { label: "Currently live", url: "https://www.youtube.com/live/launch-day" },
  { label: "Private video", url: "https://www.youtube.com/watch?v=private-123" },
]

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

  const localValid = parseYouTubeUrl(url) !== null
  const showLocalError = touched && url.length > 0 && !localValid
  const result = inspect.data
  const blocked = result?.liveStatus === "is_live" || result?.liveStatus === "is_upcoming"

  function onInspect(e?: React.FormEvent) {
    e?.preventDefault()
    setTouched(true)
    if (!localValid) return
    create.reset()
    inspect.mutate(url)
  }

  function onCreate() {
    if (!result) return
    create.mutate(
      {
        sourceType: "youtube",
        name: name.trim() || result.title,
        sourceUrl: result.url,
        channel: result.channel,
        durationMs: result.durationMs,
        hue: result.hue,
        settings,
      },
      { onSuccess: (p) => router.push(`/projects/${p.id}`) },
    )
  }

  const minutes = result ? Math.ceil(result.durationMs / 60000) : 0

  return (
    <ImportLayout
      title="Import from YouTube"
      description="Paste a link to any public video or recorded livestream. ClipForge downloads it with yt-dlp and processes it locally."
      icon={MonitorPlay}
      aside={
        <>
          <QuotaEstimate amount={minutes} />
          <WhatHappensNext />
        </>
      }
    >
      {PREVIEW_FEATURES.youtube && (
        <PreviewNotice title="YouTube import is a preview">
          Downloading with yt-dlp arrives in a later phase. You can try link inspection here (mock data), but projects can only be created from <Link href="/new/upload" className="underline">uploaded files</Link> for now.
        </PreviewNotice>
      )}
      <Card>
        <CardHeader>
          <CardTitle>Video link</CardTitle>
          <CardDescription>youtube.com/watch, youtu.be, /shorts/ and /live/ links are supported.</CardDescription>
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
                  <button type="button" onClick={() => { setUrl(""); inspect.reset() }} className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground" aria-label="Clear URL">
                    <X className="size-4" />
                  </button>
                )}
              </div>
              {showLocalError && <FieldDescription className="text-destructive">Enter a valid YouTube video URL.</FieldDescription>}
            </Field>
            <Button type="submit" size="lg" className="h-10" disabled={inspect.isPending || !url}>
              {inspect.isPending ? <Loader2 className="animate-spin" /> : <Search />}
              Fetch details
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
                  inspect.mutate(ex.url)
                }}
                className="rounded-full border px-2 py-0.5 transition-colors hover:border-primary/40 hover:text-foreground"
              >
                {ex.label}
              </button>
            ))}
          </div>

          {inspect.isPending && <InspectSkeleton />}

          {inspect.isError && (
            <Alert variant="destructive">
              <AlertTriangle />
              <AlertTitle>{(inspect.error as ApiError).code === "SOURCE_UNAVAILABLE" ? "Video unavailable" : "Couldn't read this link"}</AlertTitle>
              <AlertDescription>{(inspect.error as ApiError).message}</AlertDescription>
            </Alert>
          )}

          {result && !inspect.isPending && <InspectPreview result={result} />}
        </CardContent>
      </Card>

      {result && !inspect.isPending && blocked && (
        <Alert className="border-warning/40 bg-warning/5">
          <Radio className="text-warning" />
          <AlertTitle>{result.liveStatus === "is_live" ? "This stream is live right now" : "This stream hasn't started yet"}</AlertTitle>
          <AlertDescription className="space-y-3">
            <p>
              {result.liveStatus === "is_live"
                ? "Videos still being broadcast can't be downloaded as a file. Capture it live instead to get clips while it runs."
                : "Come back once the premiere or stream has started, or after it has ended."}
            </p>
            {result.liveStatus === "is_live" && (
              <Button size="sm" asChild>
                <Link href={`/new/live?url=${encodeURIComponent(result.url)}`}>
                  <Radio /> Capture live instead
                </Link>
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}

      {result && !inspect.isPending && !blocked && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>Project</CardTitle>
            </CardHeader>
            <CardContent>
              <Field>
                <FieldLabel htmlFor="name">Project name</FieldLabel>
                <Input id="name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
              </Field>
            </CardContent>
          </Card>
          <ClipSettingsPanel value={settings} onChange={setSettings} />
          {create.isError && (
            <Alert variant="destructive">
              <AlertTriangle />
              <AlertTitle>{(create.error as ApiError).code === "QUOTA_EXCEEDED" ? "Daily limit reached" : "Couldn't create the project"}</AlertTitle>
              <AlertDescription>
                {(create.error as ApiError).message}{" "}
                {(create.error as ApiError).code === "QUOTA_EXCEEDED" && (
                  <Link href="/settings?tab=quotas" className="underline">
                    Adjust limits
                  </Link>
                )}
              </AlertDescription>
            </Alert>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" asChild>
              <Link href="/new">Cancel</Link>
            </Button>
            <Button size="lg" onClick={onCreate} disabled={create.isPending || PREVIEW_FEATURES.youtube}>
              {create.isPending ? <Loader2 className="animate-spin" /> : <Sparkles />}
              Create clips
            </Button>
          </div>
        </>
      )}
    </ImportLayout>
  )
}

function InspectSkeleton() {
  return (
    <div className="flex flex-col gap-4 rounded-xl border p-3 sm:flex-row" aria-busy>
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
  )
}

function InspectPreview({ result }: { result: YouTubeInspectResult }) {
  return (
    <div className="flex flex-col gap-4 rounded-xl border bg-muted/30 p-3 sm:flex-row">
      <VideoThumbnail hue={result.hue} durationMs={result.liveStatus === "is_live" ? undefined : result.durationMs} className="w-full shrink-0 sm:w-56" />
      <div className="min-w-0 flex-1 space-y-2 py-1">
        <h3 className="leading-snug font-medium">{result.title}</h3>
        <p className="text-sm text-muted-foreground">{result.channel}</p>
        <div className="flex flex-wrap gap-1.5">
          {result.liveStatus === "was_live" && (
            <Badge variant="secondary" className="bg-info/15 text-info">
              <Radio /> Recorded livestream
            </Badge>
          )}
          {result.liveStatus === "is_live" && (
            <Badge className="bg-destructive text-white">
              <Radio /> Live now
            </Badge>
          )}
          {result.liveStatus === "is_upcoming" && <Badge variant="secondary">Upcoming</Badge>}
          {result.liveStatus !== "is_live" && (
            <Badge variant="outline">
              <Clock /> {formatDuration(result.durationMs)}
            </Badge>
          )}
          <Badge variant="outline">
            <CalendarDays /> {result.uploadDate}
          </Badge>
          {result.chapters > 0 && (
            <Badge variant="outline">
              <ListOrdered /> {result.chapters} chapters
            </Badge>
          )}
        </div>
      </div>
    </div>
  )
}
