import { FlaskConical } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"

/** Marks UI that still runs on mock data while the rest of the app uses the real backend. */
export function PreviewNotice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Alert className="border-info/40 bg-info/5">
      <FlaskConical className="text-info" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  )
}
