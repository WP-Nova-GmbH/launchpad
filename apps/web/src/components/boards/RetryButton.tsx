import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

export function RetryButton({ busy, onRetry }: { busy: boolean; onRetry: () => void }) {
  return (
    <Button
      variant="outline"
      size="sm"
      aria-disabled={busy || undefined}
      onClick={() => {
        if (!busy) onRetry();
      }}
    >
      {busy ? <Spinner aria-hidden /> : null}
      {busy ? "Retrying…" : "Retry"}
    </Button>
  );
}
