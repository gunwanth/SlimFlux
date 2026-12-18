import { createCipheriv, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runPool } from "../pipeline/pool.js";
export interface Encryption {
  save(asset: string, keyId: string, key: Buffer): Promise<void>;
  uri(asset: string, keyId: string): string;
}
export async function encrypt(
  dir: string,
  playlist: string,
  key: Buffer,
  uri: string,
) {
  const lines = playlist.split("\n");
  const indices: number[] = [];
  for (let i = 0; i < lines.length; i++)
    if (lines[i].endsWith(".m4s")) indices.push(i);
  await runPool(indices, 4, async (i) => {
    const file = join(dir, lines[i]),
      iv = randomBytes(16);
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    await writeFile(
      file,
      Buffer.concat([cipher.update(await readFile(file)), cipher.final()]),
    );
    lines[i - 1] =
      '#EXT-X-KEY:METHOD=AES-128,URI="' +
      uri +
      '",IV=0x' +
      iv.toString("hex") +
      "\n" +
      lines[i - 1];
  });
  return lines.join("\n");
}
