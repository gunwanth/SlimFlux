// Read-only check against a dedicated test asset. No URLs or provider errors in logs.
import { azureOrigin } from "@slimflux/video-auth/azure";
import { s3Origin } from "@slimflux/video-auth/aws";
import { isUuid } from "@slimflux/video-auth";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdir, writeFile } from "node:fs/promises";

const provider = process.argv[2];
const {
  SLIMFLUX_EVAL_ACCOUNT: account,
  SLIMFLUX_EVAL_BUCKET: bucket,
  SLIMFLUX_EVAL_ASSET: asset,
} = process.env;
if (
  !["azure", "s3", "r2"].includes(provider) ||
  !isUuid(asset) ||
  !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket ?? "")
)
  throw Error("Configure an isolated bucket and asset UUID. See docs/EVALS.md");
const result = { provider, checks: [] };
async function verify(url, authorized) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15000),
    redirect: "error",
    cache: "no-store",
  });
  await response.body?.cancel();
  result.checks.push({ authorized, status: response.status });
  if (
    authorized
      ? response.status !== 200
      : ![401, 403, 404].includes(response.status)
  )
    throw Error("Unexpected origin response");
}
try {
  let signer;
  if (provider === "azure") {
    if (!/^[a-z0-9]{3,24}$/.test(account ?? "")) throw Error();
    const { BlobServiceClient } = await import("@azure/storage-blob");
    const { DefaultAzureCredential } = await import("@azure/identity");
    signer = azureOrigin(
      new BlobServiceClient(
        "https://" + account + ".blob.core.windows.net",
        new DefaultAzureCredential(),
      ),
      bucket,
    );
  } else {
    const { S3Client } = await import("@aws-sdk/client-s3");
    if (provider === "r2" && !/^[a-f0-9]{32}$/.test(account ?? ""))
      throw Error();
    signer = s3Origin(
      new S3Client(
        provider === "r2"
          ? {
              endpoint: "https://" + account + ".r2.cloudflarestorage.com",
              region: "auto",
            }
          : {},
      ),
      bucket,
    );
  }
  const key = asset + "/master.m3u8";
  const signed = new URL(await signer.sign(key, 30));
  if (signed.protocol !== "https:") throw Error();
  const bare = new URL(signed);
  bare.search = "";
  await verify(bare, false);
  await verify(signed, true);
  await verify(bare, false);
  await sleep(33000);
  await verify(signed, false);
  result.passed = true;
} catch {
  result.passed = false;
  process.exitCode = 1;
} finally {
  await mkdir("results", { recursive: true });
  await writeFile(
    "results/live-" + provider + ".json",
    JSON.stringify(result, null, 2),
  );
  console.log(result);
}
