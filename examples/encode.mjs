// Run on a trusted Node host. Keep all credentials out of browser bundles.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

const usage = `Usage: node examples/encode.mjs [--] <video-file>
       node examples/encode.mjs --help | --version

Encode one file into encrypted HLS. The JSON result contains the provider,
asset ID, relative manifest, key ID and compression totals.

  SLIMFLUX_STORAGE     local (default), azure, s3 or r2
  SLIMFLUX_OUTPUT      Local media directory (default .vod/media)
  SLIMFLUX_KEYS        Private key directory (default .vod/keys)
  SLIMFLUX_ASSET_ID    Reserved asset UUID (generated if omitted)
  SLIMFLUX_MAX_BYTES   Source byte limit (default 107374182400)
  SLIMFLUX_CRF         H.264 quality setting, 18–32 (default 24)

See docs/INTEGRATION.md for provider credentials and playback configuration.`;
let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
} catch {
  console.error(usage);
  process.exit(2);
}
if (args.values.help) {
  console.log(usage);
} else if (args.values.version) {
  const manifest = new URL("../packages/server/package.json", import.meta.url);
  const { name, version } = JSON.parse(await readFile(manifest, "utf8"));
  console.log(name, version);
} else if (args.positionals.length !== 1 || !args.positionals[0]) {
  console.error(usage);
  process.exitCode = 2;
} else {
  await encode(args.positionals[0]);
}

async function encode(input) {
  const { DEFAULT_MAX_BYTES, local, processVideo } =
    await import("@slimflux/video-server");
  const env = process.env;
  const provider = env.SLIMFLUX_STORAGE ?? "local";
  const required = (name) => {
    if (!env[name]?.trim()) throw Error("Missing " + name);
    return env[name];
  };
  async function destination() {
    switch (provider) {
      case "local":
        return local(env.SLIMFLUX_OUTPUT ?? ".vod/media");
      case "azure": {
        const url = new URL(required("AZURE_CONTAINER_SAS_URL"));
        if (
          url.protocol !== "https:" ||
          !url.searchParams.has("sig") ||
          url.username ||
          url.password ||
          url.hash
        )
          throw Error("Invalid container SAS");
        const { ContainerClient } = await import("@azure/storage-blob");
        const { azure } = await import("@slimflux/video-server/azure");
        return azure(new ContainerClient(url.href));
      }
      case "s3": {
        const { S3Client } = await import("@aws-sdk/client-s3");
        const { s3 } = await import("@slimflux/video-server/s3");
        return s3(
          new S3Client({ region: required("AWS_REGION") }),
          required("SLIMFLUX_BUCKET"),
        );
      }
      case "r2": {
        const { r2 } = await import("@slimflux/video-server/s3");
        return r2(required("R2_ACCOUNT_ID"), required("SLIMFLUX_BUCKET"), {
          accessKeyId: required("R2_ACCESS_KEY_ID"),
          secretAccessKey: required("R2_SECRET_ACCESS_KEY"),
        });
      }
      default:
        throw Error("Expected local, azure, s3 or r2");
    }
  }
  try {
    const storage = await destination();
    const root = env.SLIMFLUX_KEYS ?? ".vod/keys";
    const result = await processVideo({
      input,
      storage,
      assetId: env.SLIMFLUX_ASSET_ID,
      limits: { maxBytes: Number(env.SLIMFLUX_MAX_BYTES ?? DEFAULT_MAX_BYTES) },
      crf: Number(env.SLIMFLUX_CRF ?? 24),
      encryption: {
        uri: (asset, key) => "/keys/" + asset + "/" + key,
        async save(asset, key, bytes) {
          const folder = join(root, asset);
          await mkdir(folder, { recursive: true, mode: 0o700 });
          await writeFile(join(folder, key + ".key"), bytes, {
            flag: "wx",
            mode: 0o600,
          });
        },
      },
    });
    const { assetId, manifest, keyId, compression } = result;
    console.log(
      JSON.stringify(
        { provider, assetId, manifest, keyId, compression },
        null,
        2,
      ),
    );
  } catch (error) {
    // Provider errors can include signed request URLs.
    const message = String(error?.message ?? "");
    console.error(
      /^(Missing [A-Z_]+|Expected an input file|Expected local, azure, s3 or r2|Expected asset UUID|Expected CRF 18–32|Invalid media limits|Input exceeds byte limit|Invalid container SAS)$/.test(
        message,
      )
        ? message
        : "Encoding or private upload failed. Check the source, storage permissions and free disk space.",
    );
    process.exitCode = 1;
  }
}
