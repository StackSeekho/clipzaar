import type { Metadata } from "next"
import { UploadImport } from "@/features/ingest/upload-import"

export const metadata: Metadata = { title: "Upload a video" }

export default function UploadPage() {
  return <UploadImport />
}
