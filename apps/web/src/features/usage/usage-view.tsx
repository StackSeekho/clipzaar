"use client"

import Link from "next/link"
import { useEffect, useState } from "react"
import { Bar, BarChart, CartesianGrid, ReferenceLine, XAxis, YAxis } from "recharts"
import { Clapperboard, Clock, FolderPlus, Radio, Settings2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { PageContainer, PageHeader } from "@/components/common/page-header"
import { EmptyState, ErrorState, QueryView } from "@/components/common/states"
import { StorageBreakdown } from "@/features/settings/settings-view"
import { useStorage, useUsage } from "@/lib/api/queries"
import { formatCountdown, formatDateTime } from "@/lib/format"
import type { QuotaMetric, QuotaMetricKey, UsageDay } from "@/lib/types"
import { cn } from "@/lib/utils"

const ICONS: Record<QuotaMetricKey, React.ElementType> = {
  source_minutes: Clock,
  clips_rendered: Clapperboard,
  live_minutes: Radio,
  jobs_started: FolderPlus,
}

export function UsageView() {
  const q = useUsage()
  return (
    <PageContainer>
      <PageHeader
        title="Daily usage"
        description="Daily limits keep long processing runs from overloading your Mac. They reset at local midnight."
        actions={
          <Button variant="outline" asChild>
            <Link href="/settings?tab=quotas">
              <Settings2 /> Adjust limits
            </Link>
          </Button>
        }
      />
      <QueryView
        query={q}
        loading={
          <div className="space-y-6">
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              {Array.from({ length: 4 }, (_, i) => (
                <Skeleton key={i} className="h-40 rounded-xl" />
              ))}
            </div>
            <Skeleton className="h-80 rounded-xl" />
          </div>
        }
        errorTitle="Couldn't load usage"
      >
        {(usage) => (
          <div className="space-y-6">
            <ResetBanner resetsAt={usage.resetsAt} timezone={usage.timezone} day={usage.day} />
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              {usage.metrics.map((m) => (
                <MetricCard key={m.key} metric={m} />
              ))}
            </div>
            <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
              <HistoryChart history={usage.history} metrics={usage.metrics} />
              <StorageCard />
            </div>
            <LedgerCard ledger={usage.ledger} />
          </div>
        )}
      </QueryView>
    </PageContainer>
  )
}

function ResetBanner({ resetsAt, timezone, day }: { resetsAt: number; timezone: string; day: string }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border bg-card px-4 py-3 text-sm">
      <span className="font-medium">{new Date(`${day}T12:00:00`).toLocaleDateString("en", { weekday: "long", month: "long", day: "numeric" })}</span>
      <span className="text-muted-foreground">{timezone}</span>
      <span className="ml-auto text-muted-foreground">
        Resets in <span className="font-mono font-medium text-foreground tabular-nums">{formatCountdown(resetsAt - now)}</span>
      </span>
    </div>
  )
}

function MetricCard({ metric }: { metric: QuotaMetric }) {
  const Icon = ICONS[metric.key]
  const unlimited = metric.limit < 0
  const used = metric.committed + metric.reserved
  const frac = unlimited ? 0 : Math.min(1, used / metric.limit)
  const committedPct = unlimited ? 0 : Math.min(100, (metric.committed / metric.limit) * 100)
  const reservedPct = unlimited ? 0 : Math.min(100 - committedPct, (metric.reserved / metric.limit) * 100)
  const tone = frac >= 1 ? "text-destructive" : frac > 0.8 ? "text-warning" : "text-foreground"

  return (
    <Card className="gap-4 p-5">
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-2 text-sm font-medium">
          <span className="grid size-8 place-items-center rounded-lg bg-primary/12 text-primary">
            <Icon className="size-4" />
          </span>
          {metric.label}
        </span>
        {frac >= 1 ? <Badge variant="destructive">Limit reached</Badge> : frac > 0.8 ? <Badge className="bg-warning/15 text-warning">Almost full</Badge> : null}
      </div>
      <div className="flex items-baseline gap-1.5">
        <span className={cn("font-heading text-3xl font-semibold tracking-tight tabular-nums", tone)}>{used}</span>
        <span className="text-sm text-muted-foreground">/ {unlimited ? "∞" : metric.limit} {metric.unit}</span>
      </div>
      <div className="space-y-2">
        <div className="flex h-2.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={Math.round(frac * 100)} aria-valuemin={0} aria-valuemax={100} aria-label={`${metric.label} used`}>
          <div className="bg-primary transition-[width] duration-700" style={{ width: `${committedPct}%` }} />
          <div className="bg-[repeating-linear-gradient(45deg,var(--primary)_0_4px,transparent_4px_8px)] opacity-60 transition-[width] duration-700" style={{ width: `${reservedPct}%` }} />
        </div>
        <div className="flex justify-between text-xs text-muted-foreground">
          <span>
            {metric.committed} used{metric.reserved > 0 && ` · ${metric.reserved} reserved`}
          </span>
          <span>{unlimited ? "Unlimited" : `${Math.max(0, metric.limit - used)} left`}</span>
        </div>
      </div>
    </Card>
  )
}

const chartConfig = {
  source_minutes: { label: "Source minutes", color: "var(--chart-1)" },
  clips_rendered: { label: "Clips rendered", color: "var(--chart-2)" },
  live_minutes: { label: "Live minutes", color: "var(--chart-5)" },
  jobs_started: { label: "Projects", color: "var(--chart-3)" },
} satisfies ChartConfig

function HistoryChart({ history, metrics }: { history: UsageDay[]; metrics: QuotaMetric[] }) {
  const [key, setKey] = useState<QuotaMetricKey>("source_minutes")
  const limit = metrics.find((m) => m.key === key)?.limit ?? -1
  const data = history.map((d) => ({ ...d, label: new Date(`${d.day}T12:00:00`).toLocaleDateString("en", { month: "short", day: "numeric" }) }))
  const total = history.reduce((a, d) => a + d[key], 0)
  return (
    <Card>
      <CardHeader>
        <CardTitle>Last 14 days</CardTitle>
        <CardDescription>
          {total.toLocaleString()} {chartConfig[key].label.toLowerCase()} in total · average {Math.round(total / history.length)} / day
        </CardDescription>
        <CardAction>
          <ToggleGroup type="single" size="sm" variant="outline" value={key} onValueChange={(v) => v && setKey(v as QuotaMetricKey)}>
            <ToggleGroupItem value="source_minutes">Minutes</ToggleGroupItem>
            <ToggleGroupItem value="clips_rendered">Clips</ToggleGroupItem>
            <ToggleGroupItem value="live_minutes">Live</ToggleGroupItem>
          </ToggleGroup>
        </CardAction>
      </CardHeader>
      <CardContent>
        <ChartContainer config={chartConfig} className="aspect-auto h-64 w-full">
          <BarChart data={data} margin={{ left: -16, right: 8, top: 8 }}>
            <CartesianGrid vertical={false} />
            <XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={8} minTickGap={12} />
            <YAxis tickLine={false} axisLine={false} width={44} />
            <ChartTooltip cursor={false} content={<ChartTooltipContent indicator="dot" />} />
            {limit > 0 && <ReferenceLine y={limit} stroke="var(--destructive)" strokeDasharray="4 4" label={{ value: "limit", position: "insideTopRight", fill: "var(--muted-foreground)", fontSize: 11 }} />}
            <Bar dataKey={key} fill={`var(--color-${key})`} radius={[4, 4, 0, 0]} maxBarSize={36} />
          </BarChart>
        </ChartContainer>
      </CardContent>
    </Card>
  )
}

function StorageCard() {
  const q = useStorage()
  return (
    <Card>
      <CardHeader>
        <CardTitle>Storage</CardTitle>
        <CardDescription>Not a daily limit — space is checked before each job.</CardDescription>
      </CardHeader>
      <CardContent>
        {q.isPending ? <Skeleton className="h-48" /> : q.isError ? <ErrorState error={q.error} onRetry={() => q.refetch()} compact /> : <StorageBreakdown data={q.data} />}
      </CardContent>
    </Card>
  )
}

function LedgerCard({ ledger }: { ledger: { id: number; metric: QuotaMetricKey; amount: number; state: string; projectName?: string; createdAt: number }[] }) {
  return (
    <Card className="gap-0 pb-0">
      <CardHeader className="pb-4">
        <CardTitle>Today&apos;s ledger</CardTitle>
        <CardDescription>Work reserves quota when queued, then commits on success or releases on failure and cancel.</CardDescription>
      </CardHeader>
      {ledger.length === 0 ? (
        <CardContent className="pb-6">
          <EmptyState compact title="No usage today" description="Entries appear when you start a project or render a clip." />
        </CardContent>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-6">Time</TableHead>
              <TableHead>Metric</TableHead>
              <TableHead className="hidden sm:table-cell">Project</TableHead>
              <TableHead className="text-right">Amount</TableHead>
              <TableHead className="pr-6 text-right">State</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {ledger.map((e) => (
              <TableRow key={e.id}>
                <TableCell className="pl-6 text-xs text-muted-foreground">{formatDateTime(e.createdAt)}</TableCell>
                <TableCell className="text-sm">{chartConfig[e.metric].label}</TableCell>
                <TableCell className="hidden max-w-[18rem] truncate text-sm text-muted-foreground sm:table-cell">{e.projectName ?? "—"}</TableCell>
                <TableCell className="text-right font-mono tabular-nums">{e.amount}</TableCell>
                <TableCell className="pr-6 text-right">
                  <Badge
                    variant="secondary"
                    className={cn(e.state === "committed" && "bg-primary/15 text-primary", e.state === "reserved" && "bg-warning/15 text-warning", e.state === "released" && "text-muted-foreground line-through")}
                  >
                    {e.state}
                  </Badge>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Card>
  )
}
