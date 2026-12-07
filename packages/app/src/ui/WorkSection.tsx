/**
 * The Tasks screen's Work section: EZ Coder Play objectives the operator
 * planned from DAVE's backlog, what they need, and the taps that authorize
 * them. Pew records authorization; Play executes; nothing here runs anything.
 *
 * Every tap is a `play.answer` (see `playController.ts`) that the daemon
 * re-checks against Play before minting a grant. A risky approval, a scope
 * change, authorizing a plan, verifying and cancelling each take a second,
 * confirming tap; deny never does.
 *
 * Wording, stages and which controls show are pure, in `voice/playStore.ts`.
 * Shown only when the daemon sent `play.state` (an older one never does).
 */
import { useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import Ionicons from "@expo/vector-icons/Ionicons";
import { theme } from "../theme";
import { haptics } from "./haptics";
import {
  approvalKindLabel,
  approvalNeedsConfirm,
  controlNeedsConfirm,
  jobRows,
  looseApprovals,
  objectiveControls,
  objectiveTimeline,
  openQuestions,
  orderedObjectives,
  questionChoices,
  questionKey,
  questionTakesText,
  pendingApprovals,
  stageOf,
  tapKey,
  type ObjectiveControl,
  type PlayApproval,
  type PlayObjective,
  type PlayQuestion,
  type PlayStore,
  type Tap,
  type Tone,
} from "../voice/playStore";
import type { WorkView } from "./playController";

interface Props {
  work: WorkView;
  onTap: (tap: Tap) => void;
  onDismissError: (key: string) => void;
  /** The objective a push or Pew pointed at: first, and open. */
  focusId?: string;
  /** Opens the evidence viewer for one objective. */
  onEvidence?: (objectiveId: string) => void;
  /** Answers a channel question; absent, question cards only show. */
  onAnswer?: (question: PlayQuestion, value: string) => void;
}

const TONE: Record<Tone, string> = {
  accent: theme.color.accent,
  danger: theme.color.danger,
  success: theme.color.success,
  dim: theme.color.textFaint,
  attention: theme.color.attention,
};

const CONTROL: Record<
  ObjectiveControl,
  { label: string; icon: keyof typeof Ionicons.glyphMap; kind: PillKind }
> = {
  authorize: { label: "Authorize plan", icon: "checkmark-circle-outline", kind: "primary" },
  verify: { label: "Verify", icon: "shield-checkmark-outline", kind: "primary" },
  pause: { label: "Pause", icon: "pause", kind: "secondary" },
  resume: { label: "Resume", icon: "play", kind: "secondary" },
  cancel: { label: "Cancel work", icon: "close-circle-outline", kind: "danger" },
};

type PillKind = "primary" | "danger" | "secondary";

function Pill({
  label,
  onPress,
  kind = "secondary",
  icon,
  disabled,
}: {
  label: string;
  onPress: () => void;
  kind?: PillKind;
  icon?: keyof typeof Ionicons.glyphMap;
  disabled?: boolean;
}) {
  const ink = kind === "primary" ? theme.color.onAccent : theme.color.text;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      style={({ pressed }) => [
        styles.pill,
        kind === "primary" && styles.pillPrimary,
        kind === "danger" && styles.pillDanger,
        (pressed || disabled) && styles.pressed,
      ]}
      onPress={() => {
        haptics.tap();
        onPress();
      }}
    >
      {icon ? <Ionicons name={icon} size={16} color={ink} /> : null}
      <Text style={[styles.pillText, { color: ink }]}>{label}</Text>
    </Pressable>
  );
}

function ErrorLine({ text, onDismiss }: { text: string; onDismiss: () => void }) {
  return (
    <View style={styles.errorRow} accessibilityLiveRegion="polite">
      <Ionicons name="alert-circle-outline" size={16} color={theme.color.danger} />
      <Text style={styles.errorText}>{text}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Dismiss"
        hitSlop={10}
        onPress={onDismiss}
      >
        <Ionicons name="close" size={16} color={theme.color.textDim} />
      </Pressable>
    </View>
  );
}

function Field({ label, text }: { label: string; text: string }) {
  if (!text) return null;
  return (
    <Text style={styles.field}>
      <Text style={styles.fieldLabel}>{`${label}  `}</Text>
      {text}
    </Text>
  );
}

/** One open approval: project, what, why, consequence, whether denying blocks delivery. */
function ApprovalCard({
  approval,
  pending,
  error,
  onTap,
  onDismissError,
}: {
  approval: PlayApproval;
  pending: boolean;
  error?: string;
  onTap: Props["onTap"];
  onDismissError: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const question = approval.kind === "question";
  const options = question ? (approval.options ?? []) : [];
  const approveLabel = approval.kind === "scope" ? "Allow" : "Approve";
  const approve = (answer?: string, confirmed?: boolean) =>
    onTap({
      action: "approve",
      approval,
      ...(answer ? { answer } : null),
      ...(confirmed ? { confirmed } : null),
    });
  return (
    <View style={styles.approval}>
      <View style={styles.approvalHead}>
        <Ionicons
          name={question ? "help-circle-outline" : "shield-checkmark-outline"}
          size={16}
          color={theme.color.danger}
        />
        <Text style={styles.approvalKind}>{approvalKindLabel(approval)}</Text>
        <Text style={styles.approvalProject} numberOfLines={1}>
          {approval.project}
        </Text>
      </View>
      <Text style={styles.approvalText}>{approval.summary}</Text>
      {approval.detail ? (
        <Text style={styles.detail} numberOfLines={6} selectable>
          {approval.detail}
        </Text>
      ) : null}
      {approval.addProjects?.length ? (
        <Field label="Adds" text={approval.addProjects.join(", ")} />
      ) : null}
      <Field label="Why" text={approval.why} />
      <Field label="Consequence" text={approval.consequence} />
      <Text
        style={[
          styles.field,
          { color: approval.blocksDelivery ? theme.color.attention : theme.color.textDim },
        ]}
      >
        {approval.blocksDelivery
          ? "Denying this blocks delivery."
          : "Denying this does not block delivery."}
      </Text>
      {error ? <ErrorLine text={error} onDismiss={onDismissError} /> : null}
      {pending ? (
        <View style={styles.row}>
          <ActivityIndicator color={theme.color.text} />
          <Text style={styles.dim}>Sending to your computer…</Text>
        </View>
      ) : confirming ? (
        <View style={styles.stack}>
          <Text style={styles.confirmText}>
            {approval.kind === "scope"
              ? "Let this work touch more projects?"
              : `Approve this ${approvalKindLabel(approval)}?`}
          </Text>
          <View style={styles.row}>
            <Pill
              kind="primary"
              label={`Yes, ${approveLabel.toLowerCase()}`}
              onPress={() => {
                setConfirming(false);
                approve(undefined, true);
              }}
            />
            <Pill label="Not yet" onPress={() => setConfirming(false)} />
          </View>
        </View>
      ) : (
        <View style={styles.row}>
          {question && options.length > 0 ? (
            options.map((option) => (
              <Pill key={option} kind="primary" label={option} onPress={() => approve(option)} />
            ))
          ) : (
            <Pill
              kind="primary"
              label={approveLabel}
              onPress={() => (approvalNeedsConfirm(approval) ? setConfirming(true) : approve())}
            />
          )}
          <Pill label="Deny" onPress={() => onTap({ action: "deny", approval })} />
        </View>
      )}
    </View>
  );
}

/**
 * A plain question a captain or coder waits on: tap an option (or type an
 * answer) and it goes straight back. A risky step only shows here; it is
 * answered on its approval card or at the computer.
 */
function QuestionCard({
  question,
  pending,
  error,
  onAnswer,
  onDismissError,
}: {
  question: PlayQuestion;
  pending: boolean;
  error?: string;
  onAnswer?: Props["onAnswer"];
  onDismissError: () => void;
}) {
  const [draft, setDraft] = useState("");
  const choices = questionChoices(question);
  const takesText = questionTakesText(question);
  const who = question.role === "coder" ? "Coder" : "Captain";
  const several = question.questions.length > 1;
  return (
    <View style={styles.question}>
      <View style={styles.approvalHead}>
        <Ionicons name="chatbubble-ellipses-outline" size={16} color={theme.color.accent} />
        <Text style={[styles.approvalKind, { color: theme.color.accent }]}>{`${who} asks`}</Text>
        {question.project ? (
          <Text style={styles.approvalProject} numberOfLines={1}>
            {question.project}
          </Text>
        ) : null}
      </View>
      {question.questions.map((q) => (
        <View key={q.id} style={styles.stackTight}>
          <Text style={styles.approvalText}>{q.question}</Text>
          {q.detail ? <Text style={styles.dim}>{q.detail}</Text> : null}
          {several && q.options?.length ? (
            <Text style={styles.dim}>{q.options.map((o) => o.label).join(" · ")}</Text>
          ) : null}
        </View>
      ))}
      {question.riskyStep ? (
        <Text style={styles.dim}>
          A risky step: answer it on its approval card or at the computer.
        </Text>
      ) : several ? (
        <Text style={styles.dim}>Several parts: answer by talking to Pew, or at the computer.</Text>
      ) : null}
      {error ? <ErrorLine text={error} onDismiss={onDismissError} /> : null}
      {!onAnswer || question.riskyStep || several ? null : pending ? (
        <View style={styles.row}>
          <ActivityIndicator color={theme.color.text} />
          <Text style={styles.dim}>Sending to your computer…</Text>
        </View>
      ) : (
        <View style={styles.stack}>
          {choices.length ? (
            <View style={styles.row}>
              {choices.map((c) => (
                <Pill
                  key={c.value}
                  kind="primary"
                  label={c.label}
                  onPress={() => onAnswer(question, c.value)}
                />
              ))}
            </View>
          ) : null}
          {takesText ? (
            <View style={styles.row}>
              <TextInput
                style={styles.input}
                value={draft}
                onChangeText={setDraft}
                placeholder={choices.length ? "Or type an answer" : "Type an answer"}
                placeholderTextColor={theme.color.textFaint}
                accessibilityLabel="Answer"
                maxLength={4000}
                multiline
              />
              <Pill
                kind="primary"
                label="Send"
                onPress={() => {
                  if (!draft.trim()) return;
                  onAnswer(question, draft);
                  setDraft("");
                }}
              />
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}

function confirmQuestion(control: ObjectiveControl, o: PlayObjective): string {
  switch (control) {
    case "authorize": {
      const projects = o.projects.length ? o.projects.join(", ") : "its projects";
      return `Start ${o.jobs.length === 1 ? "1 job" : `${o.jobs.length} jobs`} in ${projects}, exactly as planned?`;
    }
    case "verify":
      return "Accept this evidence as verified? Closing the promise in DAVE stays a separate step.";
    case "cancel":
      return "Cancel this work? Running coders stop; their worktrees are kept.";
    default:
      return "";
  }
}

function ObjectiveCard({
  objective: o,
  store,
  work,
  expanded,
  onToggle,
  onTap,
  onDismissError,
  onEvidence,
}: {
  objective: PlayObjective;
  store: PlayStore;
  work: WorkView;
  expanded: boolean;
  onToggle: () => void;
  onTap: Props["onTap"];
  onDismissError: Props["onDismissError"];
  onEvidence?: Props["onEvidence"];
}) {
  const [confirming, setConfirming] = useState<ObjectiveControl | undefined>(undefined);
  const stage = stageOf(o);
  const color = TONE[stage.tone];
  const approvals = pendingApprovals(store, o.objectiveId);
  const key = tapKey({ action: "pause", objective: o });
  const pending = work.pending[key] === true;
  const error = work.errors[key];
  const controls = objectiveControls(o);
  const rows = expanded ? jobRows(o) : [];
  const timeline = expanded ? objectiveTimeline(store, o.objectiveId) : [];
  const hasEvidence = o.artifacts.length > 0 || o.jobs.some((j) => j.evidence);
  const run = (control: ObjectiveControl, confirmed?: boolean) => {
    if (control === "authorize" || control === "verify") onTap({ action: control, objective: o });
    else onTap({ action: control, objective: o, ...(confirmed ? { confirmed } : null) });
  };
  return (
    <View style={styles.card}>
      <View style={[styles.bar, { backgroundColor: color }]} />
      <View style={styles.cardBody}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={`${o.title}. ${stage.label}`}
          accessibilityHint={expanded ? "Hides the plan" : "Shows the plan, jobs and evidence"}
          onPress={() => {
            haptics.tap();
            onToggle();
          }}
          style={styles.stack}
        >
          <View style={styles.cardTop}>
            <Text style={styles.project} numberOfLines={1}>
              {o.projects.join(" · ") || "EZ Coder Play"}
            </Text>
            <View style={[styles.badge, { backgroundColor: color + "26" }]}>
              <View style={[styles.dot, { backgroundColor: color }]} />
              <Text style={[styles.badgeText, { color }]}>{stage.label}</Text>
            </View>
          </View>
          <Text style={styles.title} numberOfLines={expanded ? undefined : 2}>
            {o.title}
          </Text>
          {stage.hint ? <Text style={styles.dim}>{stage.hint}</Text> : null}
          <View style={styles.cardTop}>
            <Text style={styles.dim}>
              {o.jobs.length
                ? `${o.jobs.length} ${o.jobs.length === 1 ? "job" : "jobs"}`
                : "No plan yet"}
            </Text>
            <Ionicons
              name={expanded ? "chevron-up" : "chevron-down"}
              size={16}
              color={theme.color.textFaint}
            />
          </View>
        </Pressable>

        {approvals.map((a) => (
          <ApprovalCard
            key={a.approvalId}
            approval={a}
            pending={work.pending[`approval:${a.approvalId}`] === true}
            error={work.errors[`approval:${a.approvalId}`]}
            onTap={onTap}
            onDismissError={() => onDismissError(`approval:${a.approvalId}`)}
          />
        ))}

        {expanded ? (
          <View style={styles.plan}>
            {o.outcome ? <Field label="Outcome" text={o.outcome} /> : null}
            {rows.length > 0 ? <Text style={styles.subTitle}>Plan</Text> : null}
            {rows.map((row) => {
              const jobKey = `job:${row.job.jobId}`;
              return (
                <View key={row.job.jobId} style={styles.job}>
                  <View style={[styles.dot, styles.jobDot, { backgroundColor: TONE[row.tone] }]} />
                  <View style={styles.jobBody}>
                    <Text style={styles.jobTitle}>{row.job.title}</Text>
                    <Text style={styles.dim}>
                      {`${row.job.project} · `}
                      <Text style={{ color: TONE[row.tone] }}>{row.label}</Text>
                      {row.after.length ? `  ·  after ${row.after.join(", ")}` : ""}
                    </Text>
                    {row.job.evidence?.blockers.map((b) => (
                      <Text key={b} style={[styles.dim, { color: theme.color.attention }]}>
                        {b}
                      </Text>
                    ))}
                    {work.errors[jobKey] ? (
                      <ErrorLine
                        text={work.errors[jobKey]}
                        onDismiss={() => onDismissError(jobKey)}
                      />
                    ) : null}
                    {row.canRetry ? (
                      <View style={styles.row}>
                        {work.pending[jobKey] ? (
                          <ActivityIndicator color={theme.color.text} />
                        ) : (
                          <Pill
                            icon="refresh"
                            label="Retry job"
                            onPress={() =>
                              onTap({ action: "retry", objective: o, jobId: row.job.jobId })
                            }
                          />
                        )}
                      </View>
                    ) : null}
                  </View>
                </View>
              );
            })}
            {o.risks.length ? <Field label="Risks" text={o.risks.join("; ")} /> : null}
            {o.humanOnly.length ? (
              <Field label="Only you can" text={o.humanOnly.join("; ")} />
            ) : null}
            {hasEvidence && onEvidence ? (
              <View style={styles.row}>
                <Pill
                  icon="document-text-outline"
                  label={o.artifacts.length ? `Evidence · ${o.artifacts.length}` : "Evidence"}
                  onPress={() => onEvidence(o.objectiveId)}
                />
              </View>
            ) : null}
            {timeline.length ? (
              <View style={styles.timeline}>
                {timeline.map((e) => (
                  <Text key={e.seq} style={styles.tlText}>
                    {e.summary}
                  </Text>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}

        {error ? <ErrorLine text={error} onDismiss={() => onDismissError(key)} /> : null}
        {controls.length > 0 ? (
          pending ? (
            <View style={styles.row}>
              <ActivityIndicator color={theme.color.text} />
              <Text style={styles.dim}>Sending to your computer…</Text>
            </View>
          ) : confirming ? (
            <View style={styles.stack}>
              <Text style={styles.confirmText}>{confirmQuestion(confirming, o)}</Text>
              <View style={styles.row}>
                <Pill
                  kind={CONTROL[confirming].kind}
                  label={`Yes, ${CONTROL[confirming].label.toLowerCase()}`}
                  onPress={() => {
                    const control = confirming;
                    setConfirming(undefined);
                    run(control, true);
                  }}
                />
                <Pill label="Not yet" onPress={() => setConfirming(undefined)} />
              </View>
            </View>
          ) : (
            <View style={styles.row}>
              {controls.map((control) => (
                <Pill
                  key={control}
                  icon={CONTROL[control].icon}
                  kind={CONTROL[control].kind}
                  label={CONTROL[control].label}
                  onPress={() =>
                    controlNeedsConfirm(control) ? setConfirming(control) : run(control)
                  }
                />
              ))}
            </View>
          )
        ) : null}
      </View>
    </View>
  );
}

export function WorkSection({ work, onTap, onDismissError, focusId, onEvidence, onAnswer }: Props) {
  const { store } = work;
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const objectives = orderedObjectives(store, focusId);
  const loose = looseApprovals(store);
  const questions = openQuestions(store);
  const openByDefault = (o: PlayObjective) => o.objectiveId === focusId || stageOf(o).needsYou;
  return (
    <View style={styles.stack}>
      <Text style={styles.sectionTitle}>{`Work · ${objectives.length}`}</Text>
      {!store.available ? (
        <Text style={styles.dim}>
          {store.reason ?? "EZ Coder Play isn't reachable. This is the last known state."}
        </Text>
      ) : null}
      {questions.map((q) => (
        <QuestionCard
          key={q.questionId}
          question={q}
          pending={work.pending[questionKey(q)] === true}
          error={work.errors[questionKey(q)]}
          onAnswer={onAnswer}
          onDismissError={() => onDismissError(questionKey(q))}
        />
      ))}
      {loose.map((a) => (
        <ApprovalCard
          key={a.approvalId}
          approval={a}
          pending={work.pending[`approval:${a.approvalId}`] === true}
          error={work.errors[`approval:${a.approvalId}`]}
          onTap={onTap}
          onDismissError={() => onDismissError(`approval:${a.approvalId}`)}
        />
      ))}
      {objectives.map((o) => (
        <ObjectiveCard
          key={o.objectiveId}
          objective={o}
          store={store}
          work={work}
          expanded={toggled[o.objectiveId] ?? openByDefault(o)}
          onToggle={() =>
            setToggled((prev) => ({
              ...prev,
              [o.objectiveId]: !(prev[o.objectiveId] ?? openByDefault(o)),
            }))
          }
          onTap={onTap}
          onDismissError={onDismissError}
          onEvidence={onEvidence}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: theme.space(2) },
  stackTight: { gap: 4 },
  question: {
    gap: theme.space(2),
    padding: theme.space(3),
    borderRadius: theme.radius.md,
    backgroundColor: theme.color.accent + "1a",
  },
  input: {
    flex: 1,
    minHeight: theme.size.touch,
    color: theme.color.text,
    fontSize: theme.font.body,
    paddingHorizontal: theme.space(3),
    paddingVertical: theme.space(2),
    borderRadius: theme.radius.md,
    backgroundColor: theme.color.surfacePressed,
  },
  row: { flexDirection: "row", gap: theme.space(2), alignItems: "center", flexWrap: "wrap" },
  sectionTitle: {
    color: theme.color.textDim,
    fontSize: theme.font.small,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.6,
  },
  dim: { color: theme.color.textDim, fontSize: theme.font.small },
  card: {
    flexDirection: "row",
    borderRadius: theme.radius.lg,
    backgroundColor: theme.color.surface,
    overflow: "hidden",
  },
  bar: { width: 4 },
  cardBody: { flex: 1, padding: theme.space(3), gap: theme.space(2) },
  cardTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.space(2),
  },
  project: { flex: 1, color: theme.color.textDim, fontSize: theme.font.small, fontWeight: "600" },
  badge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: theme.radius.pill,
  },
  badgeText: { fontSize: theme.font.small, fontWeight: "700" },
  dot: { width: 6, height: 6, borderRadius: 3 },
  title: { color: theme.color.text, fontSize: theme.font.title, fontWeight: "600" },
  plan: {
    gap: theme.space(2),
    paddingTop: theme.space(2),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.color.border,
  },
  subTitle: {
    color: theme.color.textDim,
    fontSize: theme.font.tiny,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.6,
  },
  job: { flexDirection: "row", alignItems: "flex-start", gap: theme.space(2) },
  jobDot: { marginTop: 7 },
  jobBody: { flex: 1, gap: 2 },
  jobTitle: { color: theme.color.text, fontSize: theme.font.body },
  field: { color: theme.color.text, fontSize: theme.font.small + 1, lineHeight: 20 },
  fieldLabel: { color: theme.color.textDim, fontWeight: "700" },
  detail: {
    color: theme.color.text,
    fontSize: theme.font.small,
    fontFamily: "Menlo",
    padding: theme.space(2),
    borderRadius: theme.radius.sm,
    backgroundColor: theme.color.surfacePressed,
  },
  approval: {
    gap: theme.space(2),
    padding: theme.space(3),
    borderRadius: theme.radius.md,
    backgroundColor: theme.color.danger + "1a",
  },
  approvalHead: { flexDirection: "row", alignItems: "center", gap: 6 },
  approvalKind: {
    color: theme.color.danger,
    fontSize: theme.font.small,
    fontWeight: "700",
    textTransform: "uppercase",
  },
  approvalProject: {
    flex: 1,
    color: theme.color.textDim,
    fontSize: theme.font.small,
    fontWeight: "600",
    textAlign: "right",
  },
  approvalText: { color: theme.color.text, fontSize: theme.font.body, fontWeight: "600" },
  confirmText: { color: theme.color.text, fontSize: theme.font.body },
  errorRow: { flexDirection: "row", alignItems: "flex-start", gap: 6 },
  errorText: { flex: 1, color: theme.color.danger, fontSize: theme.font.small },
  timeline: { gap: 4 },
  tlText: { color: theme.color.textDim, fontSize: theme.font.small },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    minHeight: theme.size.touch,
    paddingHorizontal: theme.space(4),
    borderRadius: theme.radius.pill,
    backgroundColor: theme.color.surfacePressed,
  },
  pillPrimary: { backgroundColor: theme.color.accent },
  pillDanger: { backgroundColor: theme.color.danger + "cc" },
  pillText: { fontSize: theme.font.small + 1, fontWeight: "700" },
  pressed: { opacity: 0.7 },
});
