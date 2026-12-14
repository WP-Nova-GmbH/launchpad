import {
  addStage,
  moveStage,
  removeStage,
  stageDisplayName,
  type BoardDraft,
} from "@t3tools/client-runtime/relay/board";
import { BOARD_MAX_STAGES } from "@t3tools/contracts/boards";
import { ArrowLeftIcon, ArrowRightIcon, EllipsisIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useId } from "react";
import { useMenuFocusHandoff } from "../../hooks/useMenuFocusHandoff";
import { randomUUID } from "../../lib/utils";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { ADD_STAGE_FIELD, stageField } from "./fieldKeys";
import type { RegisterField, RequestFocus } from "./useFieldFocus";

export const cardCount = (count: number) => `${count} open ${count === 1 ? "card" : "cards"}`;

export type StageEdit = {
  draft: BoardDraft;
  disabled: boolean;
  registerField: RegisterField;
  requestFocus: RequestFocus;
  onChange: (draft: BoardDraft) => void;
};

export type StageMenuProps = StageEdit & {
  openCards: number;
  selected: boolean;
  onSelect: (stageId: string) => Promise<void>;
};

export function addStageAndFocus(
  {
    draft,
    requestFocus,
    onSelect,
    onChange,
  }: Pick<StageMenuProps, "draft" | "requestFocus" | "onSelect" | "onChange">,
  afterStageId?: string,
) {
  const stageId = randomUUID();
  onChange(addStage(draft, stageId, afterStageId));
  void onSelect(stageId).then(() => requestFocus(stageField(stageId, "select")));
}

function stageMenuActions(stageId: string, props: StageMenuProps) {
  const { draft, selected, requestFocus, onSelect, onChange } = props;
  const index = draft.stages.findIndex((stage) => stage.stageId === stageId);
  return {
    move: (offset: -1 | 1) => onChange(moveStage(draft, stageId, offset)),
    addAfter: () => addStageAndFocus(props, stageId),
    remove: () => {
      const neighbours = [draft.stages[index + 1], draft.stages[index - 1]].flatMap((entry) =>
        entry ? [entry.stageId] : [],
      );
      onChange(removeStage(draft, stageId));
      if (selected && neighbours[0]) void onSelect(neighbours[0]);
      requestFocus(
        ...neighbours.map((neighbour) => stageField(neighbour, "select")),
        ADD_STAGE_FIELD,
      );
    },
  };
}

export function BoardMapStageMenu({ stageId, ...props }: StageMenuProps & { stageId: string }) {
  const { draft, openCards, disabled, registerField } = props;
  const reasonId = useId();
  const menuFocus = useMenuFocusHandoff();
  const index = draft.stages.findIndex((stage) => stage.stageId === stageId);
  const name = stageDisplayName(draft.stages[index]?.name ?? "");
  const actions = stageMenuActions(stageId, props);
  const blocked = openCards > 0;
  const leaving = (action: () => void) => () => {
    menuFocus.handOff();
    action();
  };
  return (
    <Menu onOpenChange={menuFocus.onOpenChange}>
      <MenuTrigger
        disabled={disabled}
        ref={(node) => registerField(stageField(stageId, "menu"), node)}
        render={
          <Button type="button" variant="ghost" size="icon-xs" aria-label={`${name} actions`} />
        }
      >
        <EllipsisIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup align="start" finalFocus={menuFocus.finalFocus}>
        <MenuItem disabled={index === 0} onClick={() => actions.move(-1)}>
          <ArrowLeftIcon aria-hidden />
          Move left
        </MenuItem>
        <MenuItem disabled={index === draft.stages.length - 1} onClick={() => actions.move(1)}>
          <ArrowRightIcon aria-hidden />
          Move right
        </MenuItem>
        <MenuItem
          disabled={draft.stages.length >= BOARD_MAX_STAGES}
          onClick={leaving(actions.addAfter)}
        >
          <PlusIcon aria-hidden />
          Add stage after
        </MenuItem>
        <MenuItem
          variant="destructive"
          disabled={blocked || draft.stages.length === 1}
          aria-describedby={blocked ? reasonId : undefined}
          onClick={leaving(actions.remove)}
        >
          <Trash2Icon aria-hidden />
          <span className="grid min-w-0 flex-1 gap-0.5 py-0.5">
            <span>Remove stage</span>
            {blocked ? (
              <span id={reasonId} className="text-muted-foreground text-xs">
                Still holds {cardCount(openCards)}. Move {openCards === 1 ? "it" : "them"} to
                another stage first.
              </span>
            ) : null}
          </span>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
