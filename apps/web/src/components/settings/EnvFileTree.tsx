import type { GitStatusEntry } from "@pierre/trees";
import { FileTree, useFileTree } from "@pierre/trees/react";
import { useEffect, useMemo, useRef } from "react";
import { useTheme } from "~/hooks/useTheme";
import { T3_PIERRE_ICONS } from "~/pierre-icons";
import { PIERRE_TREE_UNSAFE_CSS, pierreTreeStyle } from "~/pierre-tree-theme";

/** Marks `path` as the tree's only selection without reporting it back as a user choice. */
function selectInTree(
  model: ReturnType<typeof useFileTree>["model"],
  path: string | null,
  syncing: { current: boolean },
) {
  const item = path === null ? null : model.getItem(path);
  if (!item || item.isDirectory()) return;
  syncing.current = true;
  for (const selected of model.getSelectedPaths())
    if (selected !== path) model.getItem(selected)?.deselect();
  item.select();
  queueMicrotask(() => {
    syncing.current = false;
  });
}

/**
 * A repository's env files as a folder tree. Unsaved new files show as added and files with
 * unsaved edits as modified, so pending work stays visible while another file is open.
 */
export function EnvFileTree({
  paths,
  statuses,
  selectedPath,
  onSelect,
}: {
  readonly paths: ReadonlyArray<string>;
  readonly statuses: ReadonlyArray<GitStatusEntry>;
  readonly selectedPath: string | null;
  readonly onSelect: (path: string) => void;
}) {
  const { resolvedTheme } = useTheme();
  const files = useMemo(() => new Set(paths), [paths]);
  const filesRef = useRef(files);
  const onSelectRef = useRef(onSelect);
  const statusesRef = useRef(statuses);
  const selectedRef = useRef(selectedPath);
  // Selecting the open file from props must not report it back as a new choice.
  const syncingRef = useRef(false);
  useEffect(() => {
    filesRef.current = files;
    onSelectRef.current = onSelect;
    statusesRef.current = statuses;
    selectedRef.current = selectedPath;
  }, [files, onSelect, selectedPath, statuses]);

  const { model } = useFileTree({
    density: "compact",
    flattenEmptyDirectories: true,
    initialExpansion: "open",
    icons: T3_PIERRE_ICONS,
    onSelectionChange: (selected) => {
      if (syncingRef.current) return;
      const path = selected.at(-1)?.replace(/\/$/u, "");
      if (path && filesRef.current.has(path)) onSelectRef.current(path);
    },
    paths: [],
    search: false,
    unsafeCSS: PIERRE_TREE_UNSAFE_CSS,
  });

  // Rebuilding resets folder expansion, so only a changed file list rebuilds the tree.
  useEffect(() => {
    model.resetPaths([...paths]);
    model.setGitStatus(statusesRef.current);
    selectInTree(model, selectedRef.current, syncingRef);
  }, [model, paths]);

  useEffect(() => {
    model.setGitStatus(statuses);
  }, [model, statuses]);

  useEffect(() => {
    selectInTree(model, selectedPath, syncingRef);
  }, [model, selectedPath]);

  return (
    <FileTree
      model={model}
      aria-label="Env files"
      className="min-h-0 flex-1 overflow-hidden"
      style={pierreTreeStyle(resolvedTheme)}
    />
  );
}
