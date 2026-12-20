import {
  mkdir,
  copyFile,
  constants,
  mkdtemp,
  rename,
  rm,
  lstat,
} from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fail } from "../pipeline/runtime.js";
import type { Storage } from "./types.js";
export function local(root: string): Storage {
  return {
    async begin(asset: string) {
      if (!/^[a-f0-9-]{36}$/.test(asset))
        throw fail("INVALID_ASSET", "Invalid asset");
      await mkdir(root, { recursive: true });
      const final = resolve(root, asset);
      if (
        await lstat(final).then(
          () => true,
          (e) => {
            if (e.code !== "ENOENT") throw e;
            return false;
          },
        )
      )
        throw fail("ASSET_ALREADY_EXISTS", "Asset already exists");
      const stage = await mkdtemp(resolve(root, ".upload-"));
      return {
        store: local(stage) as Storage,
        commit: () => rename(resolve(stage, asset), final),
        cleanup: () => rm(stage, { recursive: true, force: true }),
      };
    },
    async put(key: string, file: string, _: string, signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (!/^[\w-]+(?:\/[\w-]+)*\.[a-z0-9]+$/i.test(key))
        throw fail("INVALID_OBJECT_NAME", "Invalid object name");
      const path = resolve(root, key);
      await mkdir(dirname(path), { recursive: true });
      await copyFile(file, path, constants.COPYFILE_EXCL);
    },
  };
}
export function contentType(name: string) {
  return name.endsWith(".m3u8")
    ? "application/vnd.apple.mpegurl"
    : name.endsWith(".m4s")
      ? "video/iso.segment"
      : "video/mp4";
}
