import {
  setDefaultRoute,
  setStageRoutes,
  stageDisplayName,
} from "@t3tools/client-runtime/relay/board";
import type { BoardStage } from "@t3tools/contracts/boards";
import { ArrowRightIcon, CheckIcon, PlusIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import { useId, useRef } from "react";
import { Badge } from "../ui/badge";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import type { StageEdit } from "./BoardMapStageMenu";
import styles from "./stageFlow.module.css";

function RouteChip({
  name,
  isDefault,
  earlier,
  disabled,
  triggerRef,
  onMakeDefault,
  onRemove,
}: {
  name: string;
  isDefault: boolean;
  earlier: boolean;
  disabled: boolean;
  triggerRef: (node: HTMLElement | null) => void;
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
        ref={triggerRef}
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
      <MenuPopup align="start" finalFocus={() => !removed.current}>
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

const routeField = (from: string, to: string) => `route:${from}:${to}`;

export function StageExits({ stage, edit }: { stage: BoardStage; edit: StageEdit }) {
  const { draft, disabled, registerField, requestFocus, onChange } = edit;
  const id = useId();
  const added = useRef(false);
  const addRoute = routeField(stage.stageId, "add");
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
              triggerRef={(node) => registerField(routeField(stage.stageId, route.stageId), node)}
              onMakeDefault={() => onChange(setDefaultRoute(draft, stage.stageId, route.stageId))}
              onRemove={() => {
                setRoutes(stage.routes.filter((entry) => entry !== route.stageId));
                requestFocus(addRoute);
              }}
            />
          </li>
        ))}
        <li>
          <Menu
            onOpenChange={(open) => {
              if (open) added.current = false;
            }}
          >
            <MenuTrigger
              ref={(node) => registerField(addRoute, node)}
              disabled={disabled || others.length === 0}
              aria-label="Add route"
              render={<button type="button" className={styles.addRoute} />}
            >
              <PlusIcon aria-hidden />
              Route
            </MenuTrigger>
            <MenuPopup align="start" finalFocus={() => !added.current}>
              {others.map((other) => (
                <MenuItem
                  key={other.stageId}
                  onClick={() => {
                    added.current = true;
                    setRoutes([...stage.routes, other.stageId]);
                    requestFocus(addRoute, routeField(stage.stageId, other.stageId));
                  }}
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
