import { stepDisplayName } from "@t3tools/client-runtime/relay/board";
import { workflowPublishingPrerequisites, type WorkflowStep } from "@t3tools/contracts/workflows";
import {
  AlertCircleIcon,
  BotIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  PlusIcon,
  UploadIcon,
  UserRoundCheckIcon,
} from "lucide-react";
import { Fragment, useId } from "react";
import { useMenuFocusHandoff } from "../../hooks/useMenuFocusHandoff";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import styles from "./stageFlow.module.css";
import { stepKinds, type StepKind } from "./stageSteps";

export const stepKindIcons = {
  agent: BotIcon,
  conversation: MessagesSquareIcon,
  input: MessageSquareIcon,
  review: UserRoundCheckIcon,
  push: UploadIcon,
  open_pull_request: PullRequestGlyph.pullRequest,
} satisfies Record<StepKind, unknown>;

export function stepKindOf(step: WorkflowStep): StepKind {
  if (step.kind === "action") return step.action === "push" ? "push" : "open_pull_request";
  if (step.kind === "agent" && step.conversation) return "conversation";
  return step.kind;
}

function insertAdvisory(kind: StepKind, steps: ReadonlyArray<WorkflowStep>, index: number) {
  const { agent, push } = workflowPublishingPrerequisites(steps, index);
  if (kind === "review" || kind === "push") return agent ? null : "Needs an earlier Agent step.";
  if (kind !== "open_pull_request") return null;
  if (!agent) return "Needs an Agent followed by Push branch.";
  return push ? null : `Needs Push branch after step ${steps.indexOf(agent) + 1}.`;
}

export function StageInsertMenu({
  steps,
  afterId,
  disabled,
  label,
  first = false,
  triggerRef,
  onInsert,
}: {
  steps: ReadonlyArray<WorkflowStep>;
  afterId: string | null;
  disabled: boolean;
  label: string;
  first?: boolean;
  triggerRef?: ((node: HTMLElement | null) => void) | undefined;
  onInsert: (kind: StepKind, index: number) => void;
}) {
  const contextId = useId();
  const menuFocus = useMenuFocusHandoff();
  const index = afterId === null ? 0 : steps.findIndex((step) => step.id === afterId) + 1;
  return (
    <Menu onOpenChange={menuFocus.onOpenChange}>
      <MenuTrigger
        ref={triggerRef}
        disabled={disabled}
        aria-label={first ? undefined : label}
        render={
          first ? (
            <Button type="button" variant="outline" size="sm" />
          ) : (
            <button type="button" className={styles.insert} />
          )
        }
      >
        <PlusIcon aria-hidden />
        {first ? "Add a first step" : null}
      </MenuTrigger>
      <MenuPopup align="center" aria-describedby={contextId} finalFocus={menuFocus.finalFocus}>
        <InsertStepOptions
          steps={steps}
          index={index}
          contextId={contextId}
          onChoose={(kind) => {
            menuFocus.handOff();
            onInsert(kind, index);
          }}
        />
      </MenuPopup>
    </Menu>
  );
}

function InsertStepOptions({
  steps,
  index,
  contextId,
  onChoose,
}: {
  steps: ReadonlyArray<WorkflowStep>;
  index: number;
  contextId: string;
  onChoose: (kind: StepKind) => void;
}) {
  const previous = steps[index - 1];
  return (
    <div className="w-[min(22rem,calc(100vw-2rem))]">
      <div className="space-y-0.5 px-2 py-1.5">
        <p className="font-medium text-sm">Add a step</p>
        <p id={contextId} className="wrap-anywhere text-muted-foreground text-xs">
          {previous
            ? `After step ${index}: ${stepDisplayName(previous.title)}`
            : "As the first step"}
        </p>
      </div>
      <MenuSeparator />
      {stepKinds.map(({ kind, label: kindLabel, detail }) => {
        const Icon = stepKindIcons[kind];
        const advisory = insertAdvisory(kind, steps, index);
        return (
          <Fragment key={kind}>
            {kind === "push" ? <MenuSeparator /> : null}
            <MenuItem
              className="items-start"
              label={kindLabel}
              aria-describedby={`${contextId}-${kind}`}
              onClick={() => onChoose(kind)}
            >
              <Icon aria-hidden className="mt-0.5" />
              <span className="grid min-w-0 gap-0.5 py-0.5">
                <span>{kindLabel}</span>
                <span id={`${contextId}-${kind}`} className="grid gap-0.5 text-xs">
                  <span className="text-muted-foreground">{detail}</span>
                  {advisory ? (
                    <span className="flex items-start gap-1 wrap-anywhere text-warning-foreground">
                      <AlertCircleIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
                      {advisory}
                    </span>
                  ) : null}
                </span>
              </span>
            </MenuItem>
          </Fragment>
        );
      })}
    </div>
  );
}
