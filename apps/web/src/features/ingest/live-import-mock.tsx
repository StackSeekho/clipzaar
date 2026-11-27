"use client"

import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { useState } from "react"
import { AlertTriangle, Cable, HardDrive, Loader2, Radio, Timer, Zap } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { parseYouTubeUrl, PREVIEW_FEATURES, type ApiError } from "@/lib/api/client"
import { PreviewNotice } from "@/components/common/preview-notice"
import { useCreateProject } from "@/lib/api/queries"
import { DEFAULT_CLIP_SETTINGS } from "@/lib/mock/db"
import type { ClipSettings } from "@/lib/types"
import { ClipSettingsPanel } from "./clip-settings-panel"
import { ImportLayout, QuotaEstimate } from "./import-layout"

function validateLiveUrl(raw: string): string | null {
  if (!raw.trim()) return "Enter a stream URL."
  if (parseYouTubeUrl(raw)) return null
  try {
    const u = new URL(raw)
    if (u.protocol !== "https:" && u.protocol !== "http:") return "Only http(s) streams are supported."
    if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.)/.test(u.hostname)) return "Local-network streams are disabled. Enable them in Settings → Security."
    if (!u.pathname.endsWith(".m3u8")) return "Use a YouTube live link or a direct HLS (.m3u8) URL."
    return null
  } catch {
    return "That isn't a valid URL."
  }
}

export function LiveImportMock() {
  const router = useRouter()
  const params = useSearchParams()
  const [url, setUrl] = useState(params.get("url") ?? "")
  const [touched, setTouched] = useState(Boolean(params.get("url")))
  const [name, setName] = useState("")
  const [segment, setSegment] = useState("10")
  const [windowS, setWindowS] = useState("180")
  const [retain, setRetain] = useState("120")
  const [autoSuggest, setAutoSuggest] = useState(true)
  const [keepFull, setKeepFull] = useState(false)
  const [settings, setSettings] = useState<ClipSettings>({ ...DEFAULT_CLIP_SETTINGS, targetDurationS: 30, autoRenderTop: 0 })
  const create = useCreateProject()

  const error = validateLiveUrl(url)
  const showError = touched && error

  function onStart() {
    setTouched(true)
    if (error) return
    create.mutate(
      {
        sourceType: "live",
        name: name.trim() || "Live session",
        sourceUrl: url.trim(),
        durationMs: 0,
        settings,
        live: { segmentSeconds: Number(segment), windowSeconds: Number(windowS), retainMinutes: keepFull ? 100_000 : Number(retain), autoSuggest },
      },
      { onSuccess: (p) => router.push(`/projects/${p.id}`) },
    )
  }

  const gbPerHour = 2.4
  const retainGb = keepFull ? null : ((Number(retain) / 60) * gbPerHour).toFixed(1)

  return (
    <ImportLayout
      title="Capture a live stream"
      description="Record a stream in 10-second segments, transcribe it as it plays and get clip suggestions in near real time."
      icon={Radio}
      aside={
        <>
          <QuotaEstimate metric="live_minutes" amount={10} label="Live capture" />
          <Card>
            <CardHeader>
              <CardTitle className="text-sm">Expected latency</CardTitle>
              <CardDescription>On a 16 GB Apple Silicon Mac.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              {[
                { icon: Cable, label: "Source delay", value: "5–20 s" },
                { icon: Timer, label: "Transcript", value: "≈ 30–45 s behind" },
                { icon: Zap, label: "Clip suggestions", value: "≈ 1–2 min behind" },
                { icon: HardDrive, label: "Disk use", value: `${gbPerHour} GB / hour` },
              ].map((r) => (
                <div key={r.label} className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 text-muted-foreground">
                    <r.icon className="size-3.5" /> {r.label}
                  </span>
                  <span className="font-medium">{r.value}</span>
                </div>
              ))}
              <p className="border-t pt-3 text-xs text-muted-foreground">
                Use <span className="font-medium text-foreground">Mark moment</span> any time to save the last 30 seconds instantly — it works even when analysis falls behind.
              </p>
            </CardContent>
          </Card>
        </>
      }
    >
      {PREVIEW_FEATURES.live && (
        <PreviewNotice title="Live capture is a preview">
          Stream capture and live clip suggestions arrive in a later phase. This screen shows the planned workflow; starting a capture is disabled for now.
        </PreviewNotice>
      )}
      <Card>
        <CardHeader>
          <CardTitle>Stream source</CardTitle>
          <CardDescription>A public YouTube live link or a direct HLS playlist. Finished streams should be imported as YouTube videos.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Field data-invalid={showError ? true : undefined}>
            <FieldLabel htmlFor="live-url">Stream URL</FieldLabel>
            <div className="relative">
              <Radio className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-rose-400" />
              <Input
                id="live-url"
                className="h-10 pl-9"
                placeholder="https://www.youtube.com/live/… or https://…/index.m3u8"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                onBlur={() => setTouched(true)}
                aria-invalid={Boolean(showError)}
                inputMode="url"
              />
            </div>
            {showError ? <FieldDescription className="text-destructive">{error}</FieldDescription> : <FieldDescription>Private, members-only and DRM-protected streams aren&apos;t supported.</FieldDescription>}
          </Field>
          <Field>
            <FieldLabel htmlFor="live-name">Session name</FieldLabel>
            <Input id="live-name" placeholder="e.g. Launch day stream" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Capture & analysis</CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field>
              <FieldLabel>Segment length</FieldLabel>
              <Select value={segment} onValueChange={setSegment}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="6">6 seconds</SelectItem>
                  <SelectItem value="10">10 seconds</SelectItem>
                  <SelectItem value="15">15 seconds</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel>Analysis window</FieldLabel>
              <Select value={windowS} onValueChange={setWindowS}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="120">Last 2 minutes</SelectItem>
                  <SelectItem value="180">Last 3 minutes</SelectItem>
                  <SelectItem value="300">Last 5 minutes</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel>Replay buffer</FieldLabel>
              <Select value={retain} onValueChange={setRetain} disabled={keepFull}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="30">30 minutes</SelectItem>
                  <SelectItem value="60">1 hour</SelectItem>
                  <SelectItem value="120">2 hours</SelectItem>
                  <SelectItem value="240">4 hours</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          </div>
          <div className="space-y-3 rounded-lg border p-3">
            <label className="flex items-center justify-between gap-4">
              <span>
                <span className="block text-sm font-medium">Automatic clip suggestions</span>
                <span className="text-xs text-muted-foreground">Score the rolling window every 60 s with your local LLM.</span>
              </span>
              <Switch checked={autoSuggest} onCheckedChange={setAutoSuggest} />
            </label>
            <label className="flex items-center justify-between gap-4 border-t pt-3">
              <span>
                <span className="block text-sm font-medium">Keep the full recording</span>
                <span className="text-xs text-muted-foreground">
                  {keepFull ? "All segments are kept so you can process the full stream afterwards." : `Older segments are dropped after the buffer (≈ ${retainGb} GB max).`}
                </span>
              </span>
              <Switch checked={keepFull} onCheckedChange={setKeepFull} />
            </label>
          </div>
        </CardContent>
      </Card>

      <ClipSettingsPanel value={settings} onChange={setSettings} hideRender />

      {create.isError && (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertTitle>Couldn&apos;t start capture</AlertTitle>
          <AlertDescription>{(create.error as ApiError).message}</AlertDescription>
        </Alert>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" asChild>
          <Link href="/new">Cancel</Link>
        </Button>
        <Button size="lg" onClick={onStart} disabled={create.isPending || PREVIEW_FEATURES.live} className="bg-destructive text-white hover:bg-destructive/85">
          {create.isPending ? <Loader2 className="animate-spin" /> : <Radio />}
          Start capture
        </Button>
      </div>
    </ImportLayout>
  )
}
