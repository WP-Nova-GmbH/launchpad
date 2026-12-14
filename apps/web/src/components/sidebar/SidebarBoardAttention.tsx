import { readBoardAttention, type ManagedRelaySession } from "@t3tools/client-runtime/relay";
import {
  attentionCardDetail,
  attentionCardTitle,
  createBoardAttentionStore,
} from "@t3tools/client-runtime/relay/board";
import type { BoardAttentionCard } from "@t3tools/contracts/boards";
import { Link, useLocation, useMatch, useSearch } from "@tanstack/react-router";
import { CircleStopIcon, HandIcon } from "lucide-react";
import { useMemo } from "react";
import { runtime } from "../../lib/runtime";
import { usePolled } from "../boards/boardHooks";
import { openCardNavigation } from "../boards/boardNavigation";
import { useSidebar } from "../ui/sidebar";

export function useBoardAttention(session: ManagedRelaySession) {
  const store = useMemo(
    () =>
      createBoardAttentionStore((signal) =>
        runtime.runPromise(readBoardAttention(session), { signal }),
      ),
    [session],
  );
  const state = usePolled(store);
  return {
    list: state.value,
    cards: state.value?.cards ?? [],
    error: state.error,
    refresh: store.refresh,
  };
}

export function BoardAttentionRow({ card, id }: { card: BoardAttentionCard; id: string }) {
  const { isMobile, setOpenMobile } = useSidebar();
  const onThisBoard = useMatch({
    from: "/workflows/$repositoryId/",
    shouldThrow: false,
    select: (match) => match.params.repositoryId === card.repositoryId,
  });
  const openCardId = useSearch({ strict: false, select: (search) => search.cardId });
  const openedOnBoard = useLocation({
    select: (location) => location.state.cardOpenedOnBoard === true,
  });
  const Icon = card.stopReason ? CircleStopIcon : HandIcon;
  const title = attentionCardTitle(card);
  const detail = attentionCardDetail(card);
  return (
    <li>
      <Link
        id={id}
        to="/workflows/$repositoryId"
        params={{ repositoryId: card.repositoryId }}
        search={{ cardId: card.cardId }}
        title={`${title}\n${detail}`}
        {...(onThisBoard ? openCardNavigation(openCardId, openedOnBoard) : {})}
        activeProps={{ className: "bg-sidebar-row-selected" }}
        className="flex min-w-0 items-start gap-2 rounded-md px-2.5 py-1.5 text-sm text-sidebar-foreground hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-ring"
        onClick={(event) => {
          if (isMobile && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey)
            setOpenMobile(false);
        }}
      >
        <Icon
          aria-hidden
          className={
            card.stopReason
              ? "mt-0.5 size-3.5 shrink-0 text-destructive-foreground"
              : "mt-0.5 size-3.5 shrink-0 text-warning-foreground"
          }
        />
        <span className="min-w-0">
          <span className="block truncate">{title}</span>
          <span className="block truncate text-xs text-sidebar-muted-foreground">{detail}</span>
        </span>
      </Link>
    </li>
  );
}
