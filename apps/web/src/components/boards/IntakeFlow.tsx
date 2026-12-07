import type { IntakeForm } from "@t3tools/client-runtime/relay/board";
import { ArrowRightIcon } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { Badge } from "../ui/badge";
import type { IntakeNames } from "./intakeNames";
import styles from "./stageFlow.module.css";

function FlowCard({
  title,
  detail,
  children,
}: {
  title: string;
  detail: string;
  children: ReactNode;
}) {
  return (
    <>
      <div className={styles.slot} />
      <section className={styles.card} aria-label={title}>
        <h3 className="font-medium text-sm">{title}</h3>
        <p className="text-muted-foreground text-xs">{detail}</p>
        <div className={styles.routes}>{children}</div>
      </section>
    </>
  );
}

function MatchFacts({ form, names }: { form: IntakeForm; names: IntakeNames }) {
  const team = form.teamId ? (names.team ?? "Selected team") : "Not chosen";
  const status = form.stateId ? (names.state ?? "Selected status") : "Not chosen";
  return (
    <section className={styles.zone} data-kind="match" aria-label="It matches when">
      <span className={styles.zoneLabel} aria-hidden>
        It matches when
      </span>
      <dl className={styles.facts}>
        <div>
          <dt>Team</dt>
          <dd>
            <Badge variant="secondary">{team}</Badge>
          </dd>
        </div>
        <div>
          <dt>Status</dt>
          <dd>
            <Badge variant="secondary">{status}</Badge>
          </dd>
        </div>
        <div>
          <dt>Labels</dt>
          <dd>
            {form.labelIds.map((labelId) => (
              <Badge key={labelId} variant="info">
                {names.labels.get(labelId) ?? "Label"}
              </Badge>
            ))}
            {form.labelIds.length === 1 ? null : (
              <span className="text-muted-foreground">
                {form.labelIds.length === 0 ? "Any labels" : "all of these"}
              </span>
            )}
          </dd>
        </div>
      </dl>
    </section>
  );
}

function labelReason(count: number) {
  if (count === 0) return [];
  return [count === 1 ? "loses the label" : "loses a label"];
}

const closeReasons = (form: IntakeForm) => [
  "is Done",
  "is Canceled",
  ...labelReason(form.labelIds.length),
  "moves team",
  "is deleted or archived",
];

function labelPhrase(count: number) {
  if (count === 0) return "";
  return count === 1 ? " with the label" : " with the labels";
}

export function IntakeFlow({
  form,
  names,
  inProgressName,
  landingName,
  headingId,
  headingRef,
}: {
  form: IntakeForm;
  names: IntakeNames;
  inProgressName: string | undefined;
  landingName: string;
  headingId: string;
  headingRef: Ref<HTMLHeadingElement>;
}) {
  const status = form.stateId ? (names.state ?? "the intake status") : "the intake status";
  const withLabels = labelPhrase(form.labelIds.length);
  return (
    <section className={styles.panel} aria-labelledby={headingId}>
      <header className={styles.header}>
        <div className="grid min-w-0 flex-1 gap-0.5">
          <h2 id={headingId} ref={headingRef} tabIndex={-1} className="font-semibold text-base">
            Linear intake
          </h2>
          <p className="text-muted-foreground text-sm">
            Issues that match become cards on this board.
          </p>
        </div>
        <Badge variant={form.enabled ? "success" : "outline"}>{form.enabled ? "On" : "Off"}</Badge>
      </header>
      <div className={styles.canvas}>
        <p className={styles.start}>An issue is created or changes in Linear</p>
        <div className={styles.slot} />
        <MatchFacts form={form} names={names} />
        <FlowCard
          title="Then it becomes a card in"
          detail="Drag the intake arrow on the map to land somewhere else."
        >
          <span className={styles.route} data-default>
            <ArrowRightIcon aria-hidden />
            {landingName}
            <Badge variant="info" size="sm">
              Landing
            </Badge>
          </span>
        </FlowCard>
        {form.inProgressStateId ? (
          <FlowCard
            title="When an agent first starts on the card"
            detail="Once per card. People can move the issue freely after that."
          >
            <span className={styles.route}>
              Linear status
              <ArrowRightIcon aria-hidden />
              {inProgressName ?? "Selected status"}
            </span>
          </FlowCard>
        ) : null}
        <FlowCard
          title="The card closes when the issue"
          detail={`Moving it back to ${status}${withLabels} reopens the same card.`}
        >
          {closeReasons(form).map((reason) => (
            <span key={reason} className={styles.route}>
              {reason}
            </span>
          ))}
        </FlowCard>
      </div>
    </section>
  );
}
