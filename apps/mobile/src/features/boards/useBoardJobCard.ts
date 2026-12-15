import type { BoardIssue } from "@t3tools/contracts/boards";
import type { RelayRepositoryId } from "@t3tools/contracts/relay";
import { useEffect, useState } from "react";
import type { BoardCall } from "./boardRelay";

export function useBoardJobCardIssue(
  call: BoardCall,
  repositoryId: RelayRepositoryId | undefined,
  cardId: string | undefined,
): BoardIssue | null {
  const key = repositoryId && cardId ? `${repositoryId}:${cardId}` : null;
  const [loaded, setLoaded] = useState<{ readonly key: string; readonly issue: BoardIssue } | null>(
    null,
  );
  useEffect(() => {
    if (!key || !repositoryId || !cardId) return;
    let current = true;
    call((client, clerkToken) => client.readBoardCard({ clerkToken, repositoryId, cardId })).then(
      (detail) => {
        if (current) setLoaded({ key, issue: detail.card.issue });
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [call, cardId, key, repositoryId]);
  return loaded?.key === key ? loaded.issue : null;
}

export const issueLine = (identifier: string | undefined, title: string | undefined) =>
  [identifier, title].filter(Boolean).join(": ");
