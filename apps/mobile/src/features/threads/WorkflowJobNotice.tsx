import { useNavigation } from "@react-navigation/native";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { workflowJobsDestination } from "../../lib/adaptive-navigation";

export function WorkflowJobNotice({
  job,
}: {
  job: { readonly jobId: string; readonly repositoryId: string };
}) {
  const navigation = useNavigation();
  return (
    <View className="mx-4 mb-2 flex-row items-center gap-3 rounded-xl bg-card pl-3">
      <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
        A workflow job runs this thread. Review, answer or cancel it from the job.
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityHint="Opens the workflow job"
        className="min-h-11 justify-center px-3 active:opacity-60"
        onPress={() =>
          navigation.navigate("SettingsSheet", workflowJobsDestination(job.repositoryId, job.jobId))
        }
      >
        <Text className="text-sm font-t3-medium text-primary-text">Open job</Text>
      </Pressable>
    </View>
  );
}
