import { useState, type ComponentPropsWithRef } from "react";
import { Pressable, TextInput, View } from "react-native";
import { AppText } from "../../components/AppText";
import { useOrganizationSkillSuggestions } from "../../state/use-organization-skill-suggestions";
import {
  canSelectOrganizationSkill,
  organizationSkillLimitMessage,
  organizationSkillTrigger,
  matchOrganizationSkills,
  remainingOrganizationSkills,
  insertOrganizationSkill,
} from "@t3tools/client-runtime/organizationSkillMentions";

export function WorkflowSkillFeedback({
  value,
  skills,
  organizationId,
  onEdit,
  ...props
}: ComponentPropsWithRef<typeof TextInput> & {
  organizationId?: string | undefined;
  value: string;
  skills?: readonly string[] | undefined;
  onEdit: (text: string, skills: readonly string[]) => void;
}) {
  const [cursor, setCursor] = useState(value.length);
  const [selection, setSelection] = useState<{ start: number; end: number }>();
  const [focused, setFocused] = useState(false);
  const trigger = focused ? organizationSkillTrigger(value, cursor) : null;
  const catalog = useOrganizationSkillSuggestions(!!trigger, organizationId);
  const options = trigger ? matchOrganizationSkills(catalog.data ?? [], trigger.query) : [];
  return (
    <View>
      <TextInput
        {...props}
        value={value}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        selection={selection}
        onSelectionChange={(e) => {
          setCursor(e.nativeEvent.selection.end);
          setSelection(undefined);
        }}
        onChangeText={(next) => onEdit(next, remainingOrganizationSkills(next, skills, value))}
      />
      {trigger && (
        <View accessibilityLabel="Organization skills">
          {!canSelectOrganizationSkill("", skills) && (
            <AppText className="p-2 text-foreground-muted">{organizationSkillLimitMessage}</AppText>
          )}
          {options.map((skill) => (
            <Pressable
              key={skill.name}
              accessibilityRole="button"
              disabled={!canSelectOrganizationSkill(skill.name, skills)}
              className="px-3 py-2"
              onPress={() => {
                const edit = insertOrganizationSkill(value, cursor, skill.name, skills);
                if (!edit || (props.maxLength && edit.text.length > props.maxLength)) return;
                setSelection({ start: edit.cursor, end: edit.cursor });
                setCursor(edit.cursor);
                onEdit(edit.text, edit.organizationSkills);
              }}
            >
              <AppText className="text-foreground">
                /{skill.name}
                {skills?.includes(skill.name) ? " · Already selected" : ""}
              </AppText>
              {!!skill.description && (
                <AppText className="text-xs text-foreground-muted">{skill.description}</AppText>
              )}
            </Pressable>
          ))}
          {!options.length && (
            <AppText className="p-2 text-foreground-muted">
              {catalog.error ??
                (catalog.isPending ? "Loading skills…" : "No matching organization skills")}
            </AppText>
          )}
        </View>
      )}
    </View>
  );
}
