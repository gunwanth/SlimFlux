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
import { admit } from "./admission.js";
import { runPool } from "./pool.js";
import { fail } from "./runtime.js";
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
  hardware: boolean,
  report: (
    stage: import("./job.js").Progress["stage"],
    percent: number,
  ) => void,
  encode: (
    args: string[],
    dir: string,
    tick: (fraction: number) => void,
  ) => Promise<void>,
): Promise<ProcessResult> {
  const levels = ladder(meta.width, meta.height);
  o.onPlan?.(levels.length);
  const keyId = randomUUID(),
    key = randomBytes(16),
    uri = o.encryption?.uri(asset, keyId);
  if (o.encryption && (!uri || /["\r\n]/.test(uri)))
    throw fail("INVALID_ENCRYPTION", "Invalid key URI");
  const temp = await mkdtemp(join(o.stagingRoot ?? tmpdir(), "slimflux-"));
  let tx: Awaited<ReturnType<NonNullable<Job["storage"]["begin"]>>> | undefined;
  let outputBytes = 0,
    objects = 0;
  let slot: ReturnType<typeof admit> | undefined;
  const timeout =
    o.storageTimeoutMs ?? (o.storage.parallelWrites ? 120000 : undefined);
  const parallel = o.uploadConcurrency ?? (o.storage.parallelWrites ? 3 : 1);
  const put = async (name: string, known?: number, parent = o.signal) => {
    const size = known ?? (await stat(join(temp, name))).size;
    parent?.throwIfAborted();
    const deadline = timeout ? AbortSignal.timeout(timeout) : undefined;
    const signal =
      deadline && parent
        ? AbortSignal.any([deadline, parent])
        : (deadline ?? parent);
    try {
      await (tx?.store ?? o.storage).put(
        asset + "/" + name,
        join(temp, name),
        contentType(name),
        signal,
      );
    } catch (cause) {
      parent?.throwIfAborted();
      if (deadline?.aborted)
        throw fail("STORAGE_TIMEOUT", "Storage write timed out", false, cause);
      throw Object.assign(Error("Storage write failed", { cause }), {
        code: "STORAGE_WRITE_FAILED",
        retryable: false,
      });
    }
    outputBytes += size;
    objects++;
  };
  try {
    slot = admit(o, meta, levels);
    tx = await o.storage.begin?.(asset);
    if (o.requireAtomic && !tx)
      throw fail("STORAGE_TRANSACTION_REQUIRED", "Missing storage transaction");
    let encoder = hardware ? "h264_qsv" : o.encoder;
    const { batch, budget } = slot;
    let master = "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n";
    for (let i = 0; i < levels.length;) {
      const group = levels.slice(i, i + batch);
      while (group.reduce((s, l) => s + l.width * l.height, 0) > budget)
        group.pop();
      const base = 1 + (96 * i) / levels.length;
      const span = (96 * group.length) / levels.length;
      const tick = (part: number) => report("encode", base + span * 0.8 * part);
      tick(0);
      async function transcode() {
        for (const l of group) await mkdir(join(temp, String(l.height)));
        await encode(
          renditionArgs(
            o.input,
            meta,
            group,
            crf,
            encoder,
            o.resources?.threads,
          ),
          temp,
          tick,
        );
      }
      try {
        await transcode();
      } catch (error) {
        o.signal?.throwIfAborted();
        if (!hardware || encoder !== "h264_qsv") throw error;
        encoder = "libx264";
        for (const l of group)
          await rm(join(temp, String(l.height)), {
            recursive: true,
            force: true,
          });
        await transcode();
      }
      tick(1);
      i += group.length;
      if (i === levels.length) {
        slot?.release();
        slot = undefined;
      }
      for (const [index, level] of group.entries()) {
        const progress = (part: number) =>
          report(
            "publish",
            base + span * (0.8 + (0.2 * (index + part)) / group.length),
          );
        progress(0.1);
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
          throw fail("INCOMPLETE_HLS", "Incomplete HLS");
        if (uri) await writeFile(path, await encrypt(dir, list, key, uri));
        else if (list !== raw) await writeFile(path, list);
        const rates = await variantRates(dir, list);
        const files = (await readdir(dir)).filter((f) => f !== "index.m3u8");
        let written = 0;
        const variant = new AbortController();
        const signal = o.signal
          ? AbortSignal.any([o.signal, variant.signal])
          : variant.signal;
        await runPool(files, parallel, async (f) => {
          try {
            await put(h + "/" + f, rates.bytes.get(f), signal);
          } catch (error) {
            variant.abort(error);
            throw error;
          }
          progress(0.1 + (0.9 * ++written) / (files.length + 1));
        });
        await put(h + "/index.m3u8");
        progress(1);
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
    report("publish", 98);
    if (o.encryption) await o.encryption.save(asset, keyId, Buffer.from(key));
    await writeFile(join(temp, "master.m3u8"), master);
    await put("master.m3u8");
    if (tx) o.signal?.throwIfAborted();
    try {
      report("publish", 99);
      await tx?.commit();
    } catch (cause) {
      throw Object.assign(Error("Storage commit failed", { cause }), {
        code: "STORAGE_COMMIT_FAILED",
        retryable: false,
      });
    }
    return {
      assetId: asset,
      compression: {
        crf: encoder === "h264_qsv" ? null : crf,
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
    slot?.release();
    key.fill(0);
    await Promise.all([
      tx?.cleanup(),
      rm(temp, { recursive: true, force: true }),
    ]);
  }
}
