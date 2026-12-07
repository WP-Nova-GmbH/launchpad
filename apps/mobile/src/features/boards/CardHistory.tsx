import {
  handoffNotePreview,
  visitEntryLabel,
  visitsNewestFirst,
} from "@t3tools/client-runtime/relay/board";
import type { StageVisit } from "@t3tools/contracts/boards";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { SettingsSection } from "../settings/components/SettingsSection";

function HandoffNote({ note }: { note: string }) {
  const [expanded, setExpanded] = useState(false);
  const preview = handoffNotePreview(note);
  return (
    <View className="gap-1 rounded-xl bg-subtle p-3">
      <Text className="text-xs font-t3-medium text-foreground">Handoff note</Text>
      <Text selectable className="text-sm text-foreground-muted">
        {preview && !expanded ? preview : note}
      </Text>
      {preview ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          className="min-h-11 justify-center self-start"
          onPress={() => setExpanded((value) => !value)}
        >
          <Text className="text-sm font-t3-medium text-primary-text">
            {expanded ? "Show less" : "Show the whole note"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function CardHistory({
  visits,
  personName,
  onOpenJob,
}: {
  visits: ReadonlyArray<StageVisit>;
  personName: (userId: string) => string;
  onOpenJob: (jobId: string) => void;
}) {
  return (
    <SettingsSection title="History">
      {visitsNewestFirst(visits).map((visit, index) => (
        <View
          key={visit.visitId}
          className={index === 0 ? "gap-2 p-4" : "gap-2 border-t border-border-subtle p-4"}
        >
          <View className="flex-row flex-wrap items-baseline justify-between gap-2">
            <Text className="font-t3-medium text-foreground">{visit.stageName}</Text>
            <Text className="text-xs text-foreground-muted">
              {new Date(visit.enteredAt).toLocaleString()}
            </Text>
          </View>
          <Text className="text-sm text-foreground-muted">
            {visitEntryLabel(visit.entry, personName)}
          </Text>
          {visit.jobIds.length > 0 ? (
            <View className="flex-row flex-wrap gap-x-4">
              {visit.jobIds.map((jobId, jobIndex) => (
                <Pressable
                  key={jobId}
                  accessibilityRole="link"
                  className="min-h-11 justify-center"
                  onPress={() => onOpenJob(jobId)}
                >
                  <Text className="text-sm font-t3-medium text-primary-text">
                    {visit.jobIds.length > 1 ? `Job ${jobIndex + 1}` : "Open job"}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          {visit.handoffNote ? <HandoffNote note={visit.handoffNote} /> : null}
        </View>
      ))}
    </SettingsSection>
  );
}
