import type { BlobServiceClient } from "@azure/storage-blob";
import type { OriginSigner } from "./index.js";
import { privatePlayback, type PlaybackPolicy } from "./edge.js";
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
  const origin = azureOrigin(service, container);
  return privatePlayback({
    ...policy,
    async readMedia(object, viewer) {
      const remaining = Math.floor((viewer.expiresAt - Date.now()) / 1000);
      if (remaining < 1) return new Response(null, { status: 403 });
      try {
        const url = await origin.sign(object, Math.min(60, remaining));
        if (Date.now() >= viewer.expiresAt)
          return new Response(null, { status: 403 });
        const response = await transport(url, {
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(30000),
        });
        if (response.status !== 200 || Date.now() >= viewer.expiresAt) {
          await response.body?.cancel();
          return new Response(null, {
            status:
              Date.now() >= viewer.expiresAt
                ? 403
                : response.status === 404
                  ? 404
                  : 502,
          });
        }
        const type = object.endsWith(".m3u8")
          ? "application/vnd.apple.mpegurl"
          : object.endsWith(".m4s")
            ? "video/iso.segment"
            : "video/mp4";
        return new Response(response.body, {
          headers: { "Content-Type": type },
        });
      } catch {
        return new Response(null, { status: 502 });
      }
    },
  });
}
