"use client"

import Link from "next/link"
import { Plus, Radio } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { PageContainer, PageHeader } from "@/components/common/page-header"
import { EmptyState, QueryView } from "@/components/common/states"
import { useRecordings } from "@/lib/api/queries"
import { formatBytes, formatRelative } from "@/lib/format"
import { RecordingStatusBadge, STOP_REASONS, formatClock } from "./recording-status"

export function RecordingsView() {
  const q = useRecordings()
  return (
    <PageContainer>
      <PageHeader
        title="Recordings"
        description="Live streams captured to this Mac. Finished recordings become projects for processing."
        actions={
          <Button asChild className="bg-destructive text-white hover:bg-destructive/85">
            <Link href="/new/live">
              <Plus /> New recording
            </Link>
          </Button>
        }
      />
      <QueryView
        query={q}
        loading={
          <Card className="space-y-3 p-4">
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="h-12" />
            ))}
          </Card>
        }
        isEmpty={(r) => r.length === 0}
        empty={
          <EmptyState
            icon={Radio}
            title="No recordings yet"
            description="Record a YouTube live stream, an HLS/RTMP stream you control, or stream from OBS straight into ClipForge."
            action={
              <Button asChild>
                <Link href="/new/live">Start a recording</Link>
              </Button>
            }
          />
        }
      >
        {(recs) => (
          <Card className="overflow-hidden p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Recording</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Duration</TableHead>
                  <TableHead className="hidden text-right sm:table-cell">Size</TableHead>
                  <TableHead className="hidden md:table-cell">Result</TableHead>
                  <TableHead className="hidden text-right lg:table-cell">Created</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {recs.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell>
                      <Link href={`/recordings/${r.id}`} className="block max-w-[18rem]">
                        <span className="block truncate font-medium hover:text-primary">{r.title}</span>
                        <span className="text-xs text-muted-foreground">{r.sourceLabel}</span>
                      </Link>
                    </TableCell>
                    <TableCell>
                      <RecordingStatusBadge status={r.status} />
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">{formatClock(r.durationMs)}</TableCell>
                    <TableCell className="hidden text-right text-muted-foreground tabular-nums sm:table-cell">{formatBytes(r.sizeBytes)}</TableCell>
                    <TableCell className="hidden text-xs text-muted-foreground md:table-cell">
                      {r.projectId ? (
                        <Link href={`/projects/${r.projectId}`} className="text-primary hover:underline">
                          Open project
                        </Link>
                      ) : r.stopReason ? (
                        STOP_REASONS[r.stopReason]
                      ) : r.reconnects ? (
                        `${r.reconnects} reconnect(s)`
                      ) : (
                        "—"
                      )}
                    </TableCell>
                    <TableCell className="hidden text-right text-xs text-muted-foreground lg:table-cell">{formatRelative(r.createdAt)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        )}
      </QueryView>
    </PageContainer>
  )
}
