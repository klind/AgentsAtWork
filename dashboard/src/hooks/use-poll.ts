import { useCallback, useEffect, useRef, useState } from 'react';
import { getJson } from '@/lib/api';

export interface Polled<T> {
  data: T | null;
  /** Why the last read failed, or null after a good one. */
  error: string | null;
  /** Read again now, as after an action. */
  refresh: () => void;
}

/**
 * Reads a path of the runtime's API now and every `everyMs` after, while `active`. Data from the
 * last good read of the same path stays on the page when a later one fails; a new path starts empty.
 */
export function usePoll<T>(path: string | null, everyMs: number, active = true): Polled<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = useRef(path);
  current.current = path;

  const read = useCallback(async () => {
    if (path === null) return;
    try {
      const answer = await getJson<T>(path);
      if (current.current !== path) return;
      setData(answer);
      setError(null);
    } catch (problem) {
      if (current.current !== path) return;
      setError(problem instanceof Error ? problem.message : String(problem));
    }
  }, [path]);

  // What another path answered never shows under this one: another session's transcript, another round's diff.
  const [shownPath, setShownPath] = useState(path);
  if (shownPath !== path) {
    setShownPath(path);
    setData(null);
    setError(null);
  }

  useEffect(() => {
    if (path === null) return;
    void read();
    if (!active) return;
    const timer = setInterval(() => void read(), everyMs);
    return () => clearInterval(timer);
  }, [path, everyMs, active, read]);

  return { data, error, refresh: () => void read() };
}
