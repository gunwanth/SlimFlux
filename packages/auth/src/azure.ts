import type { BlobServiceClient } from "@azure/storage-blob";
import type { OriginSigner } from "./index.js";
import { signedPlayback, type PlaybackPolicy } from "./edge.js";
export function azureOrigin(
  service: BlobServiceClient,
  containerName: string,
): OriginSigner {
  return {
    async sign(blobName, ttl) {
      if (!Number.isInteger(ttl) || ttl < 1 || ttl > 3600)
        throw Error("Invalid SAS lifetime");
      const {
        BlobSASPermissions,
        generateBlobSASQueryParameters,
        SASProtocol,
      } = await import("@azure/storage-blob");
      const startsOn = new Date(Date.now() - 300000),
        expiresOn = new Date(Date.now() + ttl * 1000);
      const key = await service.getUserDelegationKey(startsOn, expiresOn);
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
        service.accountName,
      );
      const blob = new URL(
        service.getContainerClient(containerName).getBlobClient(blobName).url,
      );
      if (
        blob.protocol !== "https:" ||
        blob.search ||
        blob.hash ||
        blob.username ||
        blob.password
      )
        throw Error("Use an HTTPS blob endpoint with identity credentials");
      blob.search = sas.toString();
      return blob.href;
    },
  };
}

// Keep the SAS on the server. Relative HLS references return through the same
// viewer policy for each playlist, initialization section and fragment.
export function azurePlayback(
  service: BlobServiceClient,
  container: string,
  policy: Omit<PlaybackPolicy, "readMedia">,
  transport: typeof fetch = fetch,
) {
  return signedPlayback(azureOrigin(service, container), policy, transport);
}
