import { boardRequestError } from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { WorkflowVmModelCatalog } from "@t3tools/contracts/workflows";
import { useEffect, useState } from "react";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import type { BoardCall } from "./boardHooks";
import { RetryButton } from "./RetryButton";

type VmModelsLoad = {
  readonly repositoryId: string;
  readonly attempt: number;
  readonly catalog: WorkflowVmModelCatalog | null;
  readonly error: string | null;
};

export function useVmModels(call: BoardCall, repositoryId: WorkflowScope["repositoryId"]) {
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<VmModelsLoad | null>(null);
  useEffect(() => {
    let current = true;
    call((client, token) => client.readVmModels({ clerkToken: token, repositoryId })).then(
      (catalog) => {
        if (current) setLoad({ repositoryId, attempt, catalog, error: null });
      },
      (cause) => {
        if (current)
          setLoad({
            repositoryId,
            attempt,
            catalog: null,
            error: boardRequestError(cause, "Could not load VM models. Try again."),
          });
      },
    );
    return () => {
      current = false;
    };
  }, [call, repositoryId, attempt]);
  const loaded = load?.repositoryId === repositoryId ? load : null;
  return {
    catalog: loaded?.catalog ?? null,
    loading: loaded?.attempt !== attempt,
    error: loaded?.error ?? null,
    retry: () => setAttempt((count) => count + 1),
  };
}

export type VmModels = ReturnType<typeof useVmModels>;

export function VmModelsError({ models }: { models: VmModels }) {
  if (!models.error) return null;
  return (
    <WorkflowAlert
      title="Could not load VM models"
      variant="warning"
      actions={<RetryButton busy={models.loading} onRetry={models.retry} />}
    >
      {models.error} Steps that choose a model can’t be checked until they load.
    </WorkflowAlert>
  );
}
