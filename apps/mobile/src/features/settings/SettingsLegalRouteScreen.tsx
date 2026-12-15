import { Alert, Linking } from "react-native";

import { AppText } from "../../components/AppText";
import { ScreenScrollView } from "../../components/ScreenScrollView";
import { SettingsLegalDocumentRouteScreen } from "./components/SettingsLegalDocumentRouteScreen";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import {
  LEGAL_URL,
  PRIVACY_POLICY_URL,
  TERMS_OF_SERVICE_URL,
  USES_UPSTREAM_LEGAL_SITE,
} from "./lib/legal-document-url";

function openDocument(url: string) {
  void Linking.openURL(url).catch(() => Alert.alert("Couldn't open this document"));
}

export function SettingsLegalRouteScreen() {
  if (!USES_UPSTREAM_LEGAL_SITE) {
    return <SettingsLegalDocumentRouteScreen documentName="Legal" documentUrl={LEGAL_URL} />;
  }

  return (
    <ScreenScrollView className="flex-1 bg-sheet" contentContainerClassName="gap-6 p-5">
      <SettingsSection title="Launchpad security">
        <AppText selectable className="p-4 text-base text-foreground">
          Report security issues privately to a WP Nova maintainer.
        </AppText>
      </SettingsSection>
      <SettingsSection title="T3 Tools documents for upstream T3 Code">
        <SettingsRow
          icon="doc.text"
          label="Privacy Policy"
          onPress={() => openDocument(PRIVACY_POLICY_URL)}
        />
        <SettingsRow
          icon="doc.text"
          label="Terms of Service"
          onPress={() => openDocument(TERMS_OF_SERVICE_URL)}
        />
      </SettingsSection>
    </ScreenScrollView>
  );
}
