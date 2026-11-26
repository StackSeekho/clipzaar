"use client"

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Slider } from "@/components/ui/slider"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type { AspectPreset, CaptionStyleId, ClipSettings } from "@/lib/types"
import { cn } from "@/lib/utils"

export const CAPTION_STYLES: { id: CaptionStyleId; label: string; className: string; highlight: string }[] = [
  { id: "bold-pop", label: "Bold pop", className: "font-black uppercase tracking-tight text-white [text-shadow:0_2px_0_rgb(0_0_0/70%)]", highlight: "text-yellow-300" },
  { id: "karaoke", label: "Karaoke", className: "font-extrabold text-white/80", highlight: "rounded bg-primary px-1 text-white" },
  { id: "clean", label: "Clean", className: "font-semibold text-white [text-shadow:0_1px_3px_rgb(0_0_0/80%)]", highlight: "text-white underline decoration-primary decoration-2 underline-offset-4" },
  { id: "minimal", label: "Minimal", className: "font-medium text-white/90 lowercase", highlight: "text-white" },
]

const ASPECTS: { id: AspectPreset; label: string; hint: string; box: string }[] = [
  { id: "9:16", label: "Vertical", hint: "Shorts · Reels · TikTok", box: "h-9 w-5" },
  { id: "1:1", label: "Square", hint: "Feed posts", box: "size-7" },
  { id: "16:9", label: "Landscape", hint: "YouTube · X", box: "h-5 w-9" },
]

interface ClipSettingsPanelProps {
  value: ClipSettings
  onChange: (value: ClipSettings) => void
  hideRender?: boolean
}

export function ClipSettingsPanel({ value, onChange, hideRender }: ClipSettingsPanelProps) {
  const set = <K extends keyof ClipSettings>(key: K, v: ClipSettings[K]) => onChange({ ...value, [key]: v })

  return (
    <Card>
      <CardHeader>
        <CardTitle>Clip settings</CardTitle>
        <CardDescription>Applied when scoring and rendering. You can change them per clip later.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <Field>
          <FieldLabel>Target clip length</FieldLabel>
          <ToggleGroup
            type="single"
            variant="outline"
            value={String(value.targetDurationS)}
            onValueChange={(v) => v && set("targetDurationS", Number(v) as ClipSettings["targetDurationS"])}
            className="w-full"
          >
            {[15, 30, 60, 90].map((s) => (
              <ToggleGroupItem key={s} value={String(s)} className="flex-1 tabular-nums">
                {s}s
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <FieldDescription>Clips land between {Math.max(10, value.targetDurationS / 2)}s and {Math.min(90, value.targetDurationS * 2)}s, cut on sentence boundaries.</FieldDescription>
        </Field>

        <Field>
          <div className="flex items-center justify-between">
            <FieldLabel>Maximum clips</FieldLabel>
            <span className="text-sm font-medium tabular-nums">{value.maxClips}</span>
          </div>
          <Slider min={3} max={20} step={1} value={[value.maxClips]} onValueChange={([v]) => set("maxClips", v)} aria-label="Maximum clips" />
        </Field>

        <Field>
          <FieldLabel>Aspect ratio</FieldLabel>
          <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="Aspect ratio">
            {ASPECTS.map((a) => (
              <button
                key={a.id}
                type="button"
                role="radio"
                aria-checked={value.aspect === a.id}
                onClick={() => set("aspect", a.id)}
                className={cn(
                  "flex flex-col items-center gap-2 rounded-lg border p-3 text-center transition-colors hover:bg-muted/50",
                  value.aspect === a.id && "border-primary bg-primary/10 ring-1 ring-primary",
                )}
              >
                <span className="grid h-10 place-items-center">
                  <span className={cn("rounded-sm border-2 border-current", a.box, value.aspect === a.id ? "text-primary" : "text-muted-foreground")} />
                </span>
                <span className="text-xs font-medium">
                  {a.label} <span className="text-muted-foreground">{a.id}</span>
                </span>
                <span className="hidden text-[11px] text-muted-foreground sm:block">{a.hint}</span>
              </button>
            ))}
          </div>
        </Field>

        <Field>
          <FieldLabel>Caption style</FieldLabel>
          <CaptionStylePicker value={value.captionStyle} onChange={(v) => set("captionStyle", v)} />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="language">Language</FieldLabel>
            <Select value={value.language} onValueChange={(v) => set("language", v as ClipSettings["language"])}>
              <SelectTrigger id="language" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">Auto-detect</SelectItem>
                <SelectItem value="en">English</SelectItem>
                <SelectItem value="hi">Hindi / Hinglish</SelectItem>
                <SelectItem value="es">Spanish</SelectItem>
                <SelectItem value="de">German</SelectItem>
                <SelectItem value="fr">French</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field>
            <FieldLabel htmlFor="quality">Transcription quality</FieldLabel>
            <Select value={value.quality} onValueChange={(v) => set("quality", v as ClipSettings["quality"])}>
              <SelectTrigger id="quality" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="fast">Fast · whisper small</SelectItem>
                <SelectItem value="quality">Quality · large-v3-turbo</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        </div>

        {!hideRender && (
          <Field>
            <FieldLabel htmlFor="autorender">Auto-render top clips</FieldLabel>
            <Select value={String(value.autoRenderTop)} onValueChange={(v) => set("autoRenderTop", Number(v))}>
              <SelectTrigger id="autorender" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="0">Don&apos;t render automatically</SelectItem>
                {[1, 3, 5].map((n) => (
                  <SelectItem key={n} value={String(n)}>
                    Top {n} clips
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>Other clips can be rendered on demand from the gallery.</FieldDescription>
          </Field>
        )}
      </CardContent>
    </Card>
  )
}

export function CaptionStylePicker({ value, onChange }: { value: CaptionStyleId; onChange: (v: CaptionStyleId) => void }) {
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" role="radiogroup" aria-label="Caption style">
      {CAPTION_STYLES.map((s, i) => (
        <button
          key={s.id}
          type="button"
          role="radio"
          aria-checked={value === s.id}
          onClick={() => onChange(s.id)}
          className={cn("overflow-hidden rounded-lg border text-left transition-colors hover:border-primary/40", value === s.id && "border-primary ring-1 ring-primary")}
        >
          <div
            className="grid h-16 place-items-center px-2 text-center text-sm"
            style={{ background: `linear-gradient(160deg, oklch(0.35 0.1 ${260 + i * 25}), oklch(0.18 0.05 ${280 + i * 25}))` }}
          >
            <span className={s.className}>
              this is <span className={s.highlight}>huge</span>
            </span>
          </div>
          <div className="px-2 py-1.5 text-xs font-medium">{s.label}</div>
        </button>
      ))}
    </div>
  )
}
