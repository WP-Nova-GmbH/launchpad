import {
  setDefaultRoute,
  setStageRoutes,
  stageDisplayName,
  type BoardDraft,
} from "@t3tools/client-runtime/relay/board";
import type { BoardStage } from "@t3tools/contracts/boards";
import { ArrowRightIcon, CheckIcon, PlusIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import { useId, useRef, type RefObject } from "react";
import { Badge } from "../ui/badge";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import styles from "./stageFlow.module.css";

function RouteChip({
  name,
  isDefault,
  earlier,
  disabled,
  afterRemove,
  onMakeDefault,
  onRemove,
}: {
  name: string;
  isDefault: boolean;
  earlier: boolean;
  disabled: boolean;
  afterRemove: RefObject<HTMLButtonElement | null>;
  onMakeDefault: () => void;
  onRemove: () => void;
}) {
  const removed = useRef(false);
  const Icon = earlier ? Undo2Icon : ArrowRightIcon;
  return (
    <Menu
      onOpenChange={(open) => {
        if (open) removed.current = false;
      }}
    >
      <MenuTrigger
        disabled={disabled}
        render={
          <button type="button" className={styles.route} data-default={isDefault || undefined} />
        }
      >
        <Icon aria-hidden />
        {name}
        {isDefault ? (
          <Badge variant="info" size="sm">
            Default
          </Badge>
        ) : null}
      </MenuTrigger>
      <MenuPopup
        align="start"
        finalFocus={() => (removed.current ? (afterRemove.current ?? true) : true)}
      >
        <MenuItem disabled={isDefault} onClick={onMakeDefault}>
          <CheckIcon aria-hidden />
          Make default
        </MenuItem>
        <MenuItem
          variant="destructive"
          onClick={() => {
            removed.current = true;
            onRemove();
          }}
        >
          <Trash2Icon aria-hidden />
          Remove route
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

export function StageExits({
  draft,
  stage,
  disabled,
  onChange,
}: {
  draft: BoardDraft;
  stage: BoardStage;
  disabled: boolean;
  onChange: (draft: BoardDraft) => void;
}) {
  const id = useId();
  const addRoute = useRef<HTMLButtonElement>(null);
  const position = draft.stages.findIndex((entry) => entry.stageId === stage.stageId);
  const routes = draft.stages.flatMap((entry, index) =>
    stage.routes.includes(entry.stageId) ? [{ ...entry, earlier: index < position }] : [],
  );
  const others = draft.stages.filter(
    (entry) => entry.stageId !== stage.stageId && !stage.routes.includes(entry.stageId),
  );
  const setRoutes = (next: ReadonlyArray<string>) =>
    onChange(setStageRoutes(draft, stage.stageId, next));
  const who = stage.steps.some((step) => step.kind === "review")
    ? "Picked by the agent, or by you at the Review."
    : "Picked by the agent.";
  return (
    <section className={styles.card} aria-labelledby={id}>
      <h3 id={id} className="font-medium text-sm">
        Then the card moves to
      </h3>
      <p className="text-muted-foreground text-xs">
        {routes.length > 0 ? who : "No routes yet. Add one so the agent can send cards on."}
      </p>
      <ul className={styles.routes}>
        {routes.map((route) => (
          <li key={route.stageId}>
            <RouteChip
              name={stageDisplayName(route.name)}
              isDefault={route.stageId === stage.defaultRoute}
              earlier={route.earlier}
              disabled={disabled}
              afterRemove={addRoute}
              onMakeDefault={() => onChange(setDefaultRoute(draft, stage.stageId, route.stageId))}
              onRemove={() => setRoutes(stage.routes.filter((entry) => entry !== route.stageId))}
            />
          </li>
        ))}
        <li>
          <Menu>
            <MenuTrigger
              ref={addRoute}
              disabled={disabled || others.length === 0}
              aria-label="Add route"
              render={<button type="button" className={styles.addRoute} />}
            >
              <PlusIcon aria-hidden />
              Route
            </MenuTrigger>
            <MenuPopup align="start">
              {others.map((other) => (
                <MenuItem
                  key={other.stageId}
                  onClick={() => setRoutes([...stage.routes, other.stageId])}
                >
                  {stageDisplayName(other.name)}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        </li>
      </ul>
    </section>
  );
}
