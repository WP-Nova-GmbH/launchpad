import type { UserInputQuestionOption } from "@t3tools/contracts";
import { CheckIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "~/lib/utils";

/** One answer option of an agent question, as chat and workflow questions show it. */
export function UserInputOptionButton({
  option,
  selected,
  shortcutKey,
  badge,
  disabled,
  ...props
}: {
  option: Pick<UserInputQuestionOption, "label" | "description">;
  selected: boolean;
  /** The digit that picks this option, shown until it is selected. */
  shortcutKey: number | null;
  badge?: ReactNode;
} & Omit<ComponentProps<"button">, "children" | "className">) {
  return (
    <button
      type="button"
      disabled={disabled}
      className={cn(
        "group flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-primary/25",
        selected
          ? "bg-muted/55 text-foreground"
          : "bg-transparent text-foreground/85 hover:bg-muted/30",
        disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
      )}
      {...props}
    >
      <div className="min-w-0 flex-1 flex flex-col gap-0.5">
        {badge ? (
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-sm font-medium">{option.label}</span>
            {badge}
          </span>
        ) : (
          <span className="text-sm font-medium">{option.label}</span>
        )}
        {option.description && option.description !== option.label ? (
          <span className="text-secondary-label text-2xs">{option.description}</span>
        ) : null}
      </div>
      {selected ? (
        <CheckIcon className="size-3.5 shrink-0 text-primary" />
      ) : shortcutKey !== null ? (
        <kbd className="flex size-5 shrink-0 items-center justify-center text-3xs font-medium text-muted-foreground tabular-nums">
          {shortcutKey}
        </kbd>
      ) : null}
    </button>
  );
}
