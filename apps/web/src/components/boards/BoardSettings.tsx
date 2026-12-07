import { useAtomValue } from "@effect/atom-react";
import {
  boardEditorAtom,
  boardEditorKey,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import {
  BOARD_SNAPSHOT_CARD_LIMIT,
  type Board,
  type BoardSnapshot,
} from "@t3tools/contracts/boards";
import { useLocation } from "@tanstack/react-router";
import { useEffectEvent, useLayoutEffect, useRef } from "react";
import { BoardEditor } from "./BoardEditor";
import type { SelectSettings, SettingsSelection } from "./settingsSelection";
import { BoardIntakeSettings, useIntakeSources } from "./BoardIntakeSettings";
import type { BoardCall } from "./boardHooks";

export const BOARD_INTAKE_TARGET = "board-intake-settings";

function useIntakeTarget(scope: WorkflowScope, sourcesSettled: boolean, onHandled: () => void) {
  const wanted = useLocation({
    select: (location) => location.hash.replace(/^#/, "") === BOARD_INTAKE_TARGET,
  });
  const editors = useAtomValue(boardEditorAtom);
  const ready =
    sourcesSettled &&
    editors.accountId === scope.accountId &&
    !!editors.editors[boardEditorKey(scope)];
  const heading = useRef<HTMLHeadingElement>(null);
  const handled = useEffectEvent(onHandled);
  useLayoutEffect(() => {
    const target = heading.current;
    if (!wanted || !ready || !target) return;
    target.scrollIntoView({ block: "start" });
    target.focus({ preventScroll: true });
    handled();
  }, [wanted, ready]);
  return heading;
}

export function BoardSettings({
  scope,
  call,
  store,
  snapshot,
  selection,
  onSelect,
  onTargetHandled,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  snapshot: BoardSnapshot;
  selection: SettingsSelection;
  onSelect: SelectSettings;
  onTargetHandled: () => void;
}) {
  const intakeSources = useIntakeSources(scope);
  const intakeHeading = useIntakeTarget(
    scope,
    !!intakeSources.snapshot || !!intakeSources.error,
    onTargetHandled,
  );
  const { board } = snapshot;
  if (!board) return null;
  return (
    <div className="flex flex-col gap-6">
      {snapshot.truncated ? (
        <p className="text-sm text-muted-foreground">
          Card counts here cover only the first {BOARD_SNAPSHOT_CARD_LIMIT} open cards. If a stage
          you remove still holds cards, saving is refused.
        </p>
      ) : null}
      <BoardEditor
        scope={scope}
        call={call}
        store={store}
        board={board}
        cards={snapshot.cards}
        selection={selection}
        onSelect={onSelect}
        intakeGrantAvailable={(grantId) =>
          !intakeSources.snapshot ||
          intakeSources.grants.some(({ grant }) => grant.grantId === grantId)
        }
        renderIntake={(landing, registerField, intake) => (
          <BoardIntakeSettings
            frame={{
              scope,
              landing,
              registerField,
              intake,
              heading: { id: BOARD_INTAKE_TARGET, ref: intakeHeading },
            }}
            board={board}
            sources={intakeSources}
          />
        )}
      />
      {board.leftOutWorkflows?.length ? (
        <LeftOutWorkflows workflows={board.leftOutWorkflows} />
      ) : null}
    </div>
  );
}

function LeftOutWorkflows({ workflows }: { workflows: NonNullable<Board["leftOutWorkflows"]> }) {
  return (
    <section aria-labelledby="board-left-out-workflows" className="flex flex-col gap-3">
      <div className="space-y-1">
        <h2 id="board-left-out-workflows" className="text-base font-semibold">
          Workflows left out
        </h2>
        <p className="text-sm text-muted-foreground">
          These workflows did not become stages when this board was created.
        </p>
      </div>
      <ul className="flex flex-col divide-y rounded-lg border">
        {workflows.map((workflow) => (
          <li
            key={`${workflow.name}:${workflow.reason}`}
            className="flex flex-col gap-0.5 px-3 py-2 text-sm"
          >
            <span className="font-medium">{workflow.name}</span>
            <span className="text-muted-foreground">{workflow.reason}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
