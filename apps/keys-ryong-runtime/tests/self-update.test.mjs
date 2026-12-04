// Site side of the update over the keyboard's own connection (runtime/selfUpdate.ts), against a
// fake keyboard that follows modules/ryong-update/src/self_update.c: in-order writes, SHA-256 of the
// whole image, model check, nothing changed before finish.
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import vm from "node:vm";
import { createRequire } from "node:module";
import { createHash, webcrypto } from "node:crypto";

const js = buildSync({ stdin: { contents: 'export * from "./src/ryong/runtime/selfUpdate"; export * as S from "./src/ryong/runtime/proto/self_update";', resolveDir: process.cwd() }, bundle: true, platform: "node", format: "cjs", write: false }).outputFiles[0].text;
const module = { exports: {} };
vm.runInNewContext(js, { module, exports: module.exports, require: createRequire(import.meta.url), process, console, Uint8Array, DataView, Buffer, TextEncoder, TextDecoder, setTimeout, clearTimeout, crypto: webcrypto, localStorage: { getItem: () => null, setItem() {} } });
const { uf2ToImage, selfUpdater, S } = module.exports;

// a UF2 the way the release builds it: 256-byte blocks from 0x26000, family nRF52840
function uf2(data, start = 0x26000, family = 0xada52840) {
  const n = Math.ceil(data.length / 256), out = new Uint8Array(n * 512), v = new DataView(out.buffer);
  for (let i = 0; i < n; i++) {
    const at = i * 512, piece = data.subarray(i * 256, i * 256 + 256);
    v.setUint32(at, 0x0a324655, true); v.setUint32(at + 4, 0x9e5d5157, true); v.setUint32(at + 8, 0x2000, true);
    v.setUint32(at + 12, start + i * 256, true); v.setUint32(at + 16, piece.length, true);
    v.setUint32(at + 20, i, true); v.setUint32(at + 24, n, true); v.setUint32(at + 28, family, true);
    out.set(piece, at + 32); v.setUint32(at + 508, 0x0ab16f30, true);
  }
  return out;
}

const firmware = new Uint8Array(70001).map((_, i) => (i * 7 + 3) & 0xff);
const img = uf2ToImage(uf2(firmware));
assert.equal(img.start, 0x26000);
assert.deepEqual(img.data, firmware);
// blocks out of order still give the same image; a gap or another chip family is refused
const shuffled = uf2(firmware); const a = shuffled.slice(0, 512); shuffled.copyWithin(0, 512, 1024); shuffled.set(a, 512);
assert.deepEqual(uf2ToImage(shuffled).data, firmware);
const gap = uf2(firmware); new DataView(gap.buffer).setUint32(512 + 12, 0x26000 + 1024, true);
assert.throws(() => uf2ToImage(gap), /gaps/);
assert.throws(() => uf2ToImage(uf2(firmware, 0x26000, 0x12345678)), /nRF52840/);
assert.throws(() => uf2ToImage(uf2(firmware).subarray(0, 1024)), /incomplete/);
assert.throws(() => uf2ToImage(new Uint8Array(100)), /UF2/);

// fake keyboard
function keyboard({ model = "bt60", locked = false, dropAt = -1, chunk = 176 } = {}) {
  const limit = chunk > 176 ? 512 : 192;
  const k = { staged: null, applied: null, expect: null, writes: 0, maxPayload: 0, flash: null };
  const R = (p) => S.Response.encode(S.Response.fromPartial(p)).finish();
  k.io = {
    discover: async () => [{ index: 3, identifier: "ryong__ble_profiles" }, { index: 9, identifier: "ryong__self_update" }],
    payload: async (_c, index, bytes, max) => {
      assert.equal(index, 9);
      k.open = (k.open ?? 0) + 1; k.maxOpen = Math.max(k.maxOpen ?? 0, k.open);
      await new Promise((r) => setTimeout(r, 0));
      try { return await answer(bytes, max); } finally { k.open--; }
    },
  };
  const answer = async (bytes, max) => {
    {
      assert.ok(bytes.length <= max && max <= limit, "request fits the keyboard's buffer");
      k.maxPayload = Math.max(k.maxPayload, bytes.length);
      const q = S.Request.decode(bytes);
      if (locked) return R({ ok: false, error: 1 });
      if (q.info) return R({ ok: true, model, buildId: "aaaaaaa", maxSize: 0x63000, chunk });
      if (q.begin) {
        if (q.begin.model !== model) return R({ ok: false, error: 18 });
        k.expect = { size: q.begin.size, sha: Buffer.from(q.begin.sha256).toString("hex") }; k.staged = new Uint8Array(q.begin.size); k.next = 0;
        return R({ ok: true, nextOffset: 0 });
      }
      if (q.write) {
        k.writes++;
        if (k.writes === dropAt) throw Error("link lost");
        if (q.write.offset !== k.next) return R({ ok: false, error: 29, nextOffset: k.next });
        if (q.write.data.length > chunk) return R({ ok: false, error: 22, nextOffset: k.next });
        k.staged.set(q.write.data, q.write.offset); k.next += q.write.data.length;
        return R({ ok: true, nextOffset: k.next });
      }
      if (q.finish) {
        if (k.next !== k.expect.size) return R({ ok: false, error: 29 });
        if (createHash("sha256").update(k.staged).digest("hex") !== k.expect.sha) return R({ ok: false, error: 74 });
        if (q.finish.apply) k.applied = k.staged;
        return R({ ok: true });
      }
      return R({ ok: false, error: 22 });
    }
  };
  return k;
}

assert.equal(await selfUpdater({}, { ...keyboard().io, discover: async () => [] }), null, "old firmware: no update subsystem, nothing offered");

const k = keyboard();
const up = await selfUpdater({}, k.io);
const info = await up.info();
assert.deepEqual({ ...info }, { model: "bt60", buildId: "aaaaaaa", maxSize: 0x63000, chunk: 176 });
const seen = [];
await up.install(img, info, (s, t) => seen.push([s, t]));
assert.deepEqual(k.applied, firmware, "the keyboard got exactly the image, and installed it");
assert.equal(seen.at(-1)[0], firmware.length);
assert.equal(k.maxOpen, 1, "not known to be Bluetooth (USB): one write at a time, so the keyboard's 256-byte receive buffer never overflows");
assert.ok(k.maxPayload > 160 && k.maxPayload <= 192, `write requests stay within the keyboard's 192-byte payload (${k.maxPayload} bytes)`);

// firmware since 2026-12-04 takes 496-byte writes (512-byte request payload): a third of the requests
const big = keyboard({ chunk: 496 });
const upBig = await selfUpdater({}, big.io);
await upBig.install(img, await upBig.info(), () => {});
assert.deepEqual(big.applied, firmware);
assert.ok(big.maxPayload > 496 && big.maxPayload <= 512, `writes use the larger payload (${big.maxPayload} bytes)`);
assert.ok(big.writes * 2.5 < k.writes, `far fewer writes (${big.writes} vs ${k.writes})`);

const other = keyboard({ model: "geist" });
const upOther = await selfUpdater({}, other.io);
await assert.rejects(upOther.install(img, { ...info, model: "bt60" }, () => {}), /another keyboard model/);
assert.equal(other.applied, null);

const locked = keyboard({ locked: true });
await assert.rejects((await selfUpdater({}, locked.io)).info(), /Unlock/);

const dropped = keyboard({ dropAt: 50 });
await assert.rejects((await selfUpdater({}, dropped.io)).install(img, info, () => {}), /link lost/);
assert.equal(dropped.applied, null, "a transfer cut in the middle leaves the keyboard as it was");

await assert.rejects(up.install({ start: 0x26000, data: new Uint8Array(0x63001) }, info, () => {}), /too large/);

console.log("PASS: UF2 unpacking (order, gaps, family, incomplete), install over the keyboard's subsystem (in order, ≤192-byte requests, SHA-256), wrong model / locked / cut transfer change nothing, old firmware gets no offer");
