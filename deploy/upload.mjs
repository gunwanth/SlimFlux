import {
  appendUpload,
  DEFAULT_MAX_BYTES,
  uploadStatus,
} from "@slimflux/video-server";

const chunkBytes = 4 * 1024 ** 2;

function invalidUpload(message, code = "UPLOAD_INVALID") {
  return Object.assign(Error(message), { code, retryable: false });
}

/** Call after authorizing the asset UUID and creating the private worker input directory. */
export async function receiveAndQueue({
  root,
  assetId,
  body,
  totalBytes: total,
  offset = 0,
  enqueue,
  onUploadProgress,
  expectedSha512,
  limits,
  diskHeadroom,
  signal,
}) {
  if (
    !Number.isSafeInteger(total) ||
    total <= 0 ||
    total > (limits?.maxBytes ?? DEFAULT_MAX_BYTES)
  )
    throw invalidUpload("Invalid total upload length", "UPLOAD_LIMIT_EXCEEDED");
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= total)
    throw invalidUpload("Invalid upload offset");

  const buffer = new Uint8Array(Math.min(chunkBytes, total - offset));
  let received = offset;
  let used = 0;
  async function flush() {
    const part = await appendUpload({
      root,
      assetId,
      offset,
      total,
      chunk: buffer.subarray(0, used),
      expectedSha512,
      limits,
      diskHeadroom,
      signal,
    });
    offset = part.offset;
    used = 0;
    onUploadProgress?.({ receivedBytes: offset, totalBytes: total });
  }
  signal?.throwIfAborted();
  for await (const chunk of body) {
    signal?.throwIfAborted();
    if (!(chunk instanceof Uint8Array))
      throw invalidUpload("Expected binary video data");
    received += chunk.byteLength;
    if (received > total)
      throw invalidUpload(
        "Upload exceeds declared length",
        "UPLOAD_LIMIT_EXCEEDED",
      );
    for (let start = 0; start < chunk.length;) {
      const size = Math.min(buffer.length - used, chunk.length - start);
      buffer.set(chunk.subarray(start, start + size), used);
      used += size;
      start += size;
      // Keep the final chunk unpublished until EOF confirms the exact length.
      if (used === buffer.length && offset + used < total) await flush();
    }
  }
  if (received !== total) throw invalidUpload("Incomplete upload");
  await flush();
  // Keep the completed source if Redis fails or the acknowledgement is lost.
  await enqueue(assetId);
  return { assetId, receivedBytes: total };
}

/** Retry an ambiguous or failed enqueue after checking ownership. */
export async function enqueueReceivedUpload({ root, assetId, enqueue }) {
  const receipt = await uploadStatus(root, assetId);
  if (!receipt?.complete)
    throw invalidUpload("Source upload is incomplete", "UPLOAD_INCOMPLETE");
  await enqueue(assetId);
  return { assetId, receivedBytes: receipt.total };
}
