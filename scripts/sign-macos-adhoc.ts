import sign from "./sign-macos.ts";

export default async function signAdHoc({ app }: { readonly app: string }): Promise<void> {
  // Use "-" directly so a certificate name containing a hyphen cannot match.
  await sign({
    app,
    identity: "-",
    identityValidation: false,
    platform: "darwin",
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    optionsForFile: () => ({ hardenedRuntime: false, timestamp: "none" }),
  });
}
