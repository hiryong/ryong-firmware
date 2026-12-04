/**
 * Key test: press keys and see them light up on the keyboard's own layout. It listens to what the
 * computer receives (keydown/keyup), so it works with any firmware and needs no change on the
 * keyboard. It shows which keys have worked, how long each press lasted, and presses that
 * arrive twice within a few milliseconds of letting go (a chattering switch).
 * Keys that send nothing to the computer (layer, Bluetooth, power keys) can't be checked here.
 */
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import type { Keymap, PhysicalLayout } from "@zmkfirmware/zmk-studio-ts-client/keymap";
import type { GetBehaviorDetailsResponse } from "@zmkfirmware/zmk-studio-ts-client/behaviors";
import { ConnectionContext } from "../rpc/ConnectionContext";
import { LockStateContext } from "../rpc/LockStateContext";
import { LockState } from "@zmkfirmware/zmk-studio-ts-client/core";
import { call_rpc } from "../rpc/logging";
import { hid_usage_page_and_id_from_usage } from "../hid-usages";
import { legendFor } from "./keyLegend";
import { t } from "./i18n";
import { useBehaviors, useLayouts } from "../keyboard/Keyboard";

/** A second press this soon after letting go is almost certainly the switch bouncing. */
export const CHATTER_MS = 40;

// HID keyboard page usage → KeyboardEvent.code
const CODES: Record<number, string> = { 0x28: "Enter", 0x29: "Escape", 0x2a: "Backspace", 0x2b: "Tab", 0x2c: "Space",
  0x2d: "Minus", 0x2e: "Equal", 0x2f: "BracketLeft", 0x30: "BracketRight", 0x31: "Backslash", 0x32: "IntlHash", 0x33: "Semicolon",
  0x34: "Quote", 0x35: "Backquote", 0x36: "Comma", 0x37: "Period", 0x38: "Slash", 0x39: "CapsLock", 0x46: "PrintScreen",
  0x47: "ScrollLock", 0x48: "Pause", 0x49: "Insert", 0x4a: "Home", 0x4b: "PageUp", 0x4c: "Delete", 0x4d: "End", 0x4e: "PageDown",
  0x4f: "ArrowRight", 0x50: "ArrowLeft", 0x51: "ArrowDown", 0x52: "ArrowUp", 0x53: "NumLock", 0x54: "NumpadDivide",
  0x55: "NumpadMultiply", 0x56: "NumpadSubtract", 0x57: "NumpadAdd", 0x58: "NumpadEnter", 0x63: "NumpadDecimal",
  0x64: "IntlBackslash", 0x65: "ContextMenu", 0x87: "IntlRo", 0x89: "IntlYen", 0x8a: "Convert", 0x8b: "NonConvert",
  0x90: "Lang1", 0x91: "Lang2", 0xe0: "ControlLeft", 0xe1: "ShiftLeft", 0xe2: "AltLeft", 0xe3: "MetaLeft",
  0xe4: "ControlRight", 0xe5: "ShiftRight", 0xe6: "AltRight", 0xe7: "MetaRight" };
for (let i = 0; i < 26; i++) CODES[0x04 + i] = `Key${String.fromCharCode(65 + i)}`;
for (let i = 0; i < 9; i++) CODES[0x1e + i] = `Digit${i + 1}`;
CODES[0x27] = "Digit0";
for (let i = 0; i < 12; i++) CODES[0x3a + i] = `F${i + 1}`;
for (let i = 0; i < 12; i++) CODES[0x68 + i] = `F${i + 13}`;
for (let i = 0; i < 9; i++) CODES[0x59 + i] = `Numpad${i + 1}`;
CODES[0x62] = "Numpad0";

/** The KeyboardEvent.code a key usage arrives as, if it is a keyboard key. */
export function codeOf(usage: number): string | undefined {
  let [page, id] = hid_usage_page_and_id_from_usage((usage & 0xffffff) >>> 0);
  page &= 0xff;
  return page === 7 ? CODES[id] : undefined;
}

/** The codes one binding can produce: its key, and for hold-taps the held modifier too. */
export function codesOf(binding: { behaviorId: number; param1: number; param2: number }, behaviors: Record<number, GetBehaviorDetailsResponse>): string[] {
  const name = behaviors[binding.behaviorId]?.displayName ?? "";
  const c = (u: number) => codeOf(u);
  const list = name === "Key Press" || name === "Sticky Key" || name === "Key Toggle" ? [c(binding.param1)]
    : name === "Mod-Tap" || name === "OS Mod-Tap" ? [c(binding.param2), c(binding.param1)]
    : name === "Layer-Tap" ? [c(binding.param2)]
    : [];
  return list.filter((x): x is string => !!x);
}

type KeyStat = { count: number; down: number | null; lastHold: number | null; lastUp: number | null; chatter: number };
const fresh = (): KeyStat => ({ count: 0, down: null, lastHold: null, lastUp: null, chatter: 0 });

export function KeyTest({ active, layouts, layoutIndex, behaviors }: {
  active: boolean; layouts?: PhysicalLayout[]; layoutIndex: number; behaviors: Record<number, GetBehaviorDetailsResponse>;
}) {
  const { conn } = useContext(ConnectionContext), lock = useContext(LockStateContext);
  const ready = !!conn && lock === LockState.ZMK_STUDIO_CORE_LOCK_STATE_UNLOCKED;
  const [keymap, setKeymap] = useState<Keymap | null>(null);
  const [stats, setStats] = useState<KeyStat[]>([]);
  const [strays, setStrays] = useState<string[]>([]);
  const [log, setLog] = useState<{ at: number; text: string; warn?: boolean }[]>([]);
  const codeDown = useRef(new Map<string, number>());

  // the keymap as it is now (edits included), each time the test is opened
  useEffect(() => {
    if (!active || !ready || !conn) return;
    let ignore = false;
    call_rpc(conn, { keymap: { getKeymap: true } }).then((r) => { if (!ignore && r.keymap?.getKeymap) setKeymap(r.keymap.getKeymap); }).catch(() => {});
    return () => { ignore = true; };
  }, [active, ready, conn]);

  const layout = layouts?.[layoutIndex];
  const base = keymap?.layers[0];
  const keys = useMemo(() => (layout?.keys ?? []).map((k, i) => {
    const b = base?.bindings[i];
    const legend = b && keymap ? legendFor(b, behaviors, keymap, k.width / 100) : { main: "" };
    return { k, codes: b ? codesOf(b, behaviors) : [], label: legend.main };
  }), [layout, base, behaviors, keymap]);
  const byCode = useMemo(() => {
    const m = new Map<string, number[]>();
    keys.forEach((x, i) => x.codes.forEach((c) => m.set(c, [...(m.get(c) ?? []), i])));
    return m;
  }, [keys]);
  useEffect(() => { setStats(keys.map(fresh)); setStrays([]); setLog([]); codeDown.current.clear(); }, [keys]);

  useEffect(() => {
    if (!active) return;
    const now = () => performance.now();
    const note = (text: string, warn?: boolean) => setLog((l) => [{ at: Date.now(), text, warn }, ...l].slice(0, 8));
    const press = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      e.preventDefault(); // no browser shortcuts while testing (the system's own, like ⌘Tab, still act)
      if (e.repeat) return;
      const at = now(), where = byCode.get(e.code);
      codeDown.current.set(e.code, at);
      if (!where) { setStrays((s) => s.includes(e.code) ? s : [...s, e.code].slice(-12)); note(t("{c} (not on the base layer)", "{c} (기본 레이어에 없는 키)", { c: e.code })); return; }
      setStats((st) => st.map((s, i) => {
        if (!where.includes(i)) return s;
        const bounce = s.lastUp !== null && at - s.lastUp < CHATTER_MS;
        if (bounce) note(t("{k}: pressed again {ms} ms after letting go — the switch may be chattering", "{k}: 뗀 뒤 {ms}ms 만에 다시 눌림 — 스위치가 튈 수 있어요", { k: keys[i].label || e.code, ms: Math.round(at - s.lastUp!) }), true);
        return { ...s, count: s.count + 1, down: at, chatter: s.chatter + (bounce ? 1 : 0) };
      }));
    };
    const release = (code: string) => {
      const at = now(), start = codeDown.current.get(code);
      codeDown.current.delete(code);
      const where = byCode.get(code);
      if (!where) return;
      setStats((st) => st.map((s, i) => where.includes(i) && s.down !== null ? { ...s, down: null, lastUp: at, lastHold: at - s.down } : s));
      if (start !== undefined) note(t("{k} · held {ms} ms", "{k} · {ms}ms 눌림", { k: keys[where[0]].label || code, ms: Math.round(at - start) }));
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === "MetaLeft" || e.code === "MetaRight") [...codeDown.current.keys()].forEach(release); // macOS sends no keyup for keys let go while ⌘ is held
      else release(e.code);
    };
    const blur = () => [...codeDown.current.keys()].forEach(release);
    window.addEventListener("keydown", press, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", blur);
    return () => { window.removeEventListener("keydown", press, true); window.removeEventListener("keyup", up, true); window.removeEventListener("blur", blur); };
  }, [active, byCode, keys]);

  if (!ready) return <div className="ry-beh"><h1 className="ry-h1">{t("Key test", "키 테스트")}</h1>
    <p>{t("Connect and unlock the keyboard, then press its keys here.", "키보드를 연결하고 잠금을 푼 다음 여기서 키를 눌러 보세요.")}</p></div>;
  if (!layout || !keymap) return <div className="ry-beh"><h1 className="ry-h1">{t("Key test", "키 테스트")}</h1><p role="status">{t("Reading the keyboard…", "키보드를 읽는 중…")}</p></div>;

  const testable = keys.filter((x) => x.codes.length).length;
  const tested = keys.filter((x, i) => x.codes.length && stats[i]?.count).length;
  const chattering = keys.map((x, i) => ({ x, s: stats[i] })).filter(({ s }) => s?.chatter);
  const maxX = Math.max(...layout.keys.map((k) => k.x + k.width)), maxY = Math.max(...layout.keys.map((k) => k.y + k.height));
  const U = 0.6; // svg units per 1/100 U

  return <div className="ry-beh ry-keytest">
    <div><h1 className="ry-h1">{t("Key test", "키 테스트")}</h1>
      <p className="ry-lead">{t("Press every key. Keys that work turn green; a key held down is blue. Uses the base layer.", "키를 하나씩 눌러 보세요. 제대로 들어온 키는 초록색, 누르고 있는 키는 파란색이 돼요. 기본 레이어 기준이에요.")}</p></div>
    <div className="ry-card ry-keytest-board">
      <svg viewBox={`0 0 ${maxX * U} ${maxY * U}`} role="img" aria-label={t("Keys tested so far", "지금까지 확인한 키")}>
        {keys.map(({ k, codes, label }, i) => {
          const s = stats[i], state = !codes.length ? "na" : s?.down !== null && s?.down !== undefined ? "down" : s?.chatter ? "warn" : s?.count ? "ok" : "todo";
          const tr = k.r ? `rotate(${k.r / 100} ${(k.rx || k.x) * U} ${(k.ry || k.y) * U})` : undefined;
          return <g key={i} transform={tr} data-state={state} data-pos={i} data-label={label}>
            <rect x={k.x * U + 2} y={k.y * U + 2} width={k.width * U - 4} height={k.height * U - 4} rx="6" />
            <text x={(k.x + k.width / 2) * U} y={(k.y + k.height / 2) * U + 4} textAnchor="middle">{label.length > 7 ? label.slice(0, 6) + "…" : label}</text>
            {s?.count ? <text className="ry-keytest-n" x={(k.x + k.width) * U - 7} y={k.y * U + 13} textAnchor="end">{s.count}</text> : null}
          </g>;
        })}
      </svg>
      <p className="ry-faint">{t("{n} of {m} keys checked · grey keys (layer, Bluetooth, power…) send nothing to the computer and can't be checked here.",
        "확인한 키 {n} / {m}개 · 회색 키(레이어·블루투스·전원 등)는 컴퓨터로 보내는 입력이 없어서 여기서 확인할 수 없어요.", { n: tested, m: testable })}</p>
      <button className="ry-text" onClick={() => { setStats(keys.map(fresh)); setStrays([]); setLog([]); }}>{t("Start over", "처음부터 다시")}</button>
    </div>
    {chattering.length > 0 && <p role="alert" className="ry-note ry-danger">{t("Pressed twice right after letting go: {k}. If it keeps happening, the switch or its contact may be faulty.",
      "떼자마자 다시 눌린 키: {k}. 계속 그러면 스위치나 접점이 불량일 수 있어요.", { k: chattering.map(({ x, s }) => `${x.label} (${s.chatter})`).join(", ") })}</p>}
    <section className="ry-card" aria-label={t("Last presses", "최근 입력")}>
      <h2 className="ry-card-t">{t("Last presses", "최근 입력")}</h2>
      {log.length ? <ul className="ry-keytest-log">{log.map((l) => <li key={l.at + l.text} className={l.warn ? "ry-danger" : undefined}>{l.text}</li>)}</ul>
        : <p className="ry-faint">{t("Nothing yet.", "아직 없어요.")}</p>}
      {strays.length > 0 && <p className="ry-faint">{t("Also received: {c}", "그 밖에 들어온 입력: {c}", { c: strays.join(", ") })}</p>}
      <p className="ry-faint">{t("A key that only works when held long, or not at all, never reaches the computer: check its switch.", "길게 눌러야만 들어가거나 아예 안 들어가는 키는 컴퓨터까지 입력이 오지 않은 거예요. 그 키의 스위치를 확인해 보세요.")}</p>
    </section>
  </div>;
}

/** The test with its own copy of the layout and behaviors (read when the keyboard unlocks). */
export function KeyTestPane({ active }: { active: boolean }) {
  const [layouts, , layoutIndex] = useLayouts();
  const behaviors = useBehaviors();
  return <KeyTest active={active} layouts={layouts} layoutIndex={layoutIndex} behaviors={behaviors} />;
}
