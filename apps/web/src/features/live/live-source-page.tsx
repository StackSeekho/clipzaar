"use client"

import { isMockMode } from "@/lib/api/client"
import { LiveImportMock } from "@/features/ingest/live-import-mock"
import { LiveRecordingForm } from "./recording-form"

/** Real recorder against the backend; the Phase 1 design preview in mock mode. */
export function LiveSourcePage() {
  return isMockMode ? <LiveImportMock /> : <LiveRecordingForm />
}
