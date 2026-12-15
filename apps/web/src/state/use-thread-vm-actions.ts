import { useEffect, useMemo, useSyncExternalStore } from "react";
import { createThreadVmActionController } from "@t3tools/client-runtime/relay/threadVmActionController";
import { vmActionStoragePrefix } from "@t3tools/client-runtime/relay/threadVmActionSubmission";
export function useThreadVmActionJournal(
  ...input: Parameters<typeof createThreadVmActionController>
) {
  const [journal, session, relayUrl, submit] = input;
  const controller = useMemo(
    () => createThreadVmActionController(journal, session, relayUrl, submit),
    [journal, session, relayUrl, submit],
  );
  useEffect(controller.mount, [controller]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const refresh = ({ key }: StorageEvent) => {
      if (key === null || key.startsWith(vmActionStoragePrefix)) void controller.refresh();
    };
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, [controller]);
  return {
    ...useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot),
    run: controller.run,
  };
}
