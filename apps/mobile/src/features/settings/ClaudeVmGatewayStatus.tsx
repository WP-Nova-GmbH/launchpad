import { useAuth } from "@clerk/expo";
import { ManagedRelayTenancy } from "@t3tools/client-runtime/relay";
import type { RelayClaudeVmGateway } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { runtime } from "../../lib/runtime";
import { decodedRelayClientError } from "../cloud/linkEnvironment";
import { resolveRelayClerkTokenOptions } from "../cloud/publicConfig";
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
  const { getToken } = useAuth({ treatPendingAsSignedOut: false });
  const [gateway, setGateway] = useState<RelayClaudeVmGateway | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    const read = async () => {
      try {
        const clerkToken = await getToken(resolveRelayClerkTokenOptions());
        if (!clerkToken) throw new Error("Sign in to Launchpad Connect first.");
        const next = await runtime.runPromise(
          ManagedRelayTenancy.ManagedRelayTenancyClient.pipe(
            Effect.flatMap((client) => client.getClaudeVmGateway({ clerkToken })),
            Effect.mapError(decodedRelayClientError("Could not read the Claude gateway")),
          ),
        );
        if (current) setGateway(next);
      } catch (cause) {
        if (current)
          setError(cause instanceof Error ? cause.message : "Could not read the Claude gateway.");
      }
    };
    void read();
    return () => {
      current = false;
    };
  }, [getToken]);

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
      {gateway?.status === "disconnected" ? (
        <Text className="p-4 text-sm text-foreground-muted">
          Connect in Organization settings on your computer.
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="p-4 text-sm text-danger">
          {error}
        </Text>
      ) : null}
    </SettingsSection>
  );
}
