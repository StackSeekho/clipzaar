"use client"


import Link from "next/link"
import { Compass } from "lucide-react"
import { Button } from "@/components/ui/button"
import { PageContainer } from "@/components/common/page-header"
import { EmptyState } from "@/components/common/states"

export default function NotFound() {
  return (
    <PageContainer>
      <EmptyState
        icon={Compass}
        title="Page not found"
        description="That screen doesn't exist in ClipForge."
        action={
          <Button asChild>
            <Link href="/">Back to dashboard</Link>
          </Button>
        }
      />
    </PageContainer>
  )
}
