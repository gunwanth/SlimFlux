import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFile, writeFile, stat, link, rm } from "node:fs/promises";
import { join } from "node:path";

export async function backupKey(path, master, asset, keyId, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", master, iv);
  cipher.setAAD(Buffer.from(asset + "/" + keyId));
  const encrypted = Buffer.concat([cipher.update(key), cipher.final()]);
  await writeFile(path, Buffer.concat([iv, encrypted, cipher.getAuthTag()]), {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
}
export async function committed(root, asset, master) {
  const dir = join(root, asset);
  let raw;
  try {
    raw = await readFile(join(dir, "result.json"), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return;
    throw e;
  }
  const result = JSON.parse(raw),
    id = result.keyId;
  if (
    !/^[a-f0-9-]{36}$/.test(id) ||
    result.manifest !== asset + "/master.m3u8" ||
    !(await stat(join(dir, "media", "master.m3u8"))).isFile()
  )
    throw Error("Incomplete publication");
  const file = join(dir, id + ".key");
  let current;
  try {
    current = await readFile(file);
  } catch (e) {
    if (e.code !== "ENOENT" || !master) throw e;
  }
  if (master) {
    const data = await readFile(file + ".sealed");
    if (data.length !== 44) throw Error("Invalid key backup");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      master,
      data.subarray(0, 12),
    );
    decipher.setAAD(Buffer.from(asset + "/" + id));
    decipher.setAuthTag(data.subarray(-16));
    const key = Buffer.concat([
      decipher.update(data.subarray(12, 28)),
      decipher.final(),
    ]);
    try {
      if (current && !key.equals(current)) throw Error("Key mismatch");
      if (!current) {
        const temp = file + "." + randomBytes(12).toString("hex");
        try {
          await writeFile(temp, key, { mode: 0o600, flag: "wx", flush: true });
          await link(temp, file).catch((e) => {
            if (e.code !== "EEXIST") throw e;
          });
          if (!key.equals(await readFile(file)))
            throw Error("Recovery conflict");
        } finally {
          await rm(temp, { force: true });
        }
      }
    } finally {
      key.fill(0);
    }
  } else if (current.length !== 16) throw Error("Invalid key");
  return result;
}
