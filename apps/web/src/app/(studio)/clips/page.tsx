import type { Metadata } from "next"
import { Suspense } from "react"
import { PageSkeleton } from "@/components/common/page-skeleton"
import { ClipsGallery } from "@/features/clips/clips-gallery"

export const metadata: Metadata = { title: "Clips" }

export default function ClipsPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <ClipsGallery />
    </Suspense>
  )
}
