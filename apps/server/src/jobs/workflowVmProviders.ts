const workflowVmProviderNames: Readonly<Record<string, string>> = {
  codex: "Codex",
  claudeAgent: "Claude",
};

export const workflowVmProviderName = (driver: string | undefined) =>
  driver === undefined ? undefined : workflowVmProviderNames[driver];

export const isWorkflowVmProvider = (driver: string, instanceId: string) =>
  workflowVmProviderName(driver) !== undefined && instanceId === driver;
