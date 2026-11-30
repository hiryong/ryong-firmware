// Public firmware endpoints for the site's "pick a version and install" (no sign-in): the released
// firmware of each board, and the release's .uf2 itself. Only what the firmware-registry branch
// records is served, and an image only when its SHA-256 matches the record. The browser can't
// fetch GitHub release files itself (no CORS), so this passes them through.
import type { AdminEnv } from "../../_lib/auth";
import { ghJson, REGISTRY, repo, TARGETS } from "../../_lib/github";

type Entry = { run_id: number; tag: string; uf2_sha256: string; released_at: string; url: string; git_sha?: string };
type Channels = { [target: string]: { [channel: string]: Entry } };
const CHANNELS = ["stable", "beta"] as const;
const MAX_UF2 = 2 * 1024 * 1024;

const json = (body: unknown, status = 200, cache = "no-store") =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": cache } });

async function channels(env: AdminEnv): Promise<Channels> {
  const file = await ghJson<{ content?: string }>(env, `/repos/${repo(env)}/contents/channels.json?ref=${REGISTRY}`)
    .catch((e) => { if ((e as { status?: number }).status === 404) return {}; throw e; });
  if (!file.content) return {};
  const raw = JSON.parse(atob(file.content.replace(/\n/g, ""))) as Channels;
  const out: Channels = {};
  for (const target of TARGETS) for (const ch of CHANNELS) {
    const e = raw[target]?.[ch];
    if (e && Number.isInteger(e.run_id) && /^[0-9a-f]{64}$/.test(e.uf2_sha256) && e.tag === `fw-${target}-${ch}-r${e.run_id}`)
      (out[target] ??= {})[ch] = { run_id: e.run_id, tag: e.tag, uf2_sha256: e.uf2_sha256, released_at: e.released_at, url: e.url, git_sha: e.git_sha };
  }
  return out;
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

/** GET /api/firmware/channels */
export const listChannels = async ({ env }: { env: AdminEnv }) => json({ channels: await channels(env) }, 200, "max-age=30");

/** GET /api/firmware/image?target=bt60&channel=stable */
export const image = async ({ request, env }: { request: Request; env: AdminEnv }) => {
  const q = new URL(request.url).searchParams;
  const target = q.get("target") ?? "", channel = q.get("channel") ?? "";
  if (!(TARGETS as readonly string[]).includes(target) || !(CHANNELS as readonly string[]).includes(channel)) return json({ error: "Unknown board or channel." }, 400);
  const e = (await channels(env))[target]?.[channel];
  if (!e) return json({ error: "Nothing released on this channel yet." }, 404);
  const rel = await ghJson<{ assets: { name: string; browser_download_url: string; size: number }[] }>(env, `/repos/${repo(env)}/releases/tags/${encodeURIComponent(e.tag)}`);
  const asset = rel.assets.find((a) => a.name.startsWith(`${target}-r${e.run_id}-`) && a.name.endsWith(".uf2"));
  if (!asset || asset.size > MAX_UF2) return json({ error: "The release has no firmware file." }, 404);
  // public repository: the download URL needs no token (it redirects to GitHub's file storage)
  const r = await fetch(asset.browser_download_url, { headers: { "User-Agent": "ryong-keys" } });
  if (!r.ok) return json({ error: `GitHub ${r.status}` }, 502);
  const body = await r.arrayBuffer();
  if (body.byteLength > MAX_UF2) return json({ error: "The firmware file is too large." }, 502);
  if (hex(await crypto.subtle.digest("SHA-256", body)) !== e.uf2_sha256) return json({ error: "The firmware file does not match its release record." }, 502);
  return new Response(body, { headers: {
    "Content-Type": "application/octet-stream", "Cache-Control": "no-store",
    "X-Ryong-Tag": e.tag, "X-Ryong-Sha256": e.uf2_sha256, "X-Ryong-File": asset.name,
  } });
};
