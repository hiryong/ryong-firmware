/** Which link a connection runs over, for the few things that must behave differently.
 * USB (serial) delivers a burst at once, faster than the keyboard's 256-byte RPC receive buffer
 * is drained; Bluetooth paces itself. */
import type { RpcTransport } from "@zmkfirmware/zmk-studio-ts-client/transport/index";
import type { RpcConnection } from "@zmkfirmware/zmk-studio-ts-client/index";

export type LinkKind = "usb" | "bluetooth" | "virtual";
const transports = new WeakMap<RpcTransport, LinkKind>();
const conns = new WeakMap<RpcConnection, LinkKind>();

export function tagged<A extends unknown[]>(kind: LinkKind, connect: (...a: A) => Promise<RpcTransport>) {
  return async (...a: A) => { const tr = await connect(...a); transports.set(tr, kind); return tr; };
}
export function noteLink(conn: RpcConnection, transport: RpcTransport) {
  const k = transports.get(transport);
  if (k) conns.set(conn, k);
}
/** Unknown counts as USB: the careful choice. */
export const linkOf = (conn: RpcConnection): LinkKind => conns.get(conn) ?? "usb";
