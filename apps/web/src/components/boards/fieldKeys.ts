import type { IntakeForm } from "@t3tools/client-runtime/relay/board";

export const ADD_STAGE_FIELD = "add-stage";
export const INTAKE_NODE_FIELD = "intake-node";
export const BASE_BRANCH_FIELD = "baseBranch";
export const BASE_BRANCH_MODE_FIELD = "baseBranch:mode";
export const BASE_BRANCH_FIELDS = [BASE_BRANCH_FIELD, BASE_BRANCH_MODE_FIELD];

export const stageField = (
  stageId: string,
  name: "select" | "name" | "menu" | "add-step" | "add-route",
) => `stage:${stageId}:${name}`;

export const stepField = (stepId: string, name: string) => `step:${stepId}:${name}`;

export const routeField = (from: string, to: string) => `route:${from}:${to}`;

export const intakeField = (field: keyof IntakeForm) => `intake:${field}`;

export const labelField = (labelId: string) => `intake:label:${labelId}`;
