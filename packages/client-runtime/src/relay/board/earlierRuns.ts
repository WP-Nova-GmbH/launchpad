import type {
  RepositoryWorkflowJobSummary,
  WorkflowJobPage,
  WorkflowJobPageQuery,
} from "@t3tools/contracts/workflows";
import { boardRequestError } from "./operations.ts";

type EarlierRun = RepositoryWorkflowJobSummary;
export type EarlierRunsQuery = Pick<WorkflowJobPageQuery, "view" | "cursor"> & {
  readonly view: "active" | "history";
};

export interface EarlierRunsState {
  readonly jobs: ReadonlyArray<EarlierRun>;
  readonly hasMore: boolean;
  readonly loaded: boolean;
  readonly pending: boolean;
  readonly error: string | null;
}

interface EarlierRunPages {
  readonly active: ReadonlyArray<EarlierRun> | null;
  readonly history: ReadonlyArray<EarlierRun>;
  readonly cursor: string | null;
  readonly done: boolean;
}

const newestFirst = (left: EarlierRun, right: EarlierRun) =>
  Date.parse(right.createdAt) - Date.parse(left.createdAt) ||
  (right.jobId > left.jobId ? 1 : right.jobId < left.jobId ? -1 : 0);

function earlierRunsInOrder({ active, history, done }: EarlierRunPages) {
  const settled = new Set(history.map((job) => job.jobId));
  const oldestLoaded = history.at(-1);
  const running = (active ?? []).filter(
    (job) =>
      !settled.has(job.jobId) && (done || !oldestLoaded || newestFirst(job, oldestLoaded) < 0),
  );
  return [...running, ...history].sort(newestFirst);
}

const unique = (jobs: ReadonlyArray<EarlierRun>) => [
  ...new Map(jobs.map((job) => [job.jobId, job])).values(),
];

export function createEarlierRuns(readPage: (query: EarlierRunsQuery) => Promise<WorkflowJobPage>) {
  let pages: EarlierRunPages = { active: null, history: [], cursor: null, done: false };
  let state: EarlierRunsState = {
    jobs: [],
    hasMore: true,
    loaded: false,
    pending: false,
    error: null,
  };
  const listeners = new Set<() => void>();
  const publish = (next: EarlierRunsState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const readActive = async () => {
    const jobs: Array<EarlierRun> = [];
    let cursor: string | null = null;
    do {
      const page: WorkflowJobPage = await readPage({
        view: "active",
        ...(cursor === null ? {} : { cursor }),
      });
      jobs.push(...page.jobs);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return jobs;
  };
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async loadMore() {
      if (state.pending || (pages.done && pages.active)) return;
      publish({ ...state, pending: true, error: null });
      try {
        const active = pages.active ?? (await readActive());
        const page = pages.done
          ? { jobs: [], nextCursor: null }
          : await readPage({
              view: "history",
              ...(pages.cursor === null ? {} : { cursor: pages.cursor }),
            });
        pages = {
          active,
          history: unique([...pages.history, ...page.jobs]),
          cursor: page.nextCursor,
          done: page.nextCursor === null,
        };
        publish({
          jobs: earlierRunsInOrder(pages),
          hasMore: !pages.done,
          loaded: true,
          pending: false,
          error: null,
        });
      } catch (cause) {
        publish({
          ...state,
          pending: false,
          error: boardRequestError(cause, "Could not load earlier runs."),
        });
      }
    },
  };
}
