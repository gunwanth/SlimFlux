import { randomUUID, randomBytes } from "node:crypto";
import {
  mkdtemp,
  stat,
  mkdir,
  readFile,
  writeFile,
  readdir,
  rm,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { encrypt } from "../hls/encryption.js";
import { variantRates } from "../hls/rates.js";
import { contentType } from "../storage/local.js";
import { ladder } from "../media/ladder.js";
import { renditionArgs } from "../media/arguments.js";
import type { MediaMetadata } from "../media/metadata.js";
import type { Job } from "./job.js";
import { runPool } from "./pool.js";
export interface ProcessResult {
  assetId: string;
  compression: {
    crf: number | null;
    inputBytes: number;
    outputBytes: number;
    objects: number;
    savedPercent: number;
  };
  manifest: string;
  keyId: string | undefined;
  meta: MediaMetadata;
  levels: ReturnType<typeof ladder>;
}
export async function publish(
  o: Job,
  asset: string,
  crf: number,
  meta: MediaMetadata,
  encode: (args: string[], dir: string) => Promise<void>,
): Promise<ProcessResult> {
  const levels = ladder(meta.width, meta.height);
  o.onPlan?.(levels.length);
  const keyId = randomUUID(),
    key = randomBytes(16),
    uri = o.encryption?.uri(asset, keyId);
  if (o.encryption && (!uri || /["\r\n]/.test(uri)))
    throw Error("Invalid key URI");
  const temp = await mkdtemp(join(o.stagingRoot ?? tmpdir(), "slimflux-"));
  let tx: Awaited<ReturnType<NonNullable<Job["storage"]["begin"]>>> | undefined;
  let outputBytes = 0,
    objects = 0;
  const put = async (name: string) => {
    const { size } = await stat(join(temp, name));
    o.signal?.throwIfAborted();
    await (tx?.store ?? o.storage).put(
      asset + "/" + name,
      join(temp, name),
      contentType(name),
      o.signal,
    );
    outputBytes += size;
    objects++;
  };
  try {
    tx = await o.storage.begin?.(asset);
    const batch = o.batchSize ?? 1;
    let master = "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n";
    for (let i = 0; i < levels.length; i += batch) {
      const group = levels.slice(i, i + batch);
      for (const l of group) await mkdir(join(temp, String(l.height)));
      await encode(renditionArgs(o.input, meta, group, crf, o.encoder), temp);
      for (const level of group) {
        const { height: h, width: w } = level;
        const dir = join(temp, String(h));

        // FFmpeg can round a sub-half-second VOD to zero. Keep EXTINF exact.
        const path = join(dir, "index.m3u8"),
          raw = await readFile(path, "utf8"),
          list = raw.replace(
            /^#EXT-X-TARGETDURATION:0$/m,
            "#EXT-X-TARGETDURATION:1",
          );
        if (!list.includes("#EXT-X-ENDLIST") || !list.includes(".m4s"))
          throw Error("Incomplete HLS");
        if (uri) await writeFile(path, await encrypt(dir, list, key, uri));
        else if (list !== raw) await writeFile(path, list);
        const rates = await variantRates(dir, list);
        const files = (await readdir(dir)).filter((f) => f !== "index.m3u8");
        await runPool(files, o.uploadConcurrency ?? 1, (f) => put(h + "/" + f));
        await put(h + "/index.m3u8");
        await rm(dir, { recursive: true, force: true });
        master +=
          "#EXT-X-STREAM-INF:BANDWIDTH=" +
          rates.peak +
          ",AVERAGE-BANDWIDTH=" +
          rates.average +
          ",FRAME-RATE=30.000" +
          ",RESOLUTION=" +
          w +
          "x" +
          h +
          "\n" +
          h +
          "/index.m3u8\n";
      }
    }
    o.signal?.throwIfAborted();
    if (o.encryption) await o.encryption.save(asset, keyId, Buffer.from(key));
    await writeFile(join(temp, "master.m3u8"), master);
    await put("master.m3u8");
    await tx?.commit();
    return {
      assetId: asset,
      compression: {
        crf: o.encoder === "h264_qsv" ? null : crf,
        inputBytes: meta.sizeBytes,
        outputBytes,
        objects,
        savedPercent: 100 * (1 - outputBytes / meta.sizeBytes),
      },
      manifest: asset + "/master.m3u8",
      keyId: uri ? keyId : undefined,
      meta,
      levels,
    };
  } finally {
    key.fill(0);
    await Promise.all([
      tx?.cleanup(),
      rm(temp, { recursive: true, force: true }),
    ]);
  }
}
