import type { RelayRepositoryId } from "@t3tools/contracts/relay";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";

export type RepositoryTab = "board" | "workflows" | "runs";

export function RepositoryTabs({
  repositoryId,
  current,
  size,
  dense,
}: {
  repositoryId: RelayRepositoryId;
  current: RepositoryTab;
  size: "compact" | "default";
  dense: boolean;
}) {
  const navigate = useNavigate();
  const open = (tab: RepositoryTab) => {
    if (tab === current) return;
    if (tab === "board")
      void navigate({ to: "/workflows/$repositoryId/board", params: { repositoryId } });
    else
      void navigate({ to: "/workflows/$repositoryId", params: { repositoryId }, search: { tab } });
  };
  const tabs = [
    ["board", "Board"],
    ["workflows", "Workflows"],
    ["runs", "Runs"],
  ] as const;
  return (
    <div
      className={cn("flex flex-wrap gap-2", dense && "md:gap-1")}
      role="tablist"
      aria-label="Repository views"
    >
      {tabs.map(([tab, label]) => (
        <Button
          key={tab}
          role="tab"
          size={size}
          aria-selected={tab === current}
          variant={tab === current ? "secondary" : "ghost"}
          onClick={() => open(tab)}
        >
          {label}
        </Button>
      ))}
    </div>
  );
}
