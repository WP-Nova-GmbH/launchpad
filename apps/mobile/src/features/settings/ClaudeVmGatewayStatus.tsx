import { claudeVmGatewayBlock } from "@t3tools/client-runtime/relay";
import type { RelayClaudeVmGateway } from "@t3tools/contracts/relay";
import { View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { useClaudeVmGatewayStatus } from "../cloud/managedRelayState";
import { SettingsSection } from "./components/SettingsSection";

const failureLabels = {
  token_rejected: "Token rejected",
  unreachable: "Unreachable",
  unexpected_response: "Wrong URL",
} as const;

const statusLabel = (gateway: RelayClaudeVmGateway | null) => {
  if (!gateway) return "Checking…";
  if (gateway.status === "connected") return "Connected";
  if (gateway.status === "disconnected") return "Not connected";
  return gateway.errorCode ? failureLabels[gateway.errorCode] : "Needs attention";
};

const hostOf = (baseUrl: string) => baseUrl.replace(/^https:\/\//, "").split("/")[0] ?? baseUrl;

export function ClaudeVmGatewayStatus() {
  const { data, error } = useClaudeVmGatewayStatus();
  const gateway = data?.gateway ?? null;
  const block = claudeVmGatewayBlock(data, {
    driver: "claudeAgent",
    inVm: false,
    canOpenSettings: false,
  });

  return (
    <SettingsSection title="Claude for VMs">
      <View className="flex-row justify-between gap-3 p-4">
        <Text className="flex-1 text-sm text-foreground">
          {gateway?.baseUrl ? hostOf(gateway.baseUrl) : "Organization gateway"}
        </Text>
        <Text className="text-sm text-foreground-muted">
          {error ? "Unavailable" : statusLabel(gateway)}
        </Text>
      </View>
      {block ? <Text className="p-4 text-sm text-foreground-muted">{block.message}</Text> : null}
      {error ? (
        <Text accessibilityRole="alert" className="p-4 text-sm text-danger">
          {error}
        </Text>
      ) : null}
    </SettingsSection>
  );
}
