/**
 * The system notification binding.
 *
 * A finished turn reaches the phone by two routes, and this module is where they
 * are reconciled:
 *
 * - **Local**, scheduled here from a `session.idle` that arrived on the socket.
 *   Instant, private, and only possible while this app's JavaScript is running.
 * - **Remote**, pushed by the daemon (`daemon/src/push.ts`). The only route that
 *   works once iOS has suspended us, which it does within seconds of the app
 *   leaving the screen — the case the whole feature exists for, and the one the
 *   local route could never cover. Before it, a turn that finished while the
 *   phone was in a pocket announced itself on reopening, minutes late.
 *
 * The daemon pushes unconditionally, because it cannot know what this phone is
 * doing (see the note at the `session.idle` broadcast). So both routes can fire
 * for one turn, and deciding between them belongs here: this is the only place
 * that knows whether the app is on screen and which conversation is open.
 *
 * Expo-only. What a banner *says*, and whether a turn deserves one at all, lives
 * in `notificationPolicy.ts`, which stays importable by `bun test`.
 */
import { voicePushRequest } from "../voiceCall";
import { playPushRequest } from "../voice/playStore";
import { Platform } from "react-native";
import * as Notifications from "expo-notifications";
import type { NoticeKind } from "@pew2/protocol";
import type { Notice } from "../notificationPolicy";
import { duplicatePush } from "../notificationPolicy";
import { alertStatus, type AlertStatus } from "../notificationAsk";

/**
 * The conversation currently open, as far as an arriving push is concerned.
 *
 * Module state rather than a hook because `setNotificationHandler` is a global
 * registered once at import, long before any component exists, and it runs for
 * notifications that arrive at arbitrary moments.
 */
let onScreenSessionId: string | undefined;

/** Told by the screen, so an arriving push knows what the user can already see. */
export function setOpenConversation(sessionId: string | undefined): void {
  onScreenSessionId = sessionId;
}

/**
 * A voice call is on screen. Pew tells the user what their agents did, and the
 * call screen shows it, so a banner dropping over Pew mid-sentence is noise:
 * while this is set, banners go to Notification Center only.
 */
let onCall = false;
export function setOnCall(active: boolean): void {
  onCall = active;
}

const NOTICE_KINDS: readonly NoticeKind[] = ["finished", "failed", "approval", "question"];

function kindOf(value: unknown): NoticeKind | undefined {
  return NOTICE_KINDS.find((kind) => kind === value);
}

/**
 * Take a conversation's banners out of Notification Center.
 *
 * Called when that conversation is on screen with the app in front: the reply
 * is being read and the approval sheet is up, so a banner left behind is a
 * stale "needs your OK" for a request that may already be answered. Errors are
 * swallowed: tidying the tray must never cost the conversation anything.
 */
export async function clearConversationNotices(sessionId: string): Promise<void> {
  try {
    const shown = await Notifications.getPresentedNotificationsAsync();
    const mine = shown.filter((n) => n.request.content.data?.sessionId === sessionId);
    await Promise.all(mine.map((n) => Notifications.dismissNotificationAsync(n.request.identifier)));
  } catch {
    // Nothing to do about it.
  }
}

/**
 * Set the app icon's badge: conversations stopped on an answer from you.
 *
 * The daemon sends the same count on every push, so the badge is right while
 * the app is asleep; this keeps it right while the app is awake, and clears it
 * once the last approval is given. Same failure rule as the rest of this file.
 */
export async function setWaitingBadge(count: number): Promise<void> {
  try {
    await Notifications.setBadgeCountAsync(Math.max(0, count));
  } catch {
    // A refused permission also refuses the badge; nothing to tell anyone.
  }
}

/**
 * Turns this app has already raised a local banner for, and when.
 *
 * The window that follows is short because these two routes race by design: the
 * socket message and the push are sent by the same daemon at the same moment,
 * and differ only by the trip through Apple or Google.
 */
const announcedAt = new Map<string, number>();

/**
 * Long enough to cover a push crossing the internet, short enough that a genuine
 * second turn in the same conversation is never swallowed. Agents do not finish
 * twice in ten seconds.
 */
const DUPLICATE_WINDOW_MS = 10_000;

function rememberAnnounced(sessionId: string): void {
  const now = Date.now();
  announcedAt.set(sessionId, now);
  // Bounded without a timer: a map keyed by session would otherwise grow for
  // the life of the process, and this path runs on every finished turn.
  for (const [id, at] of announcedAt) {
    if (now - at > DUPLICATE_WINDOW_MS) announcedAt.delete(id);
  }
}

/**
 * Whether to show a notification that has arrived while the app is awake.
 *
 * Only ever consulted in the foreground: once iOS suspends this app the system
 * presents pushes without asking, which is the entire point of them.
 *
 * Locally scheduled banners are shown unconditionally, because `finishedNotice`
 * already decided they were worth showing — re-judging them here would apply the
 * same rule twice and get it wrong the second time.
 */
Notifications.setNotificationHandler({
  handleNotification: async (notification) => {
    const data = notification.request.content.data as
      | { sessionId?: unknown; local?: unknown; kind?: unknown }
      | undefined;
    const suppressed = duplicatePush({
      local: data?.local === true,
      sessionId: typeof data?.sessionId === "string" ? data.sessionId : undefined,
      kind: kindOf(data?.kind),
      openSessionId: onScreenSessionId,
      announcedAt: typeof data?.sessionId === "string" ? announcedAt.get(data.sessionId) : undefined,
      now: Date.now(),
      windowMs: DUPLICATE_WINDOW_MS,
    });
    // This handler only runs with the app in front, which is where the app
    // plays its own sounds; a system chime on top would be two sounds for one
    // event. Off screen the system plays the banner's sound, from either route.
    return {
      shouldShowBanner: !suppressed && !onCall,
      shouldShowList: !suppressed,
      shouldPlaySound: false,
      shouldSetBadge: false,
    };
  },
});

/** Android requires a channel before anything is delivered. */
const CHANNEL = "agent-turns";

/**
 * Groups the reply box onto the banner. No `:` or `-`: the SDK documents those
 * as breaking category matching.
 */
const CATEGORY = "agentTurn";

/** The reply action's id, echoed back on the response. */
export const REPLY_ACTION = "reply";

/** A granted permission, remembered so every turn is not a native round trip. */
let granted: Promise<boolean> | undefined;

/** The channel and the reply box, set up once per launch. */
let prepared: Promise<void> | undefined;

/**
 * Register the inline reply box.
 *
 * Both platforms support a text-input action, and both surface it the same
 * way: long-press (or pull down) the banner and a field appears. Answering an
 * agent is usually one line — "yes, do that" — so making the round trip through
 * app launch, drawer, session, keyboard is most of the cost of the answer.
 *
 * `opensAppToForeground: false` keeps the user where they are; the reply is
 * sent over the existing socket instead.
 */
async function registerCategory(): Promise<void> {
  await Notifications.setNotificationCategoryAsync(CATEGORY, [
    {
      identifier: REPLY_ACTION,
      buttonTitle: "Reply",
      textInput: { submitButtonTitle: "Send", placeholder: "Reply to the agent…" },
      options: { opensAppToForeground: false },
    },
  ]);
}

/**
 * Create the Android channel and register the reply box, without asking for
 * anything.
 *
 * Split from asking because the push token is fetched on every connection,
 * and the channel has to exist before a push names it: Expo shows nothing at
 * all for a push addressed to a channel the device has not created. Asking,
 * though, waits for the first message sent (see `ensureNotificationPermission`).
 */
function prepare(): Promise<void> {
  prepared ??= (async () => {
    if (Platform.OS === "android") {
      await Notifications.setNotificationChannelAsync(CHANNEL, {
        name: "Agent activity",
        // The agent finishing, or stopping to ask, is the thing the user is
        // waiting on: it earns a heads-up banner rather than a silent tray entry.
        importance: Notifications.AndroidImportance.HIGH,
      });
    }
    // Registered before the first banner, or it is delivered without the reply
    // box. Failing here must not cost the notification itself.
    await registerCategory().catch(() => {});
  })().catch(() => {
    // Let the next call try again rather than remembering a failure.
    prepared = undefined;
  });
  return prepared;
}

/**
 * Whether notifications are already allowed, without ever showing the system
 * prompt.
 *
 * What the push registration on connect uses. It used to ask, which put the
 * system prompt on screen moments after pairing, before the user had sent
 * anything or had any reason to want a notification, and a "Don't Allow" given
 * then is close to permanent on iOS.
 */
export async function notificationsAllowed(): Promise<boolean> {
  try {
    await prepare();
    return (await Notifications.getPermissionsAsync()).granted;
  } catch {
    return false;
  }
}

/**
 * The full permission state, without ever prompting: granted, denied (only
 * Settings can change it), or undetermined (the system prompt can still ask).
 * Unreadable counts as undetermined, so the card offers the prompt.
 */
export async function notificationStatus(): Promise<AlertStatus> {
  try {
    const read = await Notifications.getPermissionsAsync();
    return alertStatus({ granted: read.granted, canAskAgain: read.canAskAgain, status: read.status });
  } catch {
    return "undetermined";
  }
}

async function request(): Promise<boolean> {
  await prepare();
  const existing = await Notifications.getPermissionsAsync();
  if (existing.granted) return true;
  if (!existing.canAskAgain) return false;
  const asked = await Notifications.requestPermissionsAsync();
  return asked.granted;
}

/**
 * Ask for permission, caching only a yes.
 *
 * A no is re-checked because the user can grant it in Settings later, and
 * remembering the refusal would keep the app silent until it was relaunched.
 * That costs a native read per finished turn and never a second prompt: iOS
 * clears `canAskAgain` after the first refusal.
 *
 * Failures resolve false rather than throwing: notifications are an addition to
 * the app, and a simulator or a locked-down device must not break the session
 * that triggered this.
 */
export function ensureNotificationPermission(): Promise<boolean> {
  if (granted) return granted;
  const attempt = request().catch(() => false);
  granted = attempt.then((ok) => {
    // Drop the cache on a no, so the next turn asks the system again.
    if (!ok) granted = undefined;
    return ok;
  });
  return granted;
}

/**
 * Present a banner now.
 *
 * `trigger: null` means immediately. Deliberately not awaited by callers, and
 * errors are swallowed for the same reason as haptics: a denied permission must
 * never interfere with rendering the turn that just arrived.
 */
export async function notify(notice: Notice): Promise<void> {
  try {
    if (!(await ensureNotificationPermission())) return;
    // Recorded before the await that presents it: the daemon's push for this
    // same turn is in flight right now, and marking this late would let it
    // through as a second banner.
    rememberAnnounced(notice.sessionId);
    await Notifications.scheduleNotificationAsync({
      content: {
        title: notice.title,
        body: notice.body,
        // Read back on tap to open the right conversation, and on a reply to
        // address the right agent. `local` marks who scheduled it, so the
        // handler above can tell this banner from the daemon's push for the
        // same turn and drop the loser rather than showing both.
        data: { sessionId: notice.sessionId, local: true },
        // What attaches the inline reply box.
        categoryIdentifier: CATEGORY,
        // The same sound the daemon's push asks for. Silent in front of the
        // user (the handler above declines it there), heard when this banner
        // is raised behind another app, exactly like the push it stands in for.
        sound: "default",
        ...(Platform.OS === "android" ? { channelId: CHANNEL } : null),
      },
      trigger: null,
    });
  } catch {
    // Nothing to do about it, and nothing worth interrupting the user for.
  }
}

/** What the user did with a banner. */
export interface NotificationChoice {
  sessionId: string;
  /** Present when they replied inline rather than tapping through. */
  text?: string;
}

function choiceOf(
  response: Notifications.NotificationResponse | null,
): NotificationChoice | undefined {
  const data = response?.notification.request.content.data;
  // A voice push opens a call (`onVoiceRequest`), not a conversation.
  if (voicePushRequest(data)) return undefined;
  const sessionId = data?.sessionId;
  if (typeof sessionId !== "string") return undefined;
  const replied = response?.actionIdentifier === REPLY_ACTION;
  const text = replied ? response?.userText?.trim() : undefined;
  // An empty reply box submitted is not a prompt; treat it as a plain tap.
  return { sessionId, text: text ? text : undefined };
}

/**
 * Responses already acted on, so one interaction is never handled twice.
 *
 * The launch response is *also* delivered to a listener subscribed soon after,
 * and a remounting subscriber reads it again. Opening a session twice is
 * invisible, but a reply is a prompt: sending it twice would put the same
 * message to the agent two or three times.
 */
const handled = new Set<string>();

/**
 * Report what the user did with a banner: tapped it, or replied inline.
 *
 * Also fires for the interaction that launched the app from cold:
 * `getLastNotificationResponse` holds it, and without that the most common
 * path — phone locked, banner arrives, tap — would open the app on whatever was
 * last on screen instead of the conversation the banner was about.
 *
 * A reply sent while the app is not running arrives here at the next launch
 * for the same reason. That is the honest bound on a text action with no
 * server: the socket only exists while the app does.
 *
 * @returns an unsubscribe function.
 */
/**
 * Report a tapped voice push (`{voice:true, focus?}`), which may carry no
 * `sessionId` — `choiceOf` would drop it, so it has its own route. Same
 * launch-response and dedup rules as `onNotificationChoice`.
 */
export function onVoiceRequest(act: (request: { focus?: string }) => void): () => void {
  const once = (response: Notifications.NotificationResponse | null) => {
    if (!response) return;
    const request = voicePushRequest(response.notification.request.content.data);
    if (!request) return;
    const key = `voice:${response.notification.request.identifier}`;
    if (handled.has(key)) return;
    handled.add(key);
    act(request);
  };
  once(Notifications.getLastNotificationResponse());
  const subscription = Notifications.addNotificationResponseReceivedListener(once);
  return () => subscription.remove();
}

/**
 * Report a tapped EZ Coder Play push (`{play:true, objectiveId?, approvalId?}`):
 * it leads to the Work item on the Tasks screen, not a conversation. Same
 * launch-response and dedup rules as `onVoiceRequest`.
 */
export function onPlayRequest(act: (request: { objectiveId?: string; approvalId?: string }) => void): () => void {
  const once = (response: Notifications.NotificationResponse | null) => {
    if (!response) return;
    const request = playPushRequest(response.notification.request.content.data);
    if (!request) return;
    const key = `play:${response.notification.request.identifier}`;
    if (handled.has(key)) return;
    handled.add(key);
    act(request);
  };
  once(Notifications.getLastNotificationResponse());
  const subscription = Notifications.addNotificationResponseReceivedListener(once);
  return () => subscription.remove();
}

export function onNotificationChoice(act: (choice: NotificationChoice) => void): () => void {
  const once = (response: Notifications.NotificationResponse | null) => {
    if (!response) return;
    // Keyed by the interaction rather than the banner, so a tap and a reply on
    // one notification stay distinct. A banner is consumed when answered, so
    // there is no second identical response to lose.
    const key = `${response.notification.request.identifier}:${response.actionIdentifier}:${response.userText ?? ""}`;
    if (handled.has(key)) return;
    const choice = choiceOf(response);
    if (!choice) return;
    handled.add(key);
    act(choice);
  };

  once(Notifications.getLastNotificationResponse());
  const subscription = Notifications.addNotificationResponseReceivedListener(once);
  return () => subscription.remove();
}
