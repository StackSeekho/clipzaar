"use client"

import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { useState } from "react"
import { useMutation } from "@tanstack/react-query"
import { AlertTriangle, AudioLines, Cable, CheckCircle2, Film, Loader2, MonitorPlay, Radio, Search, ShieldCheck, Video } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { ClipSettingsPanel } from "@/features/ingest/clip-settings-panel"
import { ImportLayout } from "@/features/ingest/import-layout"
import { api, type ApiError } from "@/lib/api/client"
import { useCreateRecording, useHealth } from "@/lib/api/queries"
import { DEFAULT_LIVE_AI, LiveAIOptions, liveAiProblems, type LiveAIFormValue } from "./live-ai-options"
import { DEFAULT_CLIP_SETTINGS } from "@/lib/mock/db"
import type { ClipSettings, SourceCheck } from "@/lib/types"
import { cn } from "@/lib/utils"

type Mode = "url" | "obs"

const ERROR_TITLES: Record<string, string> = {
  NOT_LIVE: "This isn't live right now",
  SOURCE_UPCOMING: "The stream hasn't started",
  VIDEO_PRIVATE: "This stream is private",
  VIDEO_RESTRICTED: "This stream is restricted",
  AGE_RESTRICTED: "This stream is age-restricted",
  PRIVATE_NETWORK_BLOCKED: "Local-network address blocked",
  SOURCE_UNREACHABLE: "Couldn't reach the stream",
  SOURCE_NOT_FOUND: "Nothing is streaming there",
  SOURCE_FORBIDDEN: "The stream refused the connection",
  NOT_A_STREAM: "That's not a video stream",
  NO_VIDEO_STREAM: "No video track",
  INVALID_URL: "That URL doesn't look right",
  NO_FREE_PORT: "No free ingest port",
  BACKEND_UNAVAILABLE: "The ClipForge backend isn't running",
}

export function LiveRecordingForm() {
  const router = useRouter()
  const params = useSearchParams()
  const [mode, setMode] = useState<Mode>("url")
  const [url, setUrl] = useState(params.get("url") ?? "")
  const [title, setTitle] = useState("")
  const [maxHours, setMaxHours] = useState("2")
  const [autoConvert, setAutoConvert] = useState(true)
  const [keepSegments, setKeepSegments] = useState(false)
  const [settings, setSettings] = useState<ClipSettings>({ ...DEFAULT_CLIP_SETTINGS, autoRenderTop: 0 })
  const check = useMutation({ mutationFn: (u: string) => api.validateLiveSource({ url: u }), onSuccess: (r) => setTitle((t) => t || r.title || "") })
  const create = useCreateRecording()
  const [ai, setAi] = useState<LiveAIFormValue>({ enabled: true, config: DEFAULT_LIVE_AI, retainMode: "full" })
  const health = useHealth()
  const aiOff = health.data?.some((c) => c.name === "Live AI" && c.detail.startsWith("Turned off")) ?? false
  const aiOn = ai.enabled && !aiOff
  const aiInvalid = aiOn && liveAiProblems(ai).length > 0

  const err = (check.error ?? create.error) as ApiError | null
  const result = mode === "url" ? check.data : undefined
  const canStart = mode === "obs" || Boolean(result?.ok)

  function onStart() {
    create.mutate(
      {
        sourceType: mode === "obs" ? "rtmp_listen" : result?.sourceType,
        url: mode === "obs" ? undefined : url.trim(),
        title: title.trim() || undefined,
        maxDurationS: Math.round(Number(maxHours) * 3600),
        autoConvert,
        keepSegments,
        settings,
        retainMode: aiOn ? ai.retainMode : "full",
        ai: aiOn ? { enabled: true, ...ai.config } : null,
      },
      { onSuccess: (r) => router.push(`/recordings/${r.id}`) },
    )
  }

  return (
    <ImportLayout
      title="Record a live stream"
      description="Capture a live stream to this Mac with FFmpeg. Recording is reliable first: it reconnects after drops, survives restarts, and always keeps what was captured."
      icon={Radio}
      aside={
        <>
          <Card>
            <CardHeader>
              <CardTitle className="text-sm">How recording works</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm text-muted-foreground">
              <p>
                <span className="font-medium text-foreground">No re-encoding.</span> The stream is copied as-is into 10-second segments, so recording uses very little CPU.
              </p>
              <p>
                <span className="font-medium text-foreground">Interruptions are handled.</span> Dropped connections reconnect automatically for up to 5 minutes; if ClipForge restarts, the recording resumes.
              </p>
              <p>
                <span className="font-medium text-foreground">When you stop,</span> segments are joined into one MP4{autoConvert ? " and processed like any other project" : ""}.
              </p>
            </CardContent>
          </Card>
          <Alert>
            <ShieldCheck />
            <AlertTitle>Record only what you may</AlertTitle>
            <AlertDescription>Capture streams you own or have permission to record. Private, members-only and DRM-protected streams are refused.</AlertDescription>
          </Alert>
        </>
      }
    >
      <Card>
        <CardHeader>
          <CardTitle>Source</CardTitle>
          <CardDescription>Record a stream from a link, or have OBS stream straight into ClipForge.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Source type">
            {(
              [
                { id: "url", icon: MonitorPlay, title: "Stream link", text: "YouTube live, HLS (.m3u8) or RTMP pull" },
                { id: "obs", icon: Cable, title: "OBS / local stream", text: "ClipForge listens on this Mac; point OBS at it" },
              ] as { id: Mode; icon: React.ElementType; title: string; text: string }[]
            ).map((m) => (
              <button
                key={m.id}
                type="button"
                role="radio"
                aria-checked={mode === m.id}
                onClick={() => {
                  setMode(m.id)
                  create.reset()
                }}
                className={cn("flex items-start gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-muted/40", mode === m.id && "border-primary bg-primary/10")}
              >
                <m.icon className={cn("mt-0.5 size-4 shrink-0", mode === m.id ? "text-primary" : "text-muted-foreground")} />
                <span>
                  <span className="block text-sm font-medium">{m.title}</span>
                  <span className="text-xs text-muted-foreground">{m.text}</span>
                </span>
              </button>
            ))}
          </div>

          {mode === "url" ? (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                if (url.trim()) check.mutate(url.trim())
              }}
              className="flex flex-col gap-2 sm:flex-row"
            >
              <Field className="flex-1">
                <FieldLabel htmlFor="live-url" className="sr-only">
                  Stream URL
                </FieldLabel>
                <Input id="live-url" className="h-10" placeholder="https://www.youtube.com/watch?v=… · https://…/index.m3u8 · rtmp://…" value={url} onChange={(e) => setUrl(e.target.value)} inputMode="url" autoComplete="off" />
              </Field>
              <Button type="submit" size="lg" className="h-10" disabled={!url.trim() || check.isPending}>
                {check.isPending ? <Loader2 className="animate-spin" /> : <Search />} Check source
              </Button>
            </form>
          ) : (
            <p className="rounded-lg border border-dashed p-3 text-sm text-muted-foreground">
              When you start, ClipForge opens a private RTMP server on <code className="font-mono text-xs">127.0.0.1</code> and shows you the server URL and stream key to paste into OBS
              (Settings → Stream → Custom). It only accepts connections from this Mac.
            </p>
          )}

          {check.isPending && <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="size-3 animate-spin" /> Connecting to the source…</p>}
          {err && (
            <Alert variant="destructive">
              <AlertTriangle />
              <AlertTitle>{ERROR_TITLES[err.code] ?? "Couldn't use this source"}</AlertTitle>
              <AlertDescription className="space-y-2">
                <p>{err.message}</p>
                <code className="rounded bg-destructive/10 px-1.5 py-0.5 font-mono text-[11px]">{err.code}</code>
              </AlertDescription>
            </Alert>
          )}
          {result && !check.isPending && <SourceSummary check={result} />}
        </CardContent>
      </Card>

      {canStart && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>Recording</CardTitle>
            </CardHeader>
            <CardContent className="space-y-5">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field>
                  <FieldLabel htmlFor="rec-title">Title</FieldLabel>
                  <Input id="rec-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={mode === "obs" ? "e.g. Friday stream" : "Stream title"} maxLength={200} />
                </Field>
                <Field>
                  <FieldLabel>Stop automatically after</FieldLabel>
                  <Select value={maxHours} onValueChange={setMaxHours}>
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {[
                        ["0.25", "15 minutes"],
                        ["0.5", "30 minutes"],
                        ["1", "1 hour"],
                        ["2", "2 hours"],
                        ["4", "4 hours"],
                        ["6", "6 hours (maximum)"],
                      ].map(([v, label]) => (
                        <SelectItem key={v} value={v}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FieldDescription>About 2–3 GB per hour at 1080p.</FieldDescription>
                </Field>
              </div>
              <div className="space-y-3 rounded-lg border p-3">
                <label className="flex items-center justify-between gap-4">
                  <span>
                    <span className="block text-sm font-medium">Process when finished</span>
                    <span className="text-xs text-muted-foreground">Turn the saved recording into a project automatically (thumbnails now; clips in later phases).</span>
                  </span>
                  <Switch checked={autoConvert} onCheckedChange={setAutoConvert} />
                </label>
                <label className="flex items-center justify-between gap-4 border-t pt-3">
                  <span>
                    <span className="block text-sm font-medium">Keep raw segments</span>
                    <span className="text-xs text-muted-foreground">Keep the 10-second pieces after joining them (uses double the space).</span>
                  </span>
                  <Switch checked={keepSegments} onCheckedChange={setKeepSegments} />
                </label>
              </div>
            </CardContent>
          </Card>
          <LiveAIOptions value={ai} onChange={setAi} disabled={aiOff} />
          {autoConvert && <ClipSettingsPanel value={settings} onChange={setSettings} hideRender />}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" asChild>
              <Link href="/recordings">Cancel</Link>
            </Button>
            <Button size="lg" onClick={onStart} disabled={create.isPending || aiInvalid} className="bg-destructive text-white hover:bg-destructive/85">
              {create.isPending ? <Loader2 className="animate-spin" /> : <Radio />} Start recording
            </Button>
          </div>
        </>
      )}
    </ImportLayout>
  )
}

function SourceSummary({ check }: { check: SourceCheck }) {
  const v = check.video
  return (
    <div className="space-y-2 rounded-xl border bg-muted/30 p-3">
      <div className="flex items-start gap-3">
        <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-success" />
        <div className="min-w-0 space-y-1">
          <p className="font-medium">{check.title ?? "Stream found"}</p>
          {check.channel && <p className="text-sm text-muted-foreground">{check.channel}</p>}
          <div className="flex flex-wrap gap-1.5">
            <Badge variant="secondary">{check.sourceLabel}</Badge>
            {check.isLive && (
              <Badge className="bg-destructive text-white">
                <Radio /> Live
              </Badge>
            )}
            {v?.width && (
              <Badge variant="outline">
                <Video /> {v.width}×{v.height}
                {v.fps ? ` · ${Math.round(v.fps)} fps` : ""}
              </Badge>
            )}
            {v?.codec && (
              <Badge variant="outline" className="uppercase">
                <Film /> {v.codec}
              </Badge>
            )}
            {check.audio?.codec && (
              <Badge variant="outline">
                <AudioLines /> {check.audio.codec.toUpperCase()}
              </Badge>
            )}
          </div>
        </div>
      </div>
      {check.warnings.map((w) => (
        <p key={w} className="text-xs text-warning">
          {w.split(": ").slice(1).join(": ") || w}
        </p>
      ))}
    </div>
  )
}
