import type { BlobServiceClient } from "@azure/storage-blob";
import type { OriginSigner } from "./index.js";
import { signedPlayback, type SignedPolicy } from "./edge.js";
export function azureOrigin(
  service: BlobServiceClient | (() => BlobServiceClient),
  containerName: string,
): OriginSigner {
  const client = (() => {
    try {
      return typeof service === "function" ? service() : service;
    } catch (cause) {
      throw Object.assign(Error("Azure credentials unavailable", { cause }), {
        code: "CREDENTIAL_PROVIDER_FAILED",
        retryable: false,
      });
    }
  })();
  type Key = Awaited<ReturnType<BlobServiceClient["getUserDelegationKey"]>>;
  let cached: Key | undefined, pending: Promise<Key> | undefined;
  async function delegation(start: Date, end: Date) {
    if (
      cached &&
      cached.signedExpiresOn.getTime() > end.getTime() + 30000 &&
      cached.signedStartsOn <= start
    )
      return cached;
    pending ??= client
      .getUserDelegationKey(start, new Date(Date.now() + 2 * 3600000))
      .then((key) => (cached = key))
      .finally(() => {
        pending = undefined;
      });
    return pending;
  }
  return {
    async sign(blobName, ttl) {
      if (!Number.isInteger(ttl) || ttl < 1 || ttl > 3600)
        throw Object.assign(Error("Invalid SAS lifetime"), {
          code: "INVALID_SIGNING_CONFIG",
          retryable: false,
        });
      const {
        BlobSASPermissions,
        generateBlobSASQueryParameters,
        SASProtocol,
      } = await import("@azure/storage-blob").catch((cause) => {
        throw Object.assign(Error("Missing @azure/storage-blob", { cause }), {
          code: "PEER_DEPENDENCY_MISSING",
          retryable: false,
        });
      });
      const startsOn = new Date(Date.now() - 300000),
        expiresOn = new Date(Date.now() + ttl * 1000);
      const key = await delegation(startsOn, expiresOn).catch((cause) => {
        throw Object.assign(Error("Delegation unavailable", { cause }), {
          code: "SIGNING_FAILED",
          retryable: false,
        });
      });
      const sas = generateBlobSASQueryParameters(
        {
          containerName,
          blobName,
          permissions: BlobSASPermissions.parse("r"),
          startsOn,
          expiresOn,
          protocol: SASProtocol.Https,
        },
        key,
        client.accountName,
      );
      const blob = new URL(
        client.getContainerClient(containerName).getBlobClient(blobName).url,
      );
      if (
        blob.protocol !== "https:" ||
        blob.search ||
        blob.hash ||
        blob.username ||
        blob.password
      )
        throw Object.assign(
          Error("Use an HTTPS blob endpoint with identity credentials"),
          { code: "INVALID_SIGNING_CONFIG", retryable: false },
        );
      blob.search = sas.toString();
      return blob.href;
    },
  };
}

// Keep the SAS on the server. Relative HLS references return through the same
// viewer policy for each playlist, initialization section and fragment.
export function azurePlayback(
  service: BlobServiceClient | (() => BlobServiceClient),
  container: string,
  policy: SignedPolicy,
  transport: typeof fetch = fetch,
) {
  return signedPlayback(azureOrigin(service, container), policy, transport);
}
