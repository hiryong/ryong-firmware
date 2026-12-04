/**
 * "Pick a version and install": the released firmware of the connected keyboard's model, installed
 * over the connection it already has (Bluetooth or USB) by the keyboard's own update subsystem
 * (runtime/selfUpdate.ts). No file to download or copy.
 */
import { useContext, useEffect, useRef, useState } from "react";
import { ConnectionContext } from "../rpc/ConnectionContext";
import { LockStateContext } from "../rpc/LockStateContext";
import { LockState } from "@zmkfirmware/zmk-studio-ts-client/core";
import { selfUpdater, uf2ToImage, SelfUpdateInfo } from "./runtime/selfUpdate";
import { t } from "./i18n";
import { newestRelease, setNewFirmware } from "./runtime/firmwareNotice";

type Release = { run_id: number; tag: string; released_at: string; git_sha?: string };
type Updater = NonNullable<Awaited<ReturnType<typeof selfUpdater>>>;
const CHANNELS = ["stable", "beta"] as const;
const channelName = (c: string) => c === "stable" ? t("Stable", "안정판") : t("Beta", "베타");

export function FirmwareUpdateCard() {
  const { conn } = useContext(ConnectionContext), lock = useContext(LockStateContext);
  const ready = !!conn && lock === LockState.ZMK_STUDIO_CORE_LOCK_STATE_UNLOCKED;
  const [updater, setUpdater] = useState<Updater | null | undefined>(undefined);
  const [info, setInfo] = useState<SelfUpdateInfo | null>(null);
  const [releases, setReleases] = useState<Record<string, Release> | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ sent: number; total: number; stage: "download" | "send" | "check" } | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const at = useRef(conn); at.current = conn;

  useEffect(() => {
    let cancelled = false;
    setUpdater(undefined); setInfo(null); setError(null); setConfirm(null);
    if (!ready || !conn || running) return;
    (async () => {
      const u = await selfUpdater(conn);
      if (cancelled) return;
      setUpdater(u);
      if (!u) return;
      const i = await u.info();
      if (cancelled) return;
      setInfo(i);
      const r = await fetch("/api/firmware/channels", { cache: "no-store" }).then((x) => x.ok ? x.json() : Promise.reject(Error(`HTTP ${x.status}`)));
      if (!cancelled) setReleases((r.channels?.[i.model] ?? {}) as Record<string, Release>);
    })().catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn, ready]);

  // leaving the page in the middle would stop the transfer (the keyboard then keeps its old firmware)
  useEffect(() => {
    if (!running) return;
    const guard = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [running]);

  async function install(channel: string) {
    if (!updater || !info) return;
    setConfirm(null); setRunning(channel); setError(null); setDone(false);
    try {
      setProgress({ sent: 0, total: 1, stage: "download" });
      const r = await fetch(`/api/firmware/image?target=${encodeURIComponent(info.model)}&channel=${channel}`, { cache: "no-store" });
      if (!r.ok) throw Error((await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`);
      const image = uf2ToImage(new Uint8Array(await r.arrayBuffer()));
      await updater.install(image, info, (sent, total) => setProgress({ sent, total, stage: sent >= total ? "check" : "send" }));
      setDone(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(null); setProgress(null);
    }
  }

  const installed = (r: Release) => !!r.git_sha && !!info?.buildId && r.git_sha === info.buildId;
  const newest = releases ? newestRelease(releases) : null;
  const isNew = (r: Release) => !done && r === newest && !installed(r);
  useEffect(() => { setNewFirmware(!!(ready && newest && isNew(newest))); });
  useEffect(() => () => setNewFirmware(false), []);
  const date = (s: string) => { const d = new Date(s); return isNaN(+d) ? s : d.toLocaleDateString(); };
  const pct = progress ? Math.floor((progress.sent / Math.max(1, progress.total)) * 100) : 0;

  return <section className="ry-card ry-setcard" aria-label={t("Firmware update", "펌웨어 업데이트")}>
    <h2 className="ry-card-t">{t("Firmware update", "펌웨어 업데이트")}</h2>
    {!conn && <p>{t("Connect the keyboard (Bluetooth or USB) to update it from here. No file to download.", "키보드를 연결하면(블루투스·USB 모두) 여기서 바로 업데이트할 수 있어요. 파일을 받을 필요가 없어요.")}</p>}
    {conn && !ready && !done && <p>{t("Unlock the keyboard (Esc + Backspace) to see its updates.", "키보드 잠금을 풀면(Esc + Backspace) 업데이트를 볼 수 있어요.")}</p>}
    {ready && updater === undefined && !error && <p role="status">{t("Checking the keyboard…", "키보드를 확인하는 중…")}</p>}
    {ready && updater === null && <>
      <p>{t("This keyboard's current firmware can't update itself yet.", "이 키보드의 지금 펌웨어는 아직 스스로 업데이트하지 못해요.")}</p>
      <p className="ry-note">{t("Once only: install a newer firmware over USB (double-press reset, then copy the .uf2 onto the drive that appears). From then on, updates happen here, over Bluetooth or USB.",
        "딱 한 번만 USB로 새 펌웨어를 넣어 주세요(리셋을 두 번 빠르게 누르고, 나타나는 드라이브에 .uf2를 복사). 그다음부터는 여기서 블루투스나 USB로 업데이트돼요.")}</p>
    </>}
    {ready && info && <>
      <p className="ry-faint">{t("Model {m} · installed {b}", "모델 {m} · 설치된 버전 {b}", { m: info.model, b: info.buildId ? info.buildId.slice(0, 7) : t("unknown", "알 수 없음") })}</p>
      {releases && !CHANNELS.some((c) => releases[c]) && <p>{t("Nothing has been released for this keyboard yet.", "이 키보드용으로 배포된 펌웨어가 아직 없어요.")}</p>}
      {releases && CHANNELS.filter((c) => releases[c]).map((c) => {
        const r = releases[c];
        return <div key={c} className="ry-row" style={{ alignItems: "center", gap: 12, margin: "8px 0" }}>
          <span style={{ flex: 1 }}><b>{channelName(c)}</b>{isNew(r) && <span className="ry-new">{t("New", "새 버전")}</span>} <span className="ry-faint">r{r.run_id} · {date(r.released_at)}{r.git_sha ? ` · ${r.git_sha.slice(0, 7)}` : ""}</span></span>
          {installed(r) ? <span className="ry-faint">{t("Installed", "설치됨")}</span>
            : confirm === c ? <span className="ry-gap">
              <button className="ry-text" onClick={() => setConfirm(null)}>{t("Cancel", "취소")}</button>
              <button className="ry-primary" onClick={() => void install(c)}>{t("Install now", "지금 설치")}</button></span>
            : <button className="ry-outline" disabled={!!running || done} onClick={() => setConfirm(c)}>{t("Install", "설치")}</button>}
        </div>;
      })}
      {confirm && <p className="ry-note">{t("About a minute over Bluetooth, much less over USB. Keymap, settings and Bluetooth pairings stay. The keyboard restarts at the end; connect again afterwards.",
        "블루투스로는 1분쯤, USB로는 훨씬 빨리 끝나요. 키맵·설정·블루투스 연결은 그대로예요. 끝나면 키보드가 다시 켜지니 그다음 다시 연결하세요.")}</p>}
    </>}
    {progress && <>
      <p role="status">{progress.stage === "download" ? t("Getting the firmware…", "펌웨어를 가져오는 중…")
        : progress.stage === "send" ? t("Sending to the keyboard… {p}%", "키보드로 보내는 중… {p}%", { p: pct })
        : t("The keyboard is checking it…", "키보드가 확인하는 중…")}</p>
      <progress max={100} value={progress.stage === "download" ? 0 : pct} aria-label={t("Firmware sent", "펌웨어 전송량")} style={{ width: "100%" }} />
      <p className="ry-note">{t("Keep this page open and the keyboard on. If it stops, nothing changes on the keyboard.", "이 페이지를 열어 두고 키보드를 켜 두세요. 중간에 끊기면 키보드는 바뀌지 않고 그대로예요.")}</p>
    </>}
    {done && <p role="status" className="ry-note">{t("Installed. The keyboard is restarting with the new firmware; connect it again in a few seconds.", "설치했어요. 키보드가 새 펌웨어로 다시 켜지고 있어요. 몇 초 뒤 다시 연결하세요.")}</p>}
    {error && <p role="alert" className="ry-note ry-danger">{error}</p>}
  </section>;
}
