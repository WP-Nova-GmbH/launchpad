import { useCallback, useLayoutEffect, useRef, useState } from "react";

export type RegisterField = (field: string, node: HTMLElement | null) => void;
export type RequestFocus = (...fields: ReadonlyArray<string | HTMLElement>) => void;

const focusable = (node: HTMLElement | undefined) =>
  node?.isConnected && !node.matches(':disabled, [aria-disabled="true"]') ? node : undefined;

export function useFieldFocus() {
  const fields = useRef(new Map<string, HTMLElement>());
  const pending = useRef<ReadonlyArray<string | HTMLElement> | null>(null);
  const [, setRequests] = useState(0);
  const registerField = useCallback<RegisterField>((field, node) => {
    if (node) fields.current.set(field, node);
    else fields.current.delete(field);
  }, []);
  const requestFocus = useCallback<RequestFocus>((...candidates) => {
    pending.current = candidates;
    setRequests((count) => count + 1);
  }, []);
  useLayoutEffect(() => {
    const candidates = pending.current;
    if (!candidates) return;
    pending.current = null;
    for (const field of candidates) {
      const node = focusable(typeof field === "string" ? fields.current.get(field) : field);
      if (!node) continue;
      node.focus();
      return;
    }
  });
  return { registerField, requestFocus };
}

export type FieldFocus = ReturnType<typeof useFieldFocus>;
