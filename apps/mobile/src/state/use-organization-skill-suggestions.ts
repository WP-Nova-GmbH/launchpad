import { useAtomValue } from "@effect/atom-react";
import {
  createOrganizationSkillSuggestions,
  managedRelaySessionAtom,
  readManagedRelaySnapshotState,
} from "@t3tools/client-runtime/relay";
import { Atom } from "effect/unstable/reactivity";
import { runtimeContextLayer } from "../lib/runtime";

const suggestions = createOrganizationSkillSuggestions(Atom.runtime(runtimeContextLayer));
export function useOrganizationSkillSuggestions(open: boolean, organizationId?: string) {
  const session = useAtomValue(managedRelaySessionAtom);
  const result = useAtomValue(
    suggestions(open ? (session?.accountId ?? null) : null, organizationId),
  );
  const snapshot = readManagedRelaySnapshotState(result);
  return snapshot.error ? { ...snapshot, data: null } : snapshot;
}
