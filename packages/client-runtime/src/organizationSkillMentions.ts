import type { CommandSubmission } from "./operations/commands.ts";
import {
  ORGANIZATION_SKILL_MAX_SELECTION,
  type OrchestrationGetCommandReceiptResult,
} from "@t3tools/contracts";
import { replaceTextRange } from "@t3tools/shared/composerTrigger";

export type SkillOption = { readonly name: string; readonly description: string };

/** Names travel separately from text. Editing or pasting a name never creates a selection. */
export function remainingOrganizationSkills(
  text: string,
  selected: readonly string[] = [],
  previous?: string,
) {
  if (!selected.length) return [];
  function mentions(value: string) {
    const positions = new Map<string, Set<number>>();
    for (const match of value.matchAll(/(?:^|[^\w$-])\$org:([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w-])/g)) {
      const name = match[1]!;
      const indices = positions.get(name);
      const start = match.index + match[0].length - name.length - "$org:".length;
      if (indices) indices.add(start);
      else positions.set(name, new Set([start]));
    }
    return positions;
  }
  const next = mentions(text);
  if (previous === undefined || previous === text) return selected.filter((name) => next.has(name));
  const prior = mentions(previous);
  let prefix = 0;
  while (prefix < previous.length && prefix < text.length && previous[prefix] === text[prefix])
    prefix++;
  let suffix = 0;
  while (
    suffix < previous.length &&
    suffix < text.length &&
    previous[previous.length - 1 - suffix] === text[text.length - 1 - suffix]
  )
    suffix++;
  // We persist names, so old drafts can contain an indistinguishable quoted
  // copy. Keep the selection only if every prior occurrence survived the edit.
  return selected.filter((name) => {
    const oldPositions = prior.get(name);
    const newPositions = next.get(name);
    return (
      !!oldPositions &&
      !!newPositions &&
      newPositions.size >= oldPositions.size &&
      [...oldPositions].every((start) => {
        if (start + "$org:".length + name.length <= prefix) return newPositions.has(start);
        if (start >= previous.length - suffix)
          return newPositions.has(start + text.length - previous.length);
        return false;
      })
    );
  });
}

export function canSelectOrganizationSkill(name: string, selected: readonly string[] = []) {
  return !selected.includes(name) && selected.length < ORGANIZATION_SKILL_MAX_SELECTION;
}
export const organizationSkillLimitMessage = `You can select up to ${ORGANIZATION_SKILL_MAX_SELECTION} organization skills per prompt.`;
export function mergeOrganizationSkillSelections(...selections: (readonly string[] | undefined)[]) {
  const names = [...new Set(selections.flatMap((selection) => selection ?? []))].sort();
  return names.length <= ORGANIZATION_SKILL_MAX_SELECTION ? names : null;
}

export const skillDraftOverflowMessage =
  "Send or clear the current draft to restore this prompt. Together they exceed the limit of " +
  ORGANIZATION_SKILL_MAX_SELECTION +
  " organization skills.";

export function supportsOrganizationSkillProvider(driver: string | undefined) {
  return driver === "codex" || driver === "claudeAgent";
}

export function organizationSkillTrigger(text: string, cursor: number) {
  const match = /(?:^|\s)\/([a-z0-9-]*)$/i.exec(text.slice(0, cursor));
  if (!match) return null;
  const query = match[1] ?? "";
  return {
    rangeStart: cursor - query.length - 1,
    rangeEnd: cursor + (/^[a-z0-9-]+/i.exec(text.slice(cursor))?.[0].length ?? 0),
    query,
  };
}

export function matchOrganizationSkills(skills: readonly SkillOption[], query: string) {
  const search = query.trim().toLowerCase();
  return skills.filter(
    (skill) => skill.name.includes(search) || skill.description.toLowerCase().includes(search),
  );
}

export function insertOrganizationSkill(
  text: string,
  cursor: number,
  name: string,
  selected?: readonly string[],
) {
  const trigger = organizationSkillTrigger(text, cursor);
  if (!trigger || !canSelectOrganizationSkill(name, selected)) return null;
  const suffixHasSpace = /^\s/.test(text.slice(trigger.rangeEnd));
  const edit = replaceTextRange(
    text,
    trigger.rangeStart,
    trigger.rangeEnd,
    `$org:${name}${suffixHasSpace ? "" : " "}`,
  );
  return {
    ...edit,
    organizationSkills: [
      ...new Set([...remainingOrganizationSkills(edit.text, selected), name]),
    ].sort(),
  };
}

export { sameOrganizationSkills } from "@t3tools/contracts";

/** A relay can stage the command before the guest resolves its required files. */
export function awaitingOrganizationSkillReceipt(
  result: CommandSubmission | typeof OrchestrationGetCommandReceiptResult.Type,
  skills: readonly string[] | undefined,
) {
  return !!skills?.length && "relay" in result && result.relay.receipt === null;
}
