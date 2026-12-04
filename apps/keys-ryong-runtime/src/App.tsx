import { AppHeader } from "./AppHeader";
import { UpdateConnectionContext } from "./ryong/runtime/updateContext";
import { RuntimePanel } from "./ryong/RuntimePanel";
import { t } from "./ryong/i18n";

import { create_rpc_connection } from "@zmkfirmware/zmk-studio-ts-client";
import { noteLink, tagged } from "./ryong/runtime/linkKind";
import { call_rpc } from "./rpc/logging";
import { closeConnection } from "./rpc/pipeline";
import { RpcErrorToast } from "./ryong/RpcErrorToast";
import { ConnectProgress, connectPhase } from "./ryong/ConnectProgress";

import type { Notification } from "@zmkfirmware/zmk-studio-ts-client/studio";
import { ConnectionState, ConnectionContext } from "./rpc/ConnectionContext";
import { Dispatch, useCallback, useEffect, useState } from "react";
import { ConnectModal, TransportFactory } from "./ConnectModal";

import type { RpcTransport } from "@zmkfirmware/zmk-studio-ts-client/transport/index";
import { connect as gatt_connect } from "./ryong/runtime/gattConnect";
import { connect as hid_connect, webHid } from "./ryong/runtime/hidConnect";
import { connect as serial_connect } from "@zmkfirmware/zmk-studio-ts-client/transport/serial";
import {
  connect as tauri_ble_connect,
  list_devices as ble_list_devices,
} from "./tauri/ble";
import {
  connect as tauri_serial_connect,
  list_devices as serial_list_devices,
} from "./tauri/serial";
import Keyboard from "./keyboard/Keyboard";
import { UndoRedoContext, useUndoRedo } from "./undoRedo";
import { usePub, useSub } from "./usePubSub";
import { LockState } from "@zmkfirmware/zmk-studio-ts-client/core";
import { LockStateContext } from "./rpc/LockStateContext";
import { UnlockModal } from "./UnlockModal";
import { valueAfter } from "./misc/async";
import { AppFooter } from "./AppFooter";
import { AboutModal } from "./AboutModal";
import { Maintenance } from "./ryong/maintenance/Maintenance";
import { LicenseNoticeModal } from "./misc/LicenseNoticeModal";
import { Hub, HubTab, HUB_TABS, useResumeHub } from "./ryong/Hub";
import { KeysWatcher } from "./ryong/KeysWatcher";
import { AccountBadge } from "./ryong/SignIn";
import { UnlockHelp } from "./ryong/UnlockHelp";
import { ConnectLead, FirstRun } from "./ryong/FirstRun";
import { useLang } from "./ryong/i18n";
import { LangToggle } from "./ryong/LangToggle";
import { virtualConnect } from "./ryong/virtual/virtualKeyboard";
import { VirtualPanel, VirtualUnlockButton } from "./ryong/virtual/VirtualPanel";

declare global {
  interface Window {
    __TAURI_INTERNALS__?: object;
  }
}

// Development copy only: a simulated keyboard so every screen can be tried without hardware.
/* The virtual keyboard is for automated tests and the offline preview only: hidden on the site
 * unless the address has ?virtual (the tests open it that way). */
const VIRTUAL_ON = import.meta.env.VITE_RYONG_RUNTIME === "1" &&
  (import.meta.env.VITE_RYONG_PREVIEW_ONLY === "1" || new URLSearchParams(location.search).has("virtual"));
const VIRTUAL: TransportFactory[] = VIRTUAL_ON ? [{ label: t("Virtual keyboard", "가상 키보드"), connect: tagged("virtual", virtualConnect) }] : [];
const TRANSPORTS: TransportFactory[] = import.meta.env.VITE_RYONG_PREVIEW_ONLY === "1" ? VIRTUAL : [...VIRTUAL,
  navigator.serial && { label: "USB", connect: tagged("usb", serial_connect) },
  // Bluetooth: WebHID on desktop Chrome/Edge (reaches the keyboard while it stays connected to the
  // computer; Ryong firmware's Studio HID report). Elsewhere (Android Chrome, Bluefy on iPhone) Web
  // Bluetooth. Not in the desktop app, which has its own Bluetooth.
  ...(window.__TAURI_INTERNALS__
    ? []
    : webHid()
      ? [{ label: t("Bluetooth", "블루투스"), connect: tagged("bluetooth", hid_connect) }]
      : navigator.bluetooth
        ? [{ label: t("Bluetooth", "블루투스"), connect: tagged("bluetooth", gatt_connect) }]
        : []),
  ...(window.__TAURI_INTERNALS__
    ? [
        {
          label: "BLE",
          isWireless: true,
          pick_and_connect: {
            connect: tagged("bluetooth", tauri_ble_connect),
            list: ble_list_devices,
          },
        },
      ]
    : []),
  ...(window.__TAURI_INTERNALS__
    ? [
        {
          label: "USB",
          pick_and_connect: {
            connect: tagged("usb", tauri_serial_connect),
            list: serial_list_devices,
          },
        },
      ]
    : []),
].filter((t) => t !== undefined);

async function listen_for_notifications(
  notification_stream: ReadableStream<Notification>,
  signal: AbortSignal
): Promise<void> {
  let reader = notification_stream.getReader();
  const onAbort = () => {
    reader.cancel();
    reader.releaseLock();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  do {
    let pub = usePub();

    try {
      let { done, value } = await reader.read();
      if (done) {
        break;
      }

      if (!value) {
        continue;
      }

      console.log("Notification", value);
      pub("rpc_notification", value);

      const subsystem = Object.entries(value).find(
        ([_k, v]) => v !== undefined
      );
      if (!subsystem) {
        continue;
      }

      const [subId, subData] = subsystem;
      const event = Object.entries(subData).find(([_k, v]) => v !== undefined);

      if (!event) {
        continue;
      }

      const [eventName, eventData] = event;
      const topic = ["rpc_notification", subId, eventName].join(".");

      pub(topic, eventData);
    } catch (e) {
      signal.removeEventListener("abort", onAbort);
      reader.releaseLock();
      throw e;
    }
  } while (true);

  signal.removeEventListener("abort", onAbort);
  reader.releaseLock();
  notification_stream.cancel();
}

// The stock client pipes its request stream to the transport with our abort signal and leaves that
// pipe's promise unhandled (zmk-studio-ts-client index.js), so ending a connection on purpose surfaced
// as an uncaught error. Only the reasons this page itself aborts with are absorbed.
const OWN_ABORTS = new Set(["User disconnected", "No answer", "No response"]);
// A request left waiting when the page gave up on a silent keyboard ends as "No response" there too.
window.addEventListener("unhandledrejection", (e) => {
  const r = e.reason as { name?: string; message?: string } | string;
  if (typeof r === "string" ? OWN_ABORTS.has(r) : r?.name === "NoResponseError" || r?.message === "No response") e.preventDefault();
});

async function connect(
  transport: RpcTransport,
  setConn: Dispatch<ConnectionState>,
  setConnectedDeviceName: Dispatch<string | undefined>,
  signal: AbortSignal
) {
  let conn = await create_rpc_connection(transport, { signal });
  noteLink(conn, transport);

  connectPhase("asking");
  let details = await Promise.race([
    call_rpc(conn, { core: { getDeviceInfo: true } })
      .then((r) => r?.core?.getDeviceInfo)
      .catch((e) => {
        console.error("Failed first RPC call", e);
        return undefined;
      }),
    // a Bluetooth keyboard waking from sleep needs a moment, and on Windows over Bluetooth the first
    // answer was seen to take 2-5 s; the page shows the wait meanwhile (ConnectProgress)
    valueAfter(undefined, 15000),
  ]);

  if (!details) {
    // Release the device, or the next attempt would run beside a half-open connection.
    connectPhase("idle");
    transport.abortController.abort("No answer");
    window.alert(t("The keyboard didn't answer. Wake it with a key press and try again.", "키보드가 응답하지 않았어요. 키를 한 번 눌러 깨운 뒤 다시 연결해 주세요."));
    return;
  }

  // Every new connection starts locked, so the unlock keys (Esc + Backspace) are asked each time the
  // site connects. Over Bluetooth the keyboard can't tell that a browser closed: its link to the
  // computer stays up, and Studio would stay unlocked for whoever opens the site next.
  // Sent without waiting: the keyboard answers requests in order, so the lock state read next already
  // sees it. Firmware without the lock request answers "not found" and stays as it was.
  void call_rpc(conn, { core: { lock: true } }).catch(() => undefined);

  listen_for_notifications(conn.notification_readable, signal)
    .then(() => {
      setConnectedDeviceName(undefined);
      setConn({ conn: null });
    })
    .catch((_e) => {
      setConnectedDeviceName(undefined);
      setConn({ conn: null });
    });

  setConnectedDeviceName(details.name);
  setConn({ conn });
  connectPhase("idle");
}

function App() {
  const [conn, setConn] = useState<ConnectionState>({ conn: null });
  const [connectedDeviceName, setConnectedDeviceName] = useState<
    string | undefined
  >(undefined);
  const [doIt, undo, redo, canUndo, canRedo, reset] = useUndoRedo();
  const [showAbout, setShowAbout] = useState(false);
  const [showLicenseNotice, setShowLicenseNotice] = useState(false);
  const [showMaint, setShowMaint] = useState(false);
  const [connectionAbort, setConnectionAbort] = useState(new AbortController());
  const [hubTab, setHubTab] = useState<HubTab | null>(null);
  const [updating, setUpdating] = useState(false);
  const [runtimeSection, setRuntimeSection] = useState("keymap");
  const [runtimeOpen, setRuntimeOpen] = useState(
    import.meta.env.VITE_RYONG_RUNTIME === "1" && (new URLSearchParams(location.search).get("runtime") === "1" || import.meta.env.VITE_RYONG_PREVIEW_ONLY === "1")
  );
  useResumeHub(setHubTab);
  useLang(); // re-render everything in the chosen language
  /** the desktop-app downloads live in the Guide */
  const openApp = () => {
    setHubTab("guide");
    setTimeout(() => document.getElementById("ry-app")?.scrollIntoView({ block: "start" }), 60);
  };

  const [lockState, setLockState] = useState<LockState>(
    LockState.ZMK_STUDIO_CORE_LOCK_STATE_LOCKED
  );

  useSub("rpc_notification.core.lockStateChanged", (ls) => {
    setLockState(ls);
  });

  useEffect(() => {
    if (!conn.conn) {
      reset();
      setLockState(LockState.ZMK_STUDIO_CORE_LOCK_STATE_LOCKED);
      return;
    }

    async function updateLockState() {
      if (!conn.conn) {
        return;
      }

      let locked_resp = await call_rpc(conn.conn, {
        core: { getLockState: true },
      });

      setLockState(
        locked_resp.core?.getLockState ||
          LockState.ZMK_STUDIO_CORE_LOCK_STATE_LOCKED
      );
    }

    updateLockState().catch(() => {}); // the connection ended meanwhile
  }, [conn, setLockState]);


  const save = useCallback(() => {
    async function doSave() {
      if (!conn.conn) {
        return;
      }

      let resp = await call_rpc(conn.conn, { keymap: { saveChanges: true } });
      if (!resp.keymap?.saveChanges || resp.keymap?.saveChanges.err) {
        console.error("Failed to save changes", resp.keymap?.saveChanges);
      }
    }

    doSave();
  }, [conn]);

  const discard = useCallback(() => {
    async function doDiscard() {
      if (!conn.conn) {
        return;
      }

      let resp = await call_rpc(conn.conn, {
        keymap: { discardChanges: true },
      });
      if (!resp.keymap?.discardChanges) {
        console.error("Failed to discard changes", resp);
      }

      reset();
      setConn({ conn: conn.conn });
    }

    doDiscard();
  }, [conn]);

  const resetSettings = useCallback(() => {
    async function doReset() {
      if (!conn.conn) {
        return;
      }

      let resp = await call_rpc(conn.conn, {
        core: { resetSettings: true },
      });
      if (!resp.core?.resetSettings) {
        console.error("Failed to settings reset", resp);
      }

      reset();
      setConn({ conn: conn.conn });
    }

    doReset();
  }, [conn]);

  const disconnect = useCallback(() => {
    async function doDisconnect() {
      if (!conn.conn) {
        return;
      }

      // leave the keyboard locked behind us (see connect)
      await Promise.race([call_rpc(conn.conn, { core: { lock: true } }).catch(() => undefined), valueAfter(undefined, 1500)]);
      await closeConnection(conn.conn);
      connectionAbort.abort("User disconnected");
      setConnectionAbort(new AbortController());
    }

    doDisconnect();
  }, [conn]);

  const onConnect = useCallback(
    (t: RpcTransport) => {
      const ac = new AbortController();
      setConnectionAbort(ac);
      connect(t, setConn, setConnectedDeviceName, ac.signal);
    },
    [setConn, setConnectedDeviceName, setConnectedDeviceName]
  );

  return (
    <UpdateConnectionContext.Provider value={{setUpdating,adopt:(next,name,abort)=>{
      setConnectionAbort(abort);setConn({conn:next});setConnectedDeviceName(name);
      void listen_for_notifications(next.notification_readable,abort.signal).finally(()=>{
        setConnectedDeviceName(undefined);setConn({conn:null});
      }).catch(()=>{});
    }}}>
    <ConnectionContext.Provider value={conn}>
      <LockStateContext.Provider value={lockState}>
        <UndoRedoContext.Provider value={doIt}>
          <ConnectProgress />
          <UnlockModal extra={<>{VIRTUAL_ON && <VirtualUnlockButton />}<UnlockHelp deviceName={connectedDeviceName} onTab={setHubTab} onApp={openApp} /></>} />
          <ConnectModal
            open={!conn.conn && !runtimeOpen && !updating}
            transports={TRANSPORTS}
            onTransportCreated={onConnect}
            lead={<ConnectLead />}
            extra={<><FirstRun onTab={setHubTab} onApp={openApp} />
              {import.meta.env.VITE_RYONG_RUNTIME === "1" && <button className="ry-text" onClick={() => setRuntimeOpen(true)}>
                {t("Runtime development preview", "동적 설정 개발본 미리보기")}
              </button>}
            </>}
          />
          <Hub
            tab={hubTab}
            onTab={tab => { if (!updating) setHubTab(tab); }}
            onClose={() => { if (!updating) setHubTab(null); }}
            deviceName={connectedDeviceName}
            onRestored={() => {
              reset();
              setConn({ conn: conn.conn });
            }}
          />
          <RpcErrorToast />
          <KeysWatcher
            deviceName={connectedDeviceName}
            onRestored={() => {
              reset();
              setConn({ conn: conn.conn });
            }}
          />
          <AboutModal open={showAbout} onClose={() => setShowAbout(false)} />
          <Maintenance open={showMaint} onClose={() => setShowMaint(false)} />
          <LicenseNoticeModal
            open={showLicenseNotice}
            onClose={() => setShowLicenseNotice(false)}
          />
          <div className="ry-app bg-base-100 text-base-content h-full max-h-[100vh] w-full max-w-[100vw] inline-grid grid-cols-[auto] grid-rows-[auto_1fr_auto] overflow-hidden">
            <AppHeader
              connectedDeviceLabel={connectedDeviceName}
              editingKeymap={import.meta.env.VITE_RYONG_RUNTIME !== "1" || runtimeSection === "keymap"}
              canUndo={canUndo}
              canRedo={canRedo}
              onUndo={undo}
              onRedo={redo}
              onSave={save}
              onDiscard={discard}
              onDisconnect={disconnect}
              onResetSettings={resetSettings}
              extra={
                <nav className="ry-tabs" aria-label="keys.ryong.com">
                  {HUB_TABS.map((tb) => (
                    <button key={tb.id} className="ry-tab" aria-pressed={hubTab === tb.id} onClick={() => setHubTab(tb.id)}>
                      {tb.label()}
                    </button>
                  ))}
                  <LangToggle />
                  {/* development copy: no GitHub sign-in anywhere */}
                  {import.meta.env.VITE_RYONG_RUNTIME !== "1" && <AccountBadge onOpen={() => setHubTab("firmware")} />}
                </nav>
              }
            />
            {import.meta.env.VITE_RYONG_RUNTIME === "1" ? <RuntimePanel
              open={runtimeOpen || !!conn.conn} onClose={() => setRuntimeOpen(false)}
              deviceName={connectedDeviceName} keymap={<Keyboard />} onSectionChange={setRuntimeSection}
              onVirtual={VIRTUAL_ON ? () => { void virtualConnect().then(onConnect); } : undefined}
              onSaved={() => { reset(); setConn({ conn: conn.conn }); }} /> : <Keyboard />}
            <AppFooter
              onShowAbout={() => setShowAbout(true)}
              onShowLicenseNotice={() => setShowLicenseNotice(true)}
              onShowMaintenance={() => setShowMaint(true)}
            />
          </div>
        </UndoRedoContext.Provider>
      </LockStateContext.Provider>
    </ConnectionContext.Provider>
      {VIRTUAL_ON && <VirtualPanel onDisconnect={disconnect} />}
    </UpdateConnectionContext.Provider>
  );
}

export default App;
