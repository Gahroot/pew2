/**
 * React side of EZ Coder Play work (the Tasks screen's Work section): owns the
 * Play controller, re-asks for a fresh snapshot when the Tasks screen opens,
 * and says on a card when a tap's answer was lost with the socket.
 *
 * The daemon sends `play.state` itself after `hello`, so reconnecting needs no
 * request; an older daemon sends none, and then nothing here sends anything.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { emptyPlayStore, type PlayQuestion, type Tap } from "../voice/playStore";
import { createPlayController, type PlayController, type WorkView } from "./playController";

interface Options {
  post: (message: Record<string, unknown>) => boolean;
  online: boolean;
  /** The Tasks screen is open. */
  visible: boolean;
}

export function usePlayWork({ post, online, visible }: Options) {
  const [view, setView] = useState<WorkView>({
    store: emptyPlayStore,
    pending: {},
    errors: {},
    artifacts: {},
  });
  const postRef = useRef(post);
  postRef.current = post;
  const controller = useRef<PlayController | null>(null);
  const get = (): PlayController => {
    controller.current ??= createPlayController({
      send: (m) => postRef.current(m),
      onChange: setView,
    });
    return controller.current;
  };

  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current) get().reconnected();
    wasOnline.current = online;
  }, [online]);

  // Fresh from Play whenever the screen opens; the hello snapshot is the cached one.
  useEffect(() => {
    if (visible && online) get().refresh();
  }, [visible, online]);

  const onFrame = useCallback((message: unknown) => {
    if (message && typeof message === "object")
      get().handleMessage(message as Record<string, unknown>);
  }, []);

  return {
    view,
    onFrame,
    tap: useCallback((tap: Tap) => get().tap(tap), []),
    answerQuestion: useCallback(
      (question: PlayQuestion, value: string) => get().answerQuestion(question, value),
      [],
    ),
    loadArtifact: useCallback((artifactId: string) => get().loadArtifact(artifactId), []),
    dismissError: useCallback((key: string) => get().dismissError(key), []),
    /** On unpair: forget everything tied to that machine. */
    clear: useCallback(() => get().clear(), []),
  };
}
