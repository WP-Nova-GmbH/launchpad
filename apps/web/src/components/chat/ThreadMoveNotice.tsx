import { InfoIcon } from "lucide-react";
import { Alert, AlertDescription } from "../ui/alert";

export function ThreadMoveNotice({ notice }: { readonly notice: string }) {
  return (
    <Alert variant="info" role="note">
      <InfoIcon aria-hidden="true" />
      <AlertDescription>{notice}</AlertDescription>
    </Alert>
  );
}
