import type { Metadata } from "next"
import { QueueView } from "@/features/queue/queue-view"

export const metadata: Metadata = { title: "Processing queue" }

export default function QueuePage() {
  return <QueueView />
}
