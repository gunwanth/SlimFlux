import { GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getSignedCookies } from "@aws-sdk/cloudfront-signer";
import type { OriginSigner, ViewerSigner } from "./index.js";
import { isUuid } from "./index.js";
export function s3Origin(client: S3Client, Bucket: string): OriginSigner {
  return {
    sign: (Key, expiresIn) =>
      getSignedUrl(client, new GetObjectCommand({ Bucket, Key }), {
        expiresIn,
      }),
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
