import type { PolledStore } from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board, BoardSnapshot } from "@t3tools/contracts/boards";
import { BoardEditor } from "./BoardEditor";
import { BoardIntakeSettings } from "./BoardIntakeSettings";
import type { BoardCall } from "./boardHooks";

export function BoardSettings({
  scope,
  call,
  store,
  snapshot,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  snapshot: BoardSnapshot;
}) {
  const { board } = snapshot;
  if (!board) return null;
  return (
    <div className="flex flex-col gap-8">
      <section aria-labelledby="board-stages-settings" className="flex flex-col gap-3">
        <h2 id="board-stages-settings" className="text-base font-semibold">
          Stages
        </h2>
        <BoardEditor scope={scope} call={call} store={store} board={board} cards={snapshot.cards} />
      </section>
      <section aria-labelledby="board-intake-settings" className="flex flex-col gap-3">
        <div className="space-y-1">
          <h2 id="board-intake-settings" className="text-base font-semibold">
            Intake
          </h2>
          <p className="text-sm text-muted-foreground">
            Linear issues that match become cards in the landing stage.
          </p>
        </div>
        <BoardIntakeSettings scope={scope} call={call} store={store} board={board} />
      </section>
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
