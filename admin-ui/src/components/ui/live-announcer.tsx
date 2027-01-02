import * as React from "react";
import { LiveStatus, type LiveStatusPoliteness } from "@/components/ui/live-status";

export interface LiveAnnouncerContextValue {
  announce: (message: string, politeness?: LiveStatusPoliteness) => void;
}

const LiveAnnouncerContext = React.createContext<LiveAnnouncerContextValue | null>(null);

const REANNOUNCE_DELAY_MS = 30;

function normalizeAnnouncement(message: string): string {
  return message.replace(/\s+/g, " ").trim();
}

export function LiveAnnouncerProvider({ children }: { children: React.ReactNode }) {
  const [politeMessage, setPoliteMessage] = React.useState("");
  const [assertiveMessage, setAssertiveMessage] = React.useState("");

  const activeTextRef = React.useRef<Record<LiveStatusPoliteness, string>>({
    polite: "",
    assertive: "",
  });
  const pendingTextRef = React.useRef<Record<LiveStatusPoliteness, string>>({
    polite: "",
    assertive: "",
  });
  const timersRef = React.useRef<
    Record<LiveStatusPoliteness, ReturnType<typeof setTimeout> | null>
  >({
    polite: null,
    assertive: null,
  });

  const announce = React.useCallback(
    (rawMessage: string, politeness: LiveStatusPoliteness = "polite") => {
      const normalized = normalizeAnnouncement(rawMessage);
      if (!normalized) return;

      const setChannel =
        politeness === "assertive" ? setAssertiveMessage : setPoliteMessage;

      const pendingTimer = timersRef.current[politeness];
      if (pendingTimer !== null) {
        globalThis.clearTimeout(pendingTimer);
        timersRef.current[politeness] = null;
      }

      if (
        activeTextRef.current[politeness] === normalized ||
        pendingTextRef.current[politeness] === normalized
      ) {
        // Clear first and reapply in a subsequent tick so assistive technologies
        // detect a DOM mutation and re-announce identical consecutive messages.
        activeTextRef.current[politeness] = "";
        pendingTextRef.current[politeness] = normalized;
        setChannel("");
        timersRef.current[politeness] = globalThis.setTimeout(() => {
          timersRef.current[politeness] = null;
          pendingTextRef.current[politeness] = "";
          activeTextRef.current[politeness] = normalized;
          setChannel(normalized);
        }, REANNOUNCE_DELAY_MS);
        return;
      }

      pendingTextRef.current[politeness] = "";
      activeTextRef.current[politeness] = normalized;
      setChannel(normalized);
    },
    []
  );

  React.useEffect(() => {
    const timers = timersRef.current;
    return () => {
      if (timers.polite !== null) {
        globalThis.clearTimeout(timers.polite);
        timers.polite = null;
      }
      if (timers.assertive !== null) {
        globalThis.clearTimeout(timers.assertive);
        timers.assertive = null;
      }
    };
  }, []);

  const contextValue = React.useMemo<LiveAnnouncerContextValue>(
    () => ({ announce }),
    [announce]
  );

  return (
    <LiveAnnouncerContext.Provider value={contextValue}>
      {children}
      <LiveStatus
        variant="sr-only"
        politeness="polite"
        message={politeMessage}
        data-live-announcer="polite"
      />
      <LiveStatus
        variant="sr-only"
        politeness="assertive"
        message={assertiveMessage}
        data-live-announcer="assertive"
      />
    </LiveAnnouncerContext.Provider>
  );
}

export function useLiveAnnouncer(): LiveAnnouncerContextValue {
  const ctx = React.useContext(LiveAnnouncerContext);
  if (!ctx) {
    throw new Error("useLiveAnnouncer must be used within LiveAnnouncerProvider");
  }
  return ctx;
}

export function useOptionalLiveAnnouncer(): LiveAnnouncerContextValue | null {
  return React.useContext(LiveAnnouncerContext);
}
