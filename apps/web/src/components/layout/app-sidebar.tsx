"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import { Suspense } from "react"
import { Scissors } from "lucide-react"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@/components/ui/sidebar"
import { ProgressBar } from "@/components/common/progress-bar"
import { ClientGate } from "@/components/common/client-gate"
import { useJobs, useUsage } from "@/lib/api/queries"
import { NAV_GROUPS, isActive } from "./nav-config"

export function AppSidebar() {
  const { setOpenMobile } = useSidebar()

  return (
    <Sidebar collapsible="icon" variant="inset">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" asChild tooltip="ClipForge AI">
              <Link href="/" onClick={() => setOpenMobile(false)}>
                <div className="grid size-8 shrink-0 place-items-center rounded-lg bg-gradient-to-br from-chart-1 to-chart-5 text-white shadow-md shadow-primary/30">
                  <Scissors className="size-4" />
                </div>
                <div className="grid flex-1 text-left leading-tight">
                  <span className="truncate font-heading font-semibold">ClipForge AI</span>
                  <span className="truncate text-xs text-muted-foreground">Local studio</span>
                </div>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent>
        <Suspense fallback={<NavGroups pathname="" />}>
          <ActiveNavGroups />
        </Suspense>
      </SidebarContent>

      <SidebarFooter>
        <ClientGate>
          <QuotaMini />
        </ClientGate>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  )
}

function ActiveNavGroups() {
  return <NavGroups pathname={usePathname()} />
}

function NavGroups({ pathname }: { pathname: string }) {
  const { setOpenMobile } = useSidebar()
  const jobs = useJobs()
  const activeJobs = jobs.data?.jobs.filter((j) => j.status === "preparing" || j.status === "processing" || j.status === "queued").length ?? 0
  return (
    <>
        {NAV_GROUPS.map((group) => (
          <SidebarGroup key={group.label}>
            <SidebarGroupLabel>{group.label}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {group.items.map((item) => (
                  <SidebarMenuItem key={item.href}>
                    <SidebarMenuButton asChild isActive={isActive(pathname, item)} tooltip={item.title}>
                      <Link href={item.href} onClick={() => setOpenMobile(false)}>
                        <item.icon />
                        <span>{item.title}</span>
                      </Link>
                    </SidebarMenuButton>
                    <ClientGate>
                      {item.href === "/queue" && activeJobs > 0 && <SidebarMenuBadge className="bg-primary/20 text-primary">{activeJobs}</SidebarMenuBadge>}
                    </ClientGate>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}
    </>
  )
}

function QuotaMini() {
  const usage = useUsage()
  const metric = usage.data?.metrics.find((m) => m.key === "source_minutes")
  if (!metric) return null
  const used = metric.committed + metric.reserved
  const frac = metric.limit > 0 ? used / metric.limit : 0
  return (
    <Link
      href="/usage"
      className="block rounded-lg border bg-sidebar-accent/40 p-3 text-xs transition-colors hover:bg-sidebar-accent group-data-[collapsible=icon]:hidden"
    >
      <div className="mb-2 flex items-center justify-between">
        <span className="font-medium">Today&apos;s minutes</span>
        <span className="text-muted-foreground tabular-nums">
          {used}/{metric.limit < 0 ? "∞" : metric.limit}
        </span>
      </div>
      <ProgressBar value={frac} tone={frac > 0.9 ? "destructive" : frac > 0.7 ? "warning" : "gradient"} size="xs" label="Daily source minutes" />
    </Link>
  )
}
