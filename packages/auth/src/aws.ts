import { createRequire } from "node:module";
import { isUuid } from "./core.js";
import type { OriginSigner, ViewerSigner } from "./index.js";
export interface S3ClientLike {
  send(command: any, options?: any): Promise<any>;
}
const fail = (code: string, message: string, cause?: unknown) =>
  Object.assign(Error(message, cause === undefined ? undefined : { cause }), {
    code,
    retryable: false,
  });
export function s3Origin(client: S3ClientLike, Bucket: string): OriginSigner {
  return {
    async sign(Key, expiresIn) {
      if (!Number.isSafeInteger(expiresIn) || expiresIn < 1 || expiresIn > 3600)
        throw fail("INVALID_SIGNING_CONFIG", "Invalid S3 lifetime");
      const [{ GetObjectCommand }, { getSignedUrl }] = await Promise.all([
        import("@aws-sdk/client-s3").catch((cause) => {
          throw fail(
            "PEER_DEPENDENCY_MISSING",
            "Missing @aws-sdk/client-s3",
            cause,
          );
        }),
        import("@aws-sdk/s3-request-presigner").catch((cause) => {
          throw fail(
            "PEER_DEPENDENCY_MISSING",
            "Missing @aws-sdk/s3-request-presigner",
            cause,
          );
        }),
      ]);
      return getSignedUrl(
        client as Parameters<typeof getSignedUrl>[0],
        new GetObjectCommand({ Bucket, Key }),
        {
          expiresIn,
        },
      ).catch((cause) => {
        throw fail("SIGNING_FAILED", "S3 signing failed", cause);
      });
    },
  };
}
export function cloudFront(
  origin: string,
  keyPairId: string,
  privateKey: string | (() => string),
): ViewerSigner {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin)
    throw fail(
      "INVALID_SIGNING_CONFIG",
      "Expected HTTPS origin without trailing slash",
    );
  // CloudFront signing is synchronous. S3-only callers never load this peer.
  let getSignedCookies: typeof import("@aws-sdk/cloudfront-signer").getSignedCookies;
  try {
    ({ getSignedCookies } = createRequire(__filename)(
      "@aws-sdk/cloudfront-signer",
    ));
  } catch (cause) {
    throw fail(
      "PEER_DEPENDENCY_MISSING",
      "Missing @aws-sdk/cloudfront-signer",
      cause,
    );
  }
  return {
    cookies(asset, expires) {
      if (!isUuid(asset) || !(expires.getTime() > Date.now()))
        throw fail("INVALID_SIGNING_CONFIG", "Invalid policy");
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
      let pem: string;
      try {
        pem = typeof privateKey === "function" ? privateKey() : privateKey;
      } catch (cause) {
        throw fail(
          "CREDENTIAL_PROVIDER_FAILED",
          "CloudFront credentials unavailable",
          cause,
        );
      }
      try {
        return Object.fromEntries(
          Object.entries(
            getSignedCookies({
              policy,
              keyPairId,
              privateKey: pem,
            }),
          ).map(([name, value]) => [name, String(value)]),
        );
      } catch (cause) {
        throw fail("SIGNING_FAILED", "CloudFront signing failed", cause);
      }
    },
  };
}
