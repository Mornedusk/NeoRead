import { useLayoutEffect, useRef, useState } from "react";

/** One mounted dialog session. Leaving a tab cancels reads, never writes. */
export function useSettingsSnapshot<T>(
  active: boolean,
  read: (signal: AbortSignal) => Promise<T>,
  interval: (snapshot: T) => number | undefined,
) {
  const [snapshot, setSnapshot] = useState<T>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [foreground, setForeground] = useState(() => !document.hidden);
  const writing = useRef(false);
  const verify = useRef<((data: T) => void) | null>(null);
  const reader = useRef<{ sequence: number; controller?: AbortController }>({
    sequence: 0,
  });
  function cancelRead() {
    // Invalidate the generation even if the transport has already resolved.
    reader.current.controller?.abort();
    reader.current = { sequence: reader.current.sequence + 1 };
  }
  const resume = useRef<((data?: T) => void) | null>(null);
  const session = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const lifetime = new AbortController();
    session.current = lifetime;
    const blur = () => setForeground(false);
    const visible = () => setForeground(!document.hidden);
    window.addEventListener("blur", blur);
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      lifetime.abort();
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);

  useLayoutEffect(() => {
    if (!active || !foreground) return;
    function refresh(previous?: T) {
      if (writing.current) return;
      cancelRead();
      const controller = new AbortController();
      reader.current.controller = controller;
      const { sequence } = reader.current;
      const { signal } = controller;
      async function poll() {
        try {
          const data = await read(signal);
          if (reader.current.sequence !== sequence) return;
          setSnapshot(data);
          verify.current?.(data);
          verify.current = null;
          setBusy(false);
          setError("");
          schedule(data);
        } catch (e) {
          if (reader.current.sequence === sequence)
            setError((e as Error).message);
        }
      }
      let timer: ReturnType<typeof setTimeout>;
      function schedule(data: T) {
        const delay = interval(data);
        if (delay !== undefined) timer = setTimeout(poll, delay);
      }
      signal.addEventListener("abort", () => clearTimeout(timer));
      if (previous) schedule(previous);
      else void poll();
    }
    resume.current = refresh;
    refresh();
    return () => {
      resume.current = null;
      cancelRead();
    };
  }, [active, foreground, read, interval]);

  async function run(
    action: (session: AbortSignal) => Promise<T | undefined>,
    onSuccess?: (data: T) => void,
    verifyAfterFailure?: (data: T) => void,
  ) {
    const signal = session.current?.signal;
    if (
      !signal ||
      signal.aborted ||
      writing.current ||
      verify.current ||
      !resume.current
    )
      return;
    cancelRead();
    writing.current = true;
    setBusy(true);
    setError("");
    let next = snapshot;
    try {
      const data = await action(signal);
      if (signal.aborted) return;
      if (data) {
        next = data;
        setSnapshot(data);
        onSuccess?.(data);
      }
    } catch (e) {
      if (signal.aborted) return;
      // A lost write response is ambiguous. Confirm with a fresh read before
      // allowing a retry, even if the user has meanwhile switched tabs.
      verify.current = verifyAfterFailure ?? null;
      if (!verifyAfterFailure) setError((e as Error).message);
      next = undefined;
    } finally {
      if (!signal.aborted) {
        writing.current = false;
        setBusy(!!verify.current);
        if (next) resume.current?.(next);
        else if (verify.current) resume.current?.();
      }
    }
  }
  return {
    snapshot,
    busy,
    error,
    run,
    retry: () => resume.current?.(),
  };
}
