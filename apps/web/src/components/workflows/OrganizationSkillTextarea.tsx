import { useId, useRef, useState } from "react";
import {
  canSelectOrganizationSkill,
  organizationSkillLimitMessage,
  insertOrganizationSkill,
  matchOrganizationSkills,
  organizationSkillTrigger,
  remainingOrganizationSkills,
} from "@t3tools/client-runtime/organizationSkillMentions";
import { useOrganizationSkillSuggestions } from "../../cloud/managedRelayState";
import { Textarea, type TextareaProps } from "../ui/textarea";

type Props = Omit<TextareaProps, "onChange" | "value"> & {
  organizationId?: string | undefined;
  value: string;
  organizationSkills?: readonly string[] | undefined;
  onEdit: (text: string, skills: readonly string[]) => void;
};

export function OrganizationSkillTextarea({
  value,
  organizationSkills,
  organizationId,
  onEdit,
  ...props
}: Props) {
  const input = useRef<HTMLTextAreaElement | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const id = useId();
  const trigger =
    cursor === null || props.disabled ? null : organizationSkillTrigger(value, cursor);
  const catalog = useOrganizationSkillSuggestions(!!trigger, organizationId);
  const options = trigger ? matchOrganizationSkills(catalog.data ?? [], trigger.query) : [];
  const index = Math.min(active, options.length - 1);
  const pick = (name: string) => {
    if (cursor === null) return;
    const edit = insertOrganizationSkill(value, cursor, name, organizationSkills);
    if (!edit || (props.maxLength && edit.text.length > props.maxLength)) return;
    onEdit(edit.text, edit.organizationSkills);
    setCursor(null);
    window.requestAnimationFrame?.(() => {
      input.current?.focus();
      input.current?.setSelectionRange(edit.cursor, edit.cursor);
    });
  };
  return (
    <>
      <Textarea
        {...props}
        value={value}
        aria-controls={trigger ? id : undefined}
        aria-activedescendant={trigger && index >= 0 ? `${id}-${index}` : undefined}
        autoComplete="off"
        onSelect={(e) => {
          input.current = e.currentTarget;
          setCursor(e.currentTarget.selectionStart);
        }}
        onBlur={() => setCursor(null)}
        onChange={(e) => {
          const field = e.currentTarget ?? e.target;
          input.current = field;
          setCursor(field.selectionStart ?? field.value.length);
          setActive(0);
          onEdit(field.value, remainingOrganizationSkills(field.value, organizationSkills, value));
        }}
        onKeyDown={(e) => {
          if (!trigger || e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setCursor(null);
          } else if (options.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            setActive((index + options.length + (e.key === "ArrowDown" ? 1 : -1)) % options.length);
          } else if (options[index] && e.key === "Enter") {
            e.preventDefault();
            pick(options[index].name);
          }
        }}
      />
      {trigger && (
        <div
          id={id}
          role="listbox"
          aria-label="Organization skills"
          className="max-h-52 overflow-auto rounded-lg border border-border bg-popover p-1 text-sm"
        >
          {!canSelectOrganizationSkill("", organizationSkills) && (
            <span role="status" className="block p-2 text-muted-foreground">
              {organizationSkillLimitMessage}
            </span>
          )}
          {options.map((skill, i) => (
            <button
              key={skill.name}
              id={`${id}-${i}`}
              type="button"
              disabled={!canSelectOrganizationSkill(skill.name, organizationSkills)}
              role="option"
              aria-selected={i === index}
              className="flex w-full flex-col rounded px-2 py-1 text-left hover:bg-accent aria-selected:bg-accent"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(skill.name)}
            >
              <span>
                /{skill.name}
                {organizationSkills?.includes(skill.name) ? " · Already selected" : ""}
              </span>
              {skill.description && (
                <span className="text-xs text-muted-foreground">{skill.description}</span>
              )}
            </button>
          ))}
          {!options.length && (
            <span role="status" className="block p-2 text-muted-foreground">
              {catalog.error ??
                (catalog.isPending ? "Loading skills…" : "No matching organization skills")}
            </span>
          )}
        </div>
      )}
    </>
  );
}
