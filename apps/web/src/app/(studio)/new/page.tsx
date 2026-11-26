import type { Metadata } from "next"
import { NewProjectView } from "@/features/ingest/new-project-view"

export const metadata: Metadata = { title: "New project" }

export default function NewProjectPage() {
  return <NewProjectView />
}
