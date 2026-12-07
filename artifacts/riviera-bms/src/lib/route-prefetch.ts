export type ConnectionHints = { saveData?: boolean; effectiveType?: string; downlink?: number };
export function prefetchLimit(mobile: boolean, connection?: ConnectionHints): number {
  if (connection?.saveData || ["slow-2g","2g","3g"].includes(connection?.effectiveType ?? "") ||
      (typeof connection?.downlink === "number" && connection.downlink < 1.5)) return 0;
  return mobile ? 2 : 4;
}
type Schedule = (callback: () => void) => () => void;
// Limit background traffic, wait for the last import to settle, and cancel on
// unmount. No API fetch or financial cache is touched.
export function startRoutePrefetch(importers: Array<() => Promise<unknown>>, limit: number, schedule: Schedule, allowed: () => boolean): () => void {
  let index = 0;
  let stopped = false;
  let cancel: (() => void) | undefined;
  const next = () => {
    if (stopped || index >= Math.min(limit,importers.length) || !allowed()) return;
    cancel = schedule(() => {
      cancel = undefined;
      if (stopped || !allowed()) return;
      const load = importers[index++];
      Promise.resolve().then(load).catch(() => {}).then(next);
    });
  };
  next();
  return () => { stopped = true; cancel?.(); };
}
