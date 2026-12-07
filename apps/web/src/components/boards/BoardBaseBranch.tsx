import { useId } from "react";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import type { RegisterField } from "./useFieldFocus";

export const BASE_BRANCH_FIELDS = ["baseBranch", "baseBranch:mode"];

export function BoardBaseBranch({
  baseBranch,
  disabled,
  registerField,
  onChange,
}: {
  baseBranch: string | null;
  disabled: boolean;
  registerField: RegisterField;
  onChange: (branch: string | null) => void;
}) {
  const id = useId();
  const specific = baseBranch !== null;
  return (
    <div
      role="group"
      aria-labelledby={id}
      className="flex flex-wrap items-center justify-end gap-2"
    >
      <span id={id} className="text-muted-foreground text-xs">
        Base branch
      </span>
      <div className="w-40">
        <Select
          value={specific ? "specific" : "default"}
          disabled={disabled}
          onValueChange={(value) => onChange(value === "specific" ? (baseBranch ?? "") : null)}
        >
          <SelectTrigger
            size="compact"
            aria-labelledby={id}
            ref={(node) => registerField("baseBranch:mode", node)}
          >
            <SelectValue>{specific ? "Specific branch" : "Repository default"}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="default">Repository default</SelectItem>
            <SelectItem value="specific">Specific branch</SelectItem>
          </SelectPopup>
        </Select>
      </div>
      {specific ? (
        <div className="w-48">
          <Input
            size="compact"
            ref={(node) => registerField("baseBranch", node)}
            value={baseBranch}
            disabled={disabled}
            placeholder="Branch name"
            aria-label="Branch name"
            aria-required="true"
            aria-invalid={!baseBranch.trim() || undefined}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            onChange={(event) => onChange(event.target.value)}
          />
        </div>
      ) : null}
    </div>
  );
}
