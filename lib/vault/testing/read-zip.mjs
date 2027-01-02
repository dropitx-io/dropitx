/**
 * An independent zip reader for the export tests (docs/vault-item-format.md
 * section 10): walks the central directory from the bytes and checks each
 * entry's data against Node's own zlib.crc32. Written against the zip spec,
 * not against the writer. Test-only.
 */
import { crc32 } from "node:zlib";

function entryData(bytes, view, offset) {
  if (view.getUint32(offset, true) !== 0x04034b50) throw new Error(`local header at ${offset}: bad signature`);
  const flags = view.getUint16(offset + 6, true);
  const method = view.getUint16(offset + 8, true);
  const crc = view.getUint32(offset + 14, true);
  const size = view.getUint32(offset + 22, true);
  const nameLen = view.getUint16(offset + 26, true);
  const extraLen = view.getUint16(offset + 28, true);
  const start = offset + 30 + nameLen + extraLen;
  const data = bytes.subarray(start, start + size);
  if (crc32(data) !== crc) throw new Error(`local header at ${offset}: the data does not match the crc`);
  return { flags, method, data };
}

/** The zip's directory: entry count, the raw end record, and one row per file. */
export function readZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  const lowest = Math.max(0, bytes.byteLength - 22 - 65535);
  for (let i = bytes.byteLength - 22; i >= lowest; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error("no end-of-central-directory record");
  const entries = view.getUint16(end + 10, true);
  const centralSize = view.getUint32(end + 12, true);
  const centralOffset = view.getUint32(end + 16, true);
  const list = [];
  let at = centralOffset;
  for (let n = 0; n < entries; n += 1) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error(`central record ${n}: bad signature`);
    const madeBy = view.getUint16(at + 4, true);
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true);
    const size = view.getUint32(at + 24, true);
    const nameLen = view.getUint16(at + 28, true);
    const extraLen = view.getUint16(at + 30, true);
    const commentLen = view.getUint16(at + 32, true);
    const externalAttrs = view.getUint32(at + 38, true);
    const offset = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLen));
    const local = entryData(bytes, view, offset);
    list.push({
      name,
      madeBy,
      flags,
      method,
      crc,
      size,
      externalAttrs,
      offset,
      data: local.data,
      localFlags: local.flags,
      localMethod: local.method,
    });
    at += 46 + nameLen + extraLen + commentLen;
  }
  if (at !== centralOffset + centralSize) throw new Error("the central directory does not end where the end record says");
  return { entries, list };
}
