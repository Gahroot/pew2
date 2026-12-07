/**
 * EZ Coder Play work on the phone: the Work section's store, the taps sent
 * from it and their answers. A plain object, like `taskController.ts`, so its
 * lifetime is explicit; `usePlayWork.ts` wraps it for React.
 *
 * A tap is a `play.answer` with a fresh random nonce. The daemon turns it into
 * a signed grant only after re-checking it against Play's live state, so all
 * this file decides is which card shows a spinner and which shows a refusal.
 *
 * Nothing is sent until the daemon has sent `play.state` once: an older daemon
 * does not know these frames. Expo-free, bun-tested.
 */
import { wire } from "@pew2/protocol";
import { createAssembler } from "../voice/artifactChunks";
import {
  answerFrame,
  emptyPlayStore,
  evictArtifacts,
  newNonce,
  reducePlay,
  refusalText,
  tapKey,
  questionFrame,
  questionKey,
  type ArtifactEntry,
  type PlayAction,
  type PlayQuestion,
  type PlayStore,
  type Tap,
} from "../voice/playStore";

export interface WorkView {
  store: PlayStore;
  /** Card keys (`tapKey`) with a tap in flight. */
  pending: Record<string, true>;
  /** Card keys with a refused tap, in plain words. */
  errors: Record<string, string>;
  /** Evidence bytes fetched for the viewer, by artifact id. */
  artifacts: Record<string, ArtifactEntry>;
}

export interface PlayDeps {
  /** Sends one sealed message to the daemon; false when not connected. */
  send(message: Record<string, unknown>): boolean;
  onChange(view: WorkView): void;
  newId?: () => string;
  /** Fills the array with secure random bytes. */
  random?: (bytes: Uint8Array) => Uint8Array;
}

const UNREACHABLE = "Your computer is not reachable right now. Try again when it is.";
const LOST = "No answer from your computer. Check the card, then try again.";

function secureRandom(bytes: Uint8Array): Uint8Array {
  const crypto = (globalThis as { crypto?: { getRandomValues?: (b: Uint8Array) => Uint8Array } })
    .crypto;
  if (!crypto?.getRandomValues) throw new Error("No secure random source");
  return crypto.getRandomValues(bytes);
}

export function createPlayController(deps: PlayDeps) {
  const newId =
    deps.newId ?? (() => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  const random = deps.random ?? secureRandom;
  let store: PlayStore = emptyPlayStore;
  /** requestId -> card key. */
  const inFlight = new Map<string, string>();
  let errors: Record<string, string> = {};
  /** A `play.state` asked for after a gap and not yet answered. */
  let syncAsked = false;
  let artifacts: Record<string, ArtifactEntry> = {};
  /** Artifact ids, oldest fetch first, for eviction. */
  let artifactOrder: string[] = [];
  /** requestId -> artifactId. */
  const fetching = new Map<string, string>();
  /** Parts of larger files, until each is whole. */
  const assembler = createAssembler();

  const view = (): WorkView => ({
    store,
    pending: Object.fromEntries([...inFlight.values()].map((key) => [key, true as const])),
    errors,
    artifacts,
  });
  const publish = () => deps.onChange(view());

  function fold(action: PlayAction): void {
    store = reducePlay(store, action);
    if (action.type === "state") syncAsked = false;
    if (store.needsSync && !syncAsked) {
      syncAsked = true;
      deps.send({ t: "play.state" });
    }
    publish();
  }

  const setError = (key: string, text: string | undefined) => {
    const next = { ...errors };
    if (text) next[key] = text;
    else delete next[key];
    errors = next;
  };

  return {
    view,

    /** One tap on a Work card. Ignored until the daemon is known to speak Play. */
    tap(tap: Tap): void {
      if (!store.known) return;
      const key = tapKey(tap);
      if ([...inFlight.values()].includes(key)) return; // one at a time per card
      const requestId = `play-${newId()}`;
      setError(key, undefined);
      let nonce: string;
      try {
        nonce = newNonce(random);
      } catch {
        setError(key, "This phone has no secure random source, so it can't sign a tap.");
        publish();
        return;
      }
      if (deps.send({ ...answerFrame(tap, requestId, nonce) })) inFlight.set(requestId, key);
      else setError(key, UNREACHABLE);
      publish();
    },

    /**
     * Answer a Play channel question from its card: a `play.question` with a
     * fresh nonce. The daemon re-checks the question is open and not a risky
     * step before it signs anything.
     */
    answerQuestion(question: PlayQuestion, value: string): void {
      if (!store.known || question.riskyStep || !value.trim()) return;
      const key = questionKey(question);
      if ([...inFlight.values()].includes(key)) return;
      const requestId = `play-${newId()}`;
      setError(key, undefined);
      let nonce: string;
      try {
        nonce = newNonce(random);
      } catch {
        setError(key, "This phone has no secure random source, so it can't sign a tap.");
        publish();
        return;
      }
      if (deps.send({ ...questionFrame(question, value.trim(), requestId, nonce) }))
        inFlight.set(requestId, key);
      else setError(key, UNREACHABLE);
      publish();
    },

    /**
     * Fetch one artifact's bytes. Already held or on its way: nothing is sent.
     * A failed one is asked for again. Answered to this phone only.
     */
    loadArtifact(artifactId: string): void {
      if (!store.known) return;
      const held = artifacts[artifactId];
      if (held && held.status !== "failed") return;
      const requestId = `art-${newId()}`;
      // `chunked`: this app reassembles files sent in parts (up to 25 MB);
      // an older daemon ignores it and sends one frame.
      const sent = deps.send({ t: "play.artifact", requestId, artifactId, chunked: true });
      if (sent) fetching.set(requestId, artifactId);
      artifacts = {
        ...artifacts,
        [artifactId]: sent ? { status: "loading" } : { status: "failed", error: UNREACHABLE },
      };
      artifactOrder = [...artifactOrder.filter((id) => id !== artifactId), artifactId];
      publish();
    },

    dismissError(key: string): void {
      if (!(key in errors)) return;
      setError(key, undefined);
      publish();
    },

    /** Ask for a fresh snapshot (the Tasks screen opened). Only a daemon that speaks Play is asked. */
    refresh(): void {
      if (store.known) deps.send({ t: "play.state" });
    },

    /**
     * The socket came back. A tap whose answer was lost with it is not known
     * to have happened or not: say so on its card. A fresh nonce makes a
     * second tap safe, and the daemon refuses one on something already answered.
     */
    reconnected(): void {
      if (inFlight.size === 0 && fetching.size === 0) return;
      for (const key of inFlight.values()) setError(key, LOST);
      inFlight.clear();
      // A fetch lost with the socket is simply asked for again on the next look.
      if (fetching.size > 0) {
        const next = { ...artifacts };
        for (const artifactId of fetching.values()) delete next[artifactId];
        artifacts = next;
        fetching.clear();
        assembler.clear();
      }
      publish();
    },

    /** On unpair: forget everything tied to that machine. */
    clear(): void {
      inFlight.clear();
      errors = {};
      syncAsked = false;
      fetching.clear();
      assembler.clear();
      artifacts = {};
      artifactOrder = [];
      store = reducePlay(store, { type: "clear" });
      publish();
    },

    /** Every Play frame from the daemon; anything else is ignored. */
    handleMessage(message: Record<string, unknown>): void {
      switch (message.t) {
        case "play.state": {
          const parsed = wire.PlayStateMessage.safeParse(message);
          if (parsed.success) fold({ type: "state", message: parsed.data });
          return;
        }
        case "play.event": {
          const parsed = wire.PlayEventMessage.safeParse(message);
          if (parsed.success) fold({ type: "event", message: parsed.data });
          return;
        }
        case "play.answer": {
          const parsed = wire.PlayAnswerResult.safeParse(message);
          if (!parsed.success) return;
          const key = inFlight.get(parsed.data.requestId);
          if (key === undefined) return;
          inFlight.delete(parsed.data.requestId);
          // A success needs no words: the snapshot that follows redraws the card.
          setError(key, parsed.data.ok ? undefined : refusalText(parsed.data));
          publish();
          return;
        }
        case "play.artifact": {
          const parsed = wire.PlayArtifactData.safeParse(message);
          if (!parsed.success) return;
          const d = parsed.data;
          const artifactId = fetching.get(d.requestId);
          if (artifactId === undefined || artifactId !== d.artifactId) return;
          const whole = assembler.add(d.requestId, d.ok && !d.data ? { ...d, ok: false } : d);
          // Parts still missing: the card keeps its spinner.
          if (whole.status === "partial") return;
          fetching.delete(d.requestId);
          const entry: ArtifactEntry =
            whole.status === "ok"
              ? {
                  status: "ok",
                  mimeType: whole.mimeType,
                  ...(whole.name ? { name: whole.name } : null),
                  data: whole.data,
                }
              : { status: "failed", error: whole.error };
          artifacts = { ...artifacts, [artifactId]: entry };
          const drop = evictArtifacts(artifacts, artifactOrder);
          if (drop.length) {
            const next = { ...artifacts };
            for (const id of drop) delete next[id];
            artifacts = next;
            artifactOrder = artifactOrder.filter((id) => !drop.includes(id));
          }
          publish();
          return;
        }
        default:
          return;
      }
    },
  };
}

export type PlayController = ReturnType<typeof createPlayController>;
