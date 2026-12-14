import { privateVmOptionDetail } from "@t3tools/client-runtime/relay/threadRunOn";
import type { EnvironmentId } from "@t3tools/contracts";
import { ScaleIcon } from "lucide-react";
import { memo, useMemo } from "react";

import type { EnvironmentOption } from "./BranchToolbar.logic";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { useComposerMenuProps } from "./chat/composerEventScope";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "./ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

export const PRIVATE_VM_DRAFT_TARGET = "new-private-vm";
const PRIVATE_VM_DRAFT_LABEL = "New private VM";

export interface PrivateVmDraftOption {
  readonly selected: boolean;
  readonly sourceLabel: string;
  readonly disabledReason: string | null;
  readonly driver?: string | undefined;
  readonly startBranch?: string | undefined;
  readonly onSelect: () => void;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
}

export const privateVmDraftLabel = (option: PrivateVmDraftOption) =>
  option.startBranch ? `${PRIVATE_VM_DRAFT_LABEL} · ${option.startBranch}` : PRIVATE_VM_DRAFT_LABEL;

export function PrivateVmDraftOptionContent({
  sourceLabel,
  disabledReason,
  driver,
}: Pick<PrivateVmDraftOption, "sourceLabel" | "disabledReason" | "driver">) {
  return (
    <span className="flex min-w-0 items-start gap-1.5">
      <EnvironmentMachineIcon kind="cloud" className="mt-0.5 size-3" aria-hidden="true" />
      <span className="min-w-0">
        <span className="block">{PRIVATE_VM_DRAFT_LABEL}</span>
        <span className="block max-w-56 whitespace-normal text-xs text-muted-foreground">
          {disabledReason ?? privateVmOptionDetail(sourceLabel, driver)}
        </span>
      </span>
    </span>
  );
}

interface BranchToolbarEnvironmentSelectorProps {
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  envLocked: boolean;
  environmentId: EnvironmentId;
  availableEnvironments: readonly EnvironmentOption[];
  privateVmOption?: PrivateVmDraftOption | undefined;
  // Absent when there is only one environment to show: the indicator still
  // renders (as a static label) so remote projects are always identifiable.
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
}

export const BranchToolbarEnvironmentSelector = memo(function BranchToolbarEnvironmentSelector({
  autoEnvironmentLabel,
  onAutoEnvironment,
  envLocked,
  environmentId,
  availableEnvironments,
  onEnvironmentChange,
  privateVmOption,
}: BranchToolbarEnvironmentSelectorProps) {
  const composerFloatingLayerProps = useComposerMenuProps();
  const activeEnvironment = useMemo(() => {
    return availableEnvironments.find((env) => env.environmentId === environmentId) ?? null;
  }, [availableEnvironments, environmentId]);
  const privateVmSelected = privateVmOption?.selected === true;
  const currentLabel = privateVmSelected
    ? privateVmDraftLabel(privateVmOption)
    : (autoEnvironmentLabel ?? activeEnvironment?.label ?? "Run on");

  const environmentItems = useMemo(
    () => [
      ...(onAutoEnvironment
        ? [{ value: "auto", label: autoEnvironmentLabel ?? "Auto balance" }]
        : []),
      ...availableEnvironments.map((env) => ({
        value: env.environmentId,
        label: env.label,
      })),
      ...(privateVmOption
        ? [{ value: PRIVATE_VM_DRAFT_TARGET, label: PRIVATE_VM_DRAFT_LABEL }]
        : []),
    ],
    [availableEnvironments, autoEnvironmentLabel, onAutoEnvironment, privateVmOption],
  );

  // The static label carries the xs control's height (h-7 sm:h-6) as well as
  // its padding: the composer context strip has no min-height of its own, and
  // the glass seam joining it to the composer assumes a fixed strip height, so
  // a shorter label would drag the seam out of line whenever this label is the
  // only thing in the strip.
  if (envLocked || (!onEnvironmentChange && !privateVmOption)) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={<span />}
          className="inline-flex h-7 min-w-0 max-w-full items-center gap-1 border border-transparent px-1.75 font-normal text-muted-foreground/70 text-xs sm:h-6"
          data-composer-context-control
        >
          <EnvironmentMachineIcon
            kind={privateVmSelected ? "cloud" : (activeEnvironment?.machine ?? "server")}
            className="size-3 shrink-0"
          />
          <span
            data-composer-label
            className="min-w-0 max-w-[240px] group-data-[compact]/composer-context:max-w-0"
          >
            <span
              data-composer-label-motion
              className="block w-full min-w-0 max-w-[240px] truncate transition-opacity duration-180 ease-drawer group-data-[compact]/composer-context:opacity-0 motion-reduce:transition-none"
            >
              {currentLabel}
            </span>
          </span>
        </TooltipTrigger>
        <TooltipPopup>{currentLabel}</TooltipPopup>
      </Tooltip>
    );
  }

  return (
    <Select
      modal={false}
      onOpenChange={privateVmOption?.onOpenChange}
      value={
        privateVmSelected ? PRIVATE_VM_DRAFT_TARGET : autoEnvironmentLabel ? "auto" : environmentId
      }
      onValueChange={(value) => {
        if (value === PRIVATE_VM_DRAFT_TARGET) {
          if (privateVmOption?.disabledReason === null) privateVmOption.onSelect();
        } else if (value === "auto") {
          onAutoEnvironment?.();
        } else {
          onEnvironmentChange?.(value as EnvironmentId);
        }
      }}
      items={environmentItems}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <SelectTrigger
              variant="ghost"
              size="xs"
              className="min-w-0 max-w-full"
              aria-label="Run on"
              data-composer-shortcut="composer.host"
              data-composer-context-control
            />
          }
        >
          {!privateVmSelected && autoEnvironmentLabel ? (
            <ScaleIcon className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <EnvironmentMachineIcon
              kind={privateVmSelected ? "cloud" : (activeEnvironment?.machine ?? "server")}
              className="size-3 shrink-0"
            />
          )}
          <span
            data-composer-label
            className="min-w-0 max-w-[240px] group-data-[compact]/composer-context:max-w-0"
          >
            <span
              data-composer-label-motion
              className="block w-full min-w-0 max-w-[240px] truncate transition-opacity duration-180 ease-drawer group-data-[compact]/composer-context:opacity-0 motion-reduce:transition-none"
            >
              <SelectValue />
            </span>
          </span>
        </TooltipTrigger>
        <TooltipPopup>{currentLabel}</TooltipPopup>
      </Tooltip>
      <SelectPopup alignItemWithTrigger={false} {...composerFloatingLayerProps}>
        <SelectGroup>
          <SelectGroupLabel>Run on</SelectGroupLabel>
          {onAutoEnvironment && (
            <SelectItem
              value="auto"
              onClick={() => {
                if (autoEnvironmentLabel) onAutoEnvironment?.();
              }}
            >
              <span className="inline-flex items-center gap-1.5">
                <ScaleIcon className="size-3" aria-hidden="true" />
                {autoEnvironmentLabel ?? "Auto balance"}
              </span>
            </SelectItem>
          )}
          {availableEnvironments.map((env) => (
            <SelectItem
              key={env.environmentId}
              value={env.environmentId}
              disabled={!onEnvironmentChange}
            >
              <span className="inline-flex items-center gap-1.5">
                <EnvironmentMachineIcon kind={env.machine} className="size-3" />
                {env.label}
              </span>
            </SelectItem>
          ))}
          {privateVmOption && (
            <SelectItem
              value={PRIVATE_VM_DRAFT_TARGET}
              label={PRIVATE_VM_DRAFT_LABEL}
              disabled={privateVmOption.disabledReason !== null}
              onClick={() => {
                if (privateVmSelected && privateVmOption.disabledReason === null)
                  privateVmOption.onSelect();
              }}
            >
              <PrivateVmDraftOptionContent {...privateVmOption} />
            </SelectItem>
          )}
        </SelectGroup>
      </SelectPopup>
    </Select>
  );
});
