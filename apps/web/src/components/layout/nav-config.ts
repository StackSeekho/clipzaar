import { Clapperboard, FolderKanban, Gauge, LayoutDashboard, ListVideo, PlusCircle, Radio, Settings } from "lucide-react"

export interface NavItem {
  title: string
  href: string
  icon: React.ElementType
  /** Prefix match for active state (defaults to exact match for "/"). */
  match?: string[]
}

export const NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: "Studio",
    items: [
      { title: "Dashboard", href: "/", icon: LayoutDashboard },
      { title: "New project", href: "/new", icon: PlusCircle, match: ["/new"] },
      { title: "Projects", href: "/projects", icon: FolderKanban, match: ["/projects"] },
      { title: "Clips", href: "/clips", icon: Clapperboard, match: ["/clips"] },
      { title: "Recordings", href: "/recordings", icon: Radio, match: ["/recordings"] },
    ],
  },
  {
    label: "Processing",
    items: [
      { title: "Queue", href: "/queue", icon: ListVideo, match: ["/queue"] },
      { title: "Daily usage", href: "/usage", icon: Gauge, match: ["/usage"] },
    ],
  },
  {
    label: "System",
    items: [{ title: "Settings", href: "/settings", icon: Settings, match: ["/settings"] }],
  },
]

export const ROUTE_LABELS: Record<string, string> = {
  "": "Dashboard",
  new: "New project",
  youtube: "YouTube",
  live: "Live stream",
  upload: "Upload",
  projects: "Projects",
  clips: "Clips",
  edit: "Editor",
  queue: "Processing queue",
  usage: "Daily usage",
  settings: "Settings",
  recordings: "Recordings",
}

export function isActive(pathname: string, item: NavItem) {
  if (!item.match) return pathname === item.href
  return item.match.some((m) => pathname === m || pathname.startsWith(`${m}/`))
}
