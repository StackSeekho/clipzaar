import type { Metadata } from "next"
import { RecordingsView } from "@/features/live/recordings-view"

export const metadata: Metadata = { title: "Recordings" }

export default function RecordingsPage() {
  return <RecordingsView />
}
