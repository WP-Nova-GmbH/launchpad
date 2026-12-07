import {
  CLAUDE_GATEWAY_TOKEN_MIN_LENGTH,
  ClaudeVmGatewayError,
  claudeGatewayHostChanged,
  type RelayClaudeVmGateway,
} from "@t3tools/contracts/relay";
import { EllipsisIcon, RefreshCwIcon } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useClaudeVmGateway, type ClaudeVmGatewayState } from "../../cloud/claudeVmGateway";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { ClaudeAI } from "../Icons";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";

const statusBadges = {
  connected: { label: "Connected", variant: "success" },
  token_rejected: { label: "Token rejected", variant: "error" },
  unreachable: { label: "Unreachable", variant: "warning" },
  unexpected_response: { label: "Wrong URL", variant: "warning" },
  disconnected: { label: "Not connected", variant: "secondary" },
} as const;

const statusBadge = (gateway: RelayClaudeVmGateway) =>
  statusBadges[
    gateway.status === "failing" ? (gateway.errorCode ?? "unreachable") : gateway.status
  ];

const hostOf = (baseUrl: string) => {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
};

function describeGateway(gateway: RelayClaudeVmGateway | null, readError: string | null) {
  if (!gateway) return readError ?? "Reading the gateway status…";
  if (gateway.status === "disconnected")
    return "Connect your organization's Claude gateway so VMs can run Claude Code with it.";
  const checked = gateway.checkedAt ? `Checked ${formatRelativeTimeLabel(gateway.checkedAt)}.` : "";
  if (gateway.status === "failing" && gateway.errorCode)
    return `${new ClaudeVmGatewayError({ reason: gateway.errorCode }).message} ${checked}`;
  return `VMs send Claude requests through this gateway. ${checked}`;
}

function Notice({ children, tone }: { children: string; tone: "muted" | "error" }) {
  return (
    <p
      role={tone === "error" ? "alert" : "status"}
      className={
        tone === "error"
          ? "px-3 py-3 text-sm text-destructive-foreground sm:px-4"
          : "px-3 py-3 text-sm text-muted-foreground sm:px-4"
      }
    >
      {children}
    </p>
  );
}

function GatewayForm({
  gateway,
  state,
}: {
  readonly gateway: RelayClaudeVmGateway;
  readonly state: ClaudeVmGatewayState;
}) {
  const configured = gateway.status !== "disconnected";
  const [baseUrl, setBaseUrl] = useState(gateway.baseUrl ?? "");
  const [token, setToken] = useState("");
  const url = baseUrl.trim();
  const secret = token.trim();
  const urlChanged = url.length > 0 && url !== gateway.baseUrl;
  const hostChanged =
    configured && urlChanged && claudeGatewayHostChanged(gateway.baseUrl ?? "", url);
  const canSave =
    !state.busy && (configured && !hostChanged ? urlChanged || secret.length > 0 : url && secret);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    const saved = configured
      ? state.update({
          ...(urlChanged ? { baseUrl: url } : {}),
          ...(secret ? { token: secret } : {}),
        })
      : state.connect({ baseUrl: url, token: secret });
    void saved.then((ok) => {
      if (ok) setToken("");
    });
  };
  return (
    <SettingsRow
      title={configured ? "Change gateway" : "Connect a gateway"}
      description={
        configured
          ? "Saving tests the gateway first. Running VMs use the change from their next request."
          : "Enter the gateway's Anthropic base URL and a token. Saving tests the gateway first."
      }
      control={
        <form className="flex flex-wrap items-center gap-2" onSubmit={submit}>
          <Input
            size="sm"
            nativeInput
            type="url"
            autoComplete="off"
            className="w-64"
            placeholder="https://gateway.example.com"
            aria-label="Claude gateway base URL"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.currentTarget.value)}
          />
          <Input
            size="sm"
            nativeInput
            type="password"
            autoComplete="off"
            className="w-64"
            minLength={CLAUDE_GATEWAY_TOKEN_MIN_LENGTH}
            placeholder={
              hostChanged
                ? "Enter the token again for the new host"
                : gateway.tokenHint
                  ? `Saved token ••••${gateway.tokenHint}, enter a new value to replace`
                  : "Gateway token"
            }
            aria-label="Claude gateway token"
            value={token}
            onChange={(event) => setToken(event.currentTarget.value)}
          />
          <Button type="submit" size="sm" disabled={!canSave}>
            {configured ? "Save" : "Connect"}
          </Button>
        </form>
      }
    />
  );
}

function GatewayControls({
  state,
  isAdmin,
  onDisconnect,
}: {
  readonly state: ClaudeVmGatewayState;
  readonly isAdmin: boolean;
  readonly onDisconnect: () => void;
}) {
  const gateway = state.gateway;
  const badge = state.busy
    ? { label: "Working…", variant: "secondary" as const }
    : gateway && !state.readError
      ? statusBadge(gateway)
      : null;
  const idle = !state.busy && !state.loading;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {badge ? (
        <span role="status">
          <Badge variant={badge.variant}>{badge.label}</Badge>
        </span>
      ) : null}
      {isAdmin && gateway && gateway.status !== "disconnected" ? (
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Claude gateway actions"
                disabled={!idle}
              />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={() => void state.test()}>
              <RefreshCwIcon />
              Test again
            </MenuItem>
            <MenuSeparator />
            <MenuItem variant="destructive" onClick={onDisconnect}>
              Disconnect…
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Refresh Claude gateway status"
          disabled={!idle}
          onClick={() => void state.refresh()}
        >
          <RefreshCwIcon />
        </Button>
      )}
    </div>
  );
}

export function ClaudeVmGatewaySettings({
  organizationId,
  isAdmin,
}: {
  readonly organizationId: string;
  readonly isAdmin: boolean;
}) {
  const state = useClaudeVmGateway(organizationId);
  const gateway = state.gateway;
  const [confirmingEpoch, setConfirmingEpoch] = useState<number | null>(null);
  const setting = searchableSetting("organization-claude-vms");
  return (
    <>
      <SettingsSection
        id={setting.id}
        title={setting.title}
        icon={<ClaudeAI className="size-4" aria-hidden="true" />}
      >
        <SettingsRow
          title={
            <span className="wrap-anywhere">
              {gateway?.baseUrl ? hostOf(gateway.baseUrl) : "No gateway connected"}
            </span>
          }
          description={describeGateway(gateway, state.readError)}
          control={
            <GatewayControls
              state={state}
              isAdmin={isAdmin}
              onDisconnect={() => setConfirmingEpoch(gateway?.epoch ?? null)}
            />
          }
        />
        {isAdmin && gateway ? (
          <GatewayForm key={gateway.epoch} gateway={gateway} state={state} />
        ) : null}
        {state.actionError ? <Notice tone="error">{state.actionError}</Notice> : null}
        {isAdmin ? null : <Notice tone="muted">Only organization admins can change this.</Notice>}
      </SettingsSection>

      <AlertDialog
        open={isAdmin && confirmingEpoch === gateway?.epoch}
        onOpenChange={(open) => {
          if (!open) setConfirmingEpoch(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect the Claude gateway?</AlertDialogTitle>
            <AlertDialogDescription>
              VMs lose Claude on their next request, and the saved token is deleted.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <Button
              variant="destructive"
              disabled={state.busy}
              onClick={() => {
                setConfirmingEpoch(null);
                void state.disconnect();
              }}
            >
              Disconnect
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
