import { useAuth } from "@clerk/expo";
import { useNavigation } from "@react-navigation/native";
import { ActivityIndicator, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { MaterialButton } from "../../components/MaterialButton";
import { hasCloudPublicConfig } from "../cloud/publicConfig";

export function BoardSignIn({ message }: { message: string }) {
  return hasCloudPublicConfig() ? (
    <ClerkBoardSignIn message={message} />
  ) : (
    <Text className="text-foreground-muted">Launchpad Connect is not configured.</Text>
  );
}

function ClerkBoardSignIn({ message }: { message: string }) {
  const navigation = useNavigation();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  if (!isLoaded) return <ActivityIndicator accessibilityLabel="Checking your account" />;
  if (isSignedIn)
    return <Text className="px-1 text-foreground-muted">Connecting to Launchpad…</Text>;
  return (
    <View className="gap-3 px-1">
      <Text className="text-foreground-muted">{message}</Text>
      <MaterialButton
        tone="primary"
        label="Sign in"
        onPress={() => navigation.navigate("SettingsSheet", { screen: "SettingsAuth" })}
      />
    </View>
  );
}
