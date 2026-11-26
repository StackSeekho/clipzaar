import { Captions, Cpu, Crop, ShieldCheck } from "lucide-react"
import { PageContainer, PageHeader } from "@/components/common/page-header"
import { SourceOptionCards } from "./source-options"

const FEATURES = [
  { icon: Cpu, title: "Runs on your Mac", text: "faster-whisper, Ollama, OpenCV and FFmpeg — no cloud, no API keys." },
  { icon: Crop, title: "Smart 9:16 reframing", text: "Face tracking keeps the speaker in frame through every cut." },
  { icon: Captions, title: "Animated captions", text: "Word-level timing with bold, karaoke and clean presets." },
  { icon: ShieldCheck, title: "Private by default", text: "Your footage, transcripts and clips never leave this machine." },
]

export function NewProjectView() {
  return (
    <PageContainer className="max-w-5xl">
      <PageHeader eyebrow="New project" title="Where is your video?" description="Pick a source. You'll choose clip length, aspect ratio and caption style on the next step." />
      <SourceOptionCards size="lg" />
      <div className="grid gap-4 border-t pt-8 sm:grid-cols-2 lg:grid-cols-4">
        {FEATURES.map((f) => (
          <div key={f.title} className="space-y-2">
            <f.icon className="size-5 text-primary" />
            <p className="text-sm font-medium">{f.title}</p>
            <p className="text-sm text-muted-foreground">{f.text}</p>
          </div>
        ))}
      </div>
    </PageContainer>
  )
}
