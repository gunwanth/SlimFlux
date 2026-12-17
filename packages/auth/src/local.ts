import { readFile, realpath } from "node:fs/promises";
import { join, relative, isAbsolute } from "node:path";
import { privatePlayback, type PlaybackPolicy } from "./edge.js";

// Trusted, worker-owned output tree. Do not serve the directory statically.
export function localPlayback(
  output: string,
  policy: Omit<PlaybackPolicy, "readKey" | "readMedia"> & {
    layout?: "worker" | "direct";
    readKey?: PlaybackPolicy["readKey"];
  },
) {
  async function read(asset: string, path: string) {
    const root = await realpath(output);
    const dir = join(root, asset);
    const file = await realpath(join(dir, path));
    const rel = relative(dir, file);
    if (isAbsolute(rel) || rel.startsWith("..") || rel !== path)
      throw Error("Invalid output path");
    return readFile(file);
  }
  return privatePlayback({
    ...policy,
    async readKey(asset, keyId, viewer) {
      if (policy.readKey) return policy.readKey(asset, keyId, viewer);
      if (policy.layout === "direct") return undefined;
      try {
        const result = JSON.parse(
          (await read(asset, "result.json")).toString(),
        );
        if (
          result.keyId !== keyId ||
          result.manifest !== asset + "/master.m3u8"
        )
          return;
        return await read(asset, keyId + ".key");
      } catch {
        return undefined;
      }
    },
    async readMedia(object, viewer) {
      const name = object.slice(viewer.asset.length + 1);
      const type = name.endsWith(".m3u8")
        ? "application/vnd.apple.mpegurl"
        : name.endsWith(".m4s")
          ? "video/iso.segment"
          : "video/mp4";
      try {
        const bytes = await read(
          viewer.asset,
          join(policy.layout === "direct" ? "" : "media", name),
        );
        return new Response(new Uint8Array(bytes), {
          headers: { "Content-Type": type },
        });
      } catch {
        return new Response(null, { status: 404 });
      }
    },
  });
}
