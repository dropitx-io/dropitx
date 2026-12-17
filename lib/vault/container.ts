/**
 * Container size.
 * Spec: docs/vault-item-format.md section 3 — a container is
 * 16 + plain_len + 32 × count bytes, with count = plain_len / 1,048,576
 * rounded up, and plain_len is 4 + the byte length of the meta + the byte
 * length of the text. The API refuses a container over 10 MiB.
 */

const CONTAINER_OVERHEAD_BYTES = 16;
const CHUNK_TAG_BYTES = 32;
export const CHUNK_BYTES = 1048576;
export const MAX_CONTAINER_BYTES = 10 * CHUNK_BYTES;

export function chunkCount(plainLength: number): number {
  return Math.ceil(plainLength / CHUNK_BYTES);
}

/** The byte length of the DXE1 container that holds a plaintext of this length. */
export function containerBytes(plainLength: number): number {
  return CONTAINER_OVERHEAD_BYTES + plainLength + CHUNK_TAG_BYTES * chunkCount(plainLength);
}

/** plain_len: the 4 length bytes, the meta and the text together (section 3). */
export function plainBytes(metaLength: number, textLength: number): number {
  return 4 + metaLength + textLength;
}

/** Whether a text of this byte length, under this meta, fits in one 10 MiB container. */
export function textFitsContainer(metaLength: number, textLength: number): boolean {
  return containerBytes(plainBytes(metaLength, textLength)) <= MAX_CONTAINER_BYTES;
}
