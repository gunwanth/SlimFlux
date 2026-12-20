import { Readable } from "node:stream";
import { open } from "node:fs/promises";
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
  let rootPath: Promise<string> | undefined;
  const resolveRoot = () =>
    (rootPath ??= realpath(output).catch((e) => {
      rootPath = undefined;
      throw e;
    }));
  async function locate(asset: string, path: string) {
    const root = await resolveRoot();
    const dir = join(root, asset);
    const file = await realpath(join(dir, path));
    const rel = relative(dir, file);
    if (isAbsolute(rel) || rel.startsWith("..") || rel !== path)
      throw Object.assign(Error("Invalid output path"), {
        code: "INVALID_OUTPUT_PATH",
        retryable: false,
      });
    return file;
  }
  const read = async (asset: string, path: string) =>
    readFile(await locate(asset, path));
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
    async readMedia(object, viewer, signal) {
      const name = object.slice(viewer.asset.length + 1);
      const type = name.endsWith(".m3u8")
        ? "application/vnd.apple.mpegurl"
        : name.endsWith(".m4s")
          ? "video/iso.segment"
          : "video/mp4";
      try {
        const file = await locate(
          viewer.asset,
          join(policy.layout === "direct" ? "" : "media", name),
        );
        const handle = await open(file, "r");
        return new Response(
          Readable.toWeb(
            handle.createReadStream({ signal }),
          ) as ReadableStream<Uint8Array>,
          {
            headers: { "Content-Type": type },
          },
        );
      } catch {
        return new Response(null, { status: 404 });
      }
    },
  });
}
