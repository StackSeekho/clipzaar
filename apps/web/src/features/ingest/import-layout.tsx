"use client"

import Link from "next/link"
import { ArrowLeft, Brain, Clapperboard, Crop, Mic } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { PageContainer, PageHeader } from "@/components/common/page-header"
import { ProgressBar } from "@/components/common/progress-bar"
import { useUsage } from "@/lib/api/queries"
import type { QuotaMetricKey } from "@/lib/types"

interface ImportLayoutProps {
  title: string
  description: string
  icon: React.ElementType
  children: React.ReactNode
  aside?: React.ReactNode
}

export function ImportLayout({ title, description, icon: Icon, children, aside }: ImportLayoutProps) {
  return (
    <PageContainer className="max-w-6xl">
      <div className="space-y-4">
        <Button variant="ghost" size="sm" asChild className="-ml-2 text-muted-foreground">
          <Link href="/new">
            <ArrowLeft /> All sources
          </Link>
        </Button>
        <PageHeader
          title={
            <span className="flex items-center gap-3">
              <span className="grid size-9 place-items-center rounded-lg bg-primary/12 text-primary">
                <Icon className="size-5" />
              </span>
              {title}
            </span>
          }
          description={description}
        />
      </div>
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0 space-y-6">{children}</div>
        <aside className="space-y-6 lg:sticky lg:top-20">{aside ?? <WhatHappensNext />}</aside>
      </div>
    </PageContainer>
  )
}

export function WhatHappensNext() {
  const steps = [
    { icon: Mic, title: "Transcribe", text: "faster-whisper extracts words with timestamps." },
    { icon: Brain, title: "Find moments", text: "Heuristics shortlist candidates; your local LLM ranks them." },
    { icon: Crop, title: "Reframe", text: "MediaPipe keeps the speaker centred in 9:16." },
    { icon: Clapperboard, title: "Render", text: "FFmpeg burns captions and exports MP4s." },
  ]
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">What happens next</CardTitle>
        <CardDescription>Everything runs on this Mac. Nothing is uploaded.</CardDescription>
      </CardHeader>
      <CardContent>
        <ol className="space-y-4">
          {steps.map((s, i) => (
            <li key={s.title} className="flex gap-3">
              <span className="grid size-7 shrink-0 place-items-center rounded-full bg-muted text-xs font-semibold">{i + 1}</span>
              <div>
                <p className="flex items-center gap-1.5 text-sm font-medium">
                  <s.icon className="size-3.5 text-primary" /> {s.title}
                </p>
                <p className="text-xs text-muted-foreground">{s.text}</p>
              </div>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  )
}

/** Shows how much of today's quota a new project would consume. */
export function QuotaEstimate({ metric = "source_minutes", amount, label }: { metric?: QuotaMetricKey; amount: number; label?: string }) {
  const usage = useUsage()
  if (usage.isPending) return <Skeleton className="h-24 w-full rounded-xl" />
  if (usage.isError) return null
  const m = usage.data.metrics.find((x) => x.key === metric)
  if (!m) return null
  const used = m.committed + m.reserved
  const unlimited = m.limit < 0
  const remaining = unlimited ? Infinity : Math.max(0, m.limit - used)
  const over = amount > remaining
  return (
    <Card className={over ? "border-destructive/40" : undefined}>
      <CardContent className="space-y-3 text-sm">
        <div className="flex items-center justify-between">
          <span className="font-medium">{label ?? m.label} today</span>
          <span className="text-muted-foreground tabular-nums">{unlimited ? "Unlimited" : `${remaining} left`}</span>
        </div>
        {!unlimited && (
          <div className="relative">
            <ProgressBar value={used / m.limit} tone="muted" size="md" label="Used today" />
            <div
              className={`absolute top-0 h-2.5 rounded-r-full ${over ? "bg-destructive" : "bg-primary"}`}
              style={{ left: `${Math.min(100, (used / m.limit) * 100)}%`, width: `${Math.min(100 - Math.min(100, (used / m.limit) * 100), (amount / m.limit) * 100)}%` }}
            />
          </div>
        )}
        <p className={over ? "text-destructive" : "text-muted-foreground"}>
          {amount > 0 ? (
            over ? (
              <>This needs {amount} {m.unit} — more than today&apos;s remaining {remaining}.</>
            ) : (
              <>
                This project uses <span className="font-medium text-foreground">{amount} {m.unit}</span>
                {unlimited ? "." : ` of the ${remaining} remaining.`}
              </>
            )
          ) : (
            <>Usage is estimated once the source is known.</>
          )}
        </p>
      </CardContent>
    </Card>
  )
}
