import type { S3Client } from "@aws-sdk/client-s3";
import { createRequire } from "node:module";
import type { OriginSigner, ViewerSigner } from "./index.js";
import { isUuid } from "./index.js";
export function s3Origin(client: S3Client, Bucket: string): OriginSigner {
  return {
    async sign(Key, expiresIn) {
      if (!Number.isSafeInteger(expiresIn) || expiresIn < 1 || expiresIn > 3600)
        throw Error("Invalid S3 lifetime");
      const [{ GetObjectCommand }, { getSignedUrl }] = await Promise.all([
        import("@aws-sdk/client-s3"),
        import("@aws-sdk/s3-request-presigner"),
      ]);
      return getSignedUrl(client, new GetObjectCommand({ Bucket, Key }), {
        expiresIn,
      });
    },
  };
}
export function cloudFront(
  origin: string,
  keyPairId: string,
  privateKey: string,
): ViewerSigner {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin)
    throw Error("Expected HTTPS origin without trailing slash");
  // CloudFront signing is synchronous. S3-only callers never load this peer.
  const { getSignedCookies }: typeof import("@aws-sdk/cloudfront-signer") =
    createRequire(__filename)("@aws-sdk/cloudfront-signer");
  return {
    cookies(asset, expires) {
      if (!isUuid(asset) || !(expires.getTime() > Date.now()))
        throw Error("Invalid policy");
      const policy = JSON.stringify({
        Statement: [
          {
            Resource: origin + "/" + asset + "/*",
            Condition: {
              DateLessThan: {
                "AWS:EpochTime": Math.floor(expires.getTime() / 1000),
              },
            },
          },
        ],
      });
      return Object.fromEntries(
        Object.entries(getSignedCookies({ policy, keyPairId, privateKey })).map(
          ([name, value]) => [name, String(value)],
        ),
      );
    },
  };
}
