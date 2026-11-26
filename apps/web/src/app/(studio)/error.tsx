"use client"

import { PageContainer } from "@/components/common/page-header"
import { ErrorState } from "@/components/common/states"

export default function StudioError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <PageContainer>
      <ErrorState error={error} onRetry={reset} title="This screen crashed" />
    </PageContainer>
  )
}
