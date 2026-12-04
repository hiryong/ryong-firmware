/**
 * Firmware update over the keyboard's own Studio connection (Bluetooth or USB): the site gets a
 * released .uf2 from /api/firmware/image, unpacks it to the application image and sends it to the
 * keyboard's ryong__self_update subsystem, which stages it, checks it (SHA-256, vector table, model
 * tag) and copies it over itself (modules/ryong-update/src/self_update.c).
 * Nothing changes on the keyboard until the final Finish; a failed transfer leaves it as it was.
 */
import type { RpcConnection } from "@zmkfirmware/zmk-studio-ts-client/index";
import { callRuntimePayload, discoverRuntime } from "./customRpc";
import * as S from "./proto/self_update";
import { t } from "../i18n";
import { linkOf } from "./linkKind";

export const SELF_UPDATE_SUBSYSTEM = "ryong__self_update";
/** UF2 family ID of the nRF52840 (Adafruit bootloader) */
const NRF52840_FAMILY = 0xada52840;

export type Image = { start: number; data: Uint8Array };

/** The application image a .uf2 carries: its blocks, contiguous from the first address. */
export function uf2ToImage(uf2: Uint8Array): Image {
  if (!uf2.length || uf2.length % 512) throw Error(t("This is not a UF2 firmware file.", "UF2 펌웨어 파일이 아니에요."));
  const v = new DataView(uf2.buffer, uf2.byteOffset, uf2.byteLength);
  const parts: { addr: number; bytes: Uint8Array }[] = [];
  let total = -1;
  for (let at = 0; at < uf2.length; at += 512) {
    if (v.getUint32(at, true) !== 0x0a324655 || v.getUint32(at + 4, true) !== 0x9e5d5157 || v.getUint32(at + 508, true) !== 0x0ab16f30)
      throw Error(t("The UF2 file is damaged.", "UF2 파일이 손상됐어요."));
    const flags = v.getUint32(at + 8, true), addr = v.getUint32(at + 12, true), size = v.getUint32(at + 16, true);
    const block = v.getUint32(at + 20, true), count = v.getUint32(at + 24, true);
    if (flags & 0x1) continue; // "not main flash"
    if ((flags & 0x2000) && v.getUint32(at + 28, true) !== NRF52840_FAMILY) throw Error(t("This firmware is not for an nRF52840 keyboard.", "nRF52840 키보드용 펌웨어가 아니에요."));
    if (size === 0 || size > 476 || block >= count || (total >= 0 && count !== total)) throw Error(t("The UF2 file is damaged.", "UF2 파일이 손상됐어요."));
    total = count;
    parts.push({ addr, bytes: uf2.subarray(at + 32, at + 32 + size) });
  }
  if (!parts.length || parts.length !== total) throw Error(t("The UF2 file is incomplete.", "UF2 파일이 덜 받아졌어요."));
  parts.sort((a, b) => a.addr - b.addr);
  const start = parts[0].addr, end = parts[parts.length - 1].addr + parts[parts.length - 1].bytes.length;
  if (end - start > 1024 * 1024) throw Error(t("The firmware is too large.", "펌웨어가 너무 커요."));
  const data = new Uint8Array(end - start).fill(0xff);
  let expect = start;
  for (const p of parts) {
    if (p.addr !== expect) throw Error(t("The firmware has gaps; it can't be sent this way.", "펌웨어 중간이 비어 있어 이 방식으로 보낼 수 없어요."));
    data.set(p.bytes, p.addr - start);
    expect = p.addr + p.bytes.length;
  }
  return { start, data };
}

export type SelfUpdateInfo = { model: string; buildId: string; maxSize: number; chunk: number };
export type Progress = (sent: number, total: number) => void;

function errnoText(e: number) {
  return ({
    1: t("Unlock the keyboard first (Esc + Backspace).", "먼저 키보드 잠금을 푸세요(Esc + Backspace)."),
    18: t("This firmware is for another keyboard model.", "다른 키보드 모델용 펌웨어예요. 설치하지 않았어요."),
    27: t("The firmware is too large for this keyboard.", "이 키보드에 넣기엔 펌웨어가 너무 커요."),
    29: t("The keyboard lost its place in the transfer.", "전송 순서가 어긋났어요. 다시 시도하세요. 키보드는 그대로예요."),
    74: t("The firmware the keyboard received doesn't match (checksum). Nothing was installed.", "키보드가 받은 펌웨어가 원본과 달라요(검사값). 설치하지 않았어요."),
    8: t("This isn't a firmware the keyboard can start. Nothing was installed.", "키보드가 실행할 수 없는 펌웨어예요. 설치하지 않았어요."),
    5: t("The keyboard couldn't write to its storage.", "키보드 저장공간에 쓰지 못했어요. 키보드는 그대로예요."),
  } as Record<number, string>)[e] ?? t("The keyboard refused (error {e}).", "키보드가 거절했어요(오류 {e}). 키보드는 그대로예요.", { e });
}

export async function selfUpdater(conn: RpcConnection, io = { discover: discoverRuntime, payload: callRuntimePayload }) {
  const sub = (await io.discover(conn)).find((s) => s.identifier === SELF_UPDATE_SUBSYSTEM);
  if (!sub) return null;
  const call = async (req: S.Request, ms = 15000, max = 192) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const bytes = await Promise.race([io.payload(conn, sub.index, S.Request.encode(req).finish(), max),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error(t("The keyboard stopped answering. It keeps its current firmware.", "키보드가 응답을 멈췄어요. 지금 펌웨어는 그대로예요."))), ms); })]);
      return S.Response.decode(bytes);
    } finally { clearTimeout(timer); }
  };
  return {
    async info(): Promise<SelfUpdateInfo> {
      const r = await call(S.Request.fromPartial({ info: {} }));
      if (!r.ok) throw Error(errnoText(r.error));
      return { model: r.model, buildId: r.buildId, maxSize: r.maxSize, chunk: r.chunk };
    },
    /** Sends the image and, when it checks out, lets the keyboard install it and restart. */
    async install(image: Image, info: SelfUpdateInfo, progress: Progress) {
      const { data } = image;
      if (data.length > info.maxSize) throw Error(errnoText(27));
      const sha256 = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
      const begin = await call(S.Request.fromPartial({ begin: { size: data.length, sha256, model: info.model } }));
      if (!begin.ok) throw Error(errnoText(begin.error));
      // what the keyboard takes per write: 176 bytes (192-byte request payload, firmware before
      // 2026-12-04) or 496 (512-byte payload). Offset and framing stay under the payload limit.
      const chunk = Math.max(4, Math.min(info.chunk || 176, 496)) & ~3;
      const max = chunk > 176 ? 512 : 192;
      // writes in flight; the keyboard takes them in order. Over USB one at a time: a burst would
      // overflow its 256-byte receive buffer (seen 2026-12-04: "stopped answering" over USB).
      const WINDOW = linkOf(conn) === "bluetooth" ? 4 : 1;
      let next = 0, sent = 0;
      const inflight: Promise<S.Response>[] = [];
      progress(0, data.length);
      while (sent < data.length) {
        while (next < data.length && inflight.length < WINDOW) {
          const offset = next, piece = data.subarray(offset, Math.min(offset + chunk, data.length));
          inflight.push(call(S.Request.fromPartial({ write: { offset, data: piece } }), 15000, max));
          next += piece.length;
        }
        const r = await inflight.shift()!;
        if (!r.ok) { await Promise.allSettled(inflight); throw Error(errnoText(r.error)); }
        sent = r.nextOffset;
        progress(sent, data.length);
      }
      // checks the whole image (a second or two), then installs and restarts on its own
      const fin = await call(S.Request.fromPartial({ finish: { apply: true } }), 30000);
      if (!fin.ok) throw Error(errnoText(fin.error));
    },
  };
}
