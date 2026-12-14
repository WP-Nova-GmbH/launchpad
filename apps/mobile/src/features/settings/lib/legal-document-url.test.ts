import { describe, expect, it, vi } from "vite-plus/test";

import { isLegalDocumentUrl } from "./legal-document-url";

describe("isLegalDocumentUrl", () => {
  it.each([
    "https://t3.codes/legal",
    "https://t3.codes/legal/",
    "https://t3.codes/privacy-policy?source=app",
    "https://t3.codes/terms-of-service#updates",
  ])("allows a configured legal document: %s", (url) => {
    expect(isLegalDocumentUrl(url)).toBe(true);
  });

  it.each([
    "https://t3.codes/security-policy",
    "https://t3.codes/download",
    "https://example.com/legal",
    "javascript:alert(1)",
    "not-a-url",
  ])("rejects a URL outside the legal-document allowlist: %s", (url) => {
    expect(isLegalDocumentUrl(url)).toBe(false);
  });

  it("uses the configured Launchpad site's security policy when one is provided", async () => {
    vi.stubEnv("EXPO_PUBLIC_MARKETING_SITE_URL", "https://launchpad.example/site");
    try {
      vi.resetModules();
      const { isLegalDocumentUrl, USES_UPSTREAM_LEGAL_SITE } = await import("./legal-document-url");
      expect(USES_UPSTREAM_LEGAL_SITE).toBe(false);
      expect(isLegalDocumentUrl("https://launchpad.example/site/security-policy")).toBe(true);
      expect(isLegalDocumentUrl("https://t3.codes/security-policy")).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
