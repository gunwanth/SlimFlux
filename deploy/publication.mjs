import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  readFile,
  writeFile,
  rm,
  readdir,
} from "node:fs/promises";
import { join } from "node:path";

// Private, persistent shared metadata volume. Each attempt has its own prefix.
const uuid =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function valid(value) {
  if (typeof value !== "string" || !uuid.test(value))
    throw Error("Invalid publication id");
  return value;
}
export function publications(root, storage, discard) {
  const active = (asset) => join(root, valid(asset) + ".active");
  const prefix = (id) => "versions/" + valid(id) + "/";
  async function current(asset) {
    try {
      return valid(await readFile(active(asset), "utf8"));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  async function cleanup(asset, id) {
    const pending = join(root, valid(asset) + "." + valid(id) + ".pending");
    if ((await current(asset)) !== id) await discard(prefix(id), asset, id);
    await rm(pending, { force: true });
  }
  return {
    storage: {
      async put() {
        throw Error("Publication transaction required");
      },
      async begin(asset) {
        await mkdir(root, { recursive: true, mode: 0o700 });
        if (await current(asset)) throw Error("Asset already published");
        const id = randomUUID(),
          pending = join(root, asset + "." + id + ".pending");
        await writeFile(pending, id, { flag: "wx", mode: 0o600, flush: true });
        return {
          store: {
            async put(key, ...args) {
              if (!key.startsWith(asset + "/") || key.includes(".."))
                throw Error("Unexpected object");
              await storage.put(prefix(id) + key, ...args);
            },
          },
          commit: () => link(pending, active(asset)),
          cleanup: () => cleanup(asset, id),
        };
      },
    },
    // Invoke only after the playback gateway validates the path and viewer.
    async resolve(object) {
      const asset = object.split("/")[0],
        id = await current(asset);
      if (!id || object.includes("..") || object.includes("\\"))
        throw Error("Unavailable object");
      return prefix(id) + object;
    },
    // Maintenance operation. All writers sharing the journal must be stopped.
    async recoverOffline() {
      for (const file of await readdir(root)) {
        const [asset, id, ext, ...extra] = file.split(".");
        if (ext === "pending" && !extra.length) await cleanup(asset, id);
      }
    },
  };
}
