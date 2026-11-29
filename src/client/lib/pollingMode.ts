/**
 * Polling cadence shared by all queries: fast while a network operation runs (or the device was
 * just unreachable), slow otherwise. Hidden tabs do not poll at all (TanStack Query default).
 */
let fast = false;
export const pollingMode = {
  set(value: boolean) {
    fast = value;
  },
  isFast: () => fast,
  /** Interval for a query: `[fastMs, slowMs]`. */
  pick: (fastMs: number, slowMs: number) => (fast ? fastMs : slowMs),
};
