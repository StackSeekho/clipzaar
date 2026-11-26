import Link from "next/link"
import { ArrowRight, FolderUp, MonitorPlay, Radio } from "lucide-react"
import { cn } from "@/lib/utils"

export const SOURCE_OPTIONS = [
  {
    href: "/new/youtube",
    title: "YouTube URL",
    description: "Videos, older uploads and recorded livestreams.",
    icon: MonitorPlay,
    tone: "from-red-500/25 to-red-500/0 text-red-400",
  },
  {
    href: "/new/upload",
    title: "Upload a video",
    description: "MP4, MOV, MKV or WebM from your Mac.",
    icon: FolderUp,
    tone: "from-sky-500/25 to-sky-500/0 text-sky-400",
  },
  {
    href: "/new/live",
    title: "Live stream",
    description: "Capture a live stream and clip it as it happens.",
    icon: Radio,
    tone: "from-rose-500/25 to-fuchsia-500/0 text-rose-400",
  },
] as const

export function SourceOptionCards({ size = "md" }: { size?: "md" | "lg" }) {
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      {SOURCE_OPTIONS.map((opt) => (
        <Link
          key={opt.href}
          href={opt.href}
          className={cn(
            "group relative overflow-hidden rounded-xl border bg-card transition-all hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-lg hover:shadow-primary/5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            size === "lg" ? "p-6" : "p-4",
          )}
        >
          <div className={cn("pointer-events-none absolute inset-0 bg-gradient-to-br opacity-70", opt.tone)} aria-hidden />
          <div className="relative space-y-3">
            <span className={cn("grid place-items-center rounded-lg bg-background/60 ring-1 ring-border backdrop-blur", size === "lg" ? "size-12" : "size-10", opt.tone.split(" ").pop())}>
              <opt.icon className={size === "lg" ? "size-6" : "size-5"} />
            </span>
            <div>
              <div className="flex items-center gap-1.5 font-medium">
                {opt.title}
                <ArrowRight className="size-3.5 -translate-x-1 opacity-0 transition-all group-hover:translate-x-0 group-hover:opacity-100" />
              </div>
              <p className="text-sm text-muted-foreground">{opt.description}</p>
            </div>
          </div>
        </Link>
      ))}
    </div>
  )
}
