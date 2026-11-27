"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import { Fragment, Suspense } from "react"
import { Activity, Plus } from "lucide-react"
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb"
import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import { SidebarTrigger } from "@/components/ui/sidebar"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHealth } from "@/lib/api/queries"
import { cn } from "@/lib/utils"
import { useHydrated } from "@/components/common/client-gate"
import { ROUTE_LABELS } from "./nav-config"
import { MockScenarioMenu } from "./mock-scenario-menu"
import { isMockMode } from "@/lib/api/client"

function useCrumbs() {
  const pathname = usePathname()
  const parts = pathname.split("/").filter(Boolean)
  const crumbs: { href: string; label: string }[] = [{ href: "/", label: "Dashboard" }]
  parts.forEach((part, i) => {
    // /clips/[id] has no page of its own; the editor crumb stands for it.
    if (parts[0] === "clips" && i === 1) return
    const href = `/${parts.slice(0, i + 1).join("/")}`
    const label = ROUTE_LABELS[part] ?? (parts[0] === "projects" && i === 1 ? "Project" : parts[0] === "recordings" && i === 1 ? "Recording" : part)
    crumbs.push({ href, label })
  })
  return crumbs
}

function Crumbs() {
  const crumbs = useCrumbs()
  return (
    <BreadcrumbList className="flex-nowrap">
      {crumbs.map((c, i) => {
        const last = i === crumbs.length - 1
        return (
          <Fragment key={c.href}>
            {i > 0 && <BreadcrumbSeparator className="hidden md:block" />}
            <BreadcrumbItem className={cn(!last && "hidden md:inline-flex", "min-w-0")}>
              {last ? (
                <BreadcrumbPage className="truncate">{c.label}</BreadcrumbPage>
              ) : (
                <BreadcrumbLink asChild>
                  <Link href={c.href}>{c.label}</Link>
                </BreadcrumbLink>
              )}
            </BreadcrumbItem>
          </Fragment>
        )
      })}
    </BreadcrumbList>
  )
}

export function AppHeader() {
  return (
    <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center gap-2 rounded-t-xl border-b bg-background/80 px-3 backdrop-blur-md sm:px-4">
      <SidebarTrigger className="-ml-1" />
      <Separator orientation="vertical" className="mr-1 data-[orientation=vertical]:h-4" />
      <Breadcrumb className="min-w-0 flex-1">
        <Suspense fallback={null}>
          <Crumbs />
        </Suspense>
      </Breadcrumb>
      <div className="flex items-center gap-1.5">
        {isMockMode && <MockScenarioMenu />}
        <HealthIndicator />
        <Button size="sm" asChild className="ml-1">
          <Link href="/new">
            <Plus /> <span className="hidden sm:inline">New project</span>
          </Link>
        </Button>
      </div>
    </header>
  )
}

function HealthIndicator() {
  const hydrated = useHydrated()
  const q = useHealth()
  const health = { ...q, isPending: !hydrated || q.isPending, isError: hydrated && q.isError }
  const checks = (hydrated && q.data) || []
  const status = health.isError ? "error" : checks.some((c) => c.status === "error") ? "error" : checks.some((c) => c.status === "warn") ? "warn" : "ok"
  const label = health.isPending ? "Checking local tools…" : status === "ok" ? "All local tools healthy" : status === "warn" ? "Some checks need attention" : "Backend unreachable"
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon" asChild aria-label={label}>
          <Link href="/settings?tab=system">
            <span className="relative">
              <Activity className="size-4" />
              <span
                className={cn(
                  "absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2 ring-background",
                  health.isPending ? "bg-muted-foreground" : status === "ok" ? "bg-success" : status === "warn" ? "bg-warning" : "bg-destructive",
                )}
              />
            </span>
          </Link>
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}
