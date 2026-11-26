import type { Metadata } from "next"
import { Suspense } from "react"
import { PageSkeleton } from "@/components/common/page-skeleton"
import { ClipEditor } from "@/features/editor/clip-editor"

export const metadata: Metadata = { title: "Clip editor" }

export default function ClipEditPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <ClipEditor />
    </Suspense>
  )
}
