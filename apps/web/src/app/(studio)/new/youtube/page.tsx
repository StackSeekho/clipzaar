import type { Metadata } from "next"
import { YouTubeImport } from "@/features/ingest/youtube-import"

export const metadata: Metadata = { title: "Import from YouTube" }

export default function YouTubeImportPage() {
  return <YouTubeImport />
}
