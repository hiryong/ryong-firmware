/** Whether the connected keyboard has a newer released firmware, for the tab badge. Set by
 * FirmwareUpdateCard (always mounted in the hidden settings pane), read by RuntimePanel. */
import { useSyncExternalStore } from "react";

let available = false;
const listeners = new Set<() => void>();
export function setNewFirmware(v: boolean) {
  if (v === available) return;
  available = v; listeners.forEach((l) => l());
}
export function useNewFirmware() {
  return useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => available);
}
/** The newest release (highest build run) is the one to have; older channels don't count. */
export function newestRelease<R extends { run_id: number }>(releases: Record<string, R>) {
  return Object.values(releases).reduce<R | null>((a, r) => (!a || r.run_id > a.run_id ? r : a), null);
}
