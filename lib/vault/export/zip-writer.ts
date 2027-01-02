/**
 * A zip writer for the vault export (docs/vault-item-format.md, section 10).
 * Stored entries only: no compression, UTF-8 names (bit 11), no folder
 * entries, no wrapper folder, one constant timestamp so the same input gives
 * the same bytes. Classic zip only: at most 65,534 entries and 4 GiB of
 * content; more is refused (zip64 would be a format change). Pure bytes:
 * no DOM, no storage, no network.
 */

const UTF8_FLAG = 0x0800;
const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const VERSION = 20;
/** The central record's "version made by": host Unix (3), so readers take the UTF-8 flag seriously. MS-DOS (0) makes macOS's unzip read the names in an old DOS set and drop the Vietnamese ones. */
const MADE_BY = (3 << 8) | VERSION;
/** rw-r--r-- in the high 16 bits of the external attributes, so a Unix reader creates the file with rights. */
const EXTERNAL_ATTRS = (0o100644 << 16) >>> 0;
/** 1980-01-01 00:00, the zip epoch: the export's timestamp is not a fact about a note. */
const DOS_TIME = 0;
const DOS_DATE = 0x0021;
const MAX_ENTRIES = 65_534;
/** Every 32-bit field of the archive stays under this. */
const MAX_OFFSET = 0xfffffff0;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Of(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export type ZipWriterStop = "too-many-entries" | "too-large" | "empty-name";

export class ZipWriterError extends Error {
  code: ZipWriterStop;
  constructor(code: ZipWriterStop) {
    super(`zip writer: ${code}`);
    this.code = code;
  }
}

export class ZipWriter {
  private readonly parts: Uint8Array[] = [];
  private readonly central: Uint8Array[] = [];
  private offset = 0;
  private count = 0;

  add(name: string, data: Uint8Array): void {
    if (this.count >= MAX_ENTRIES) throw new ZipWriterError("too-many-entries");
    const nameBytes = new TextEncoder().encode(name);
    if (nameBytes.length === 0) throw new ZipWriterError("empty-name");
    const crc = crc32Of(data);
    const total = 30 + nameBytes.length + data.byteLength;
    if (this.offset + total > MAX_OFFSET) throw new ZipWriterError("too-large");
    const local = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(local.buffer);
    view.setUint32(0, LOCAL_SIG, true);
    view.setUint16(4, VERSION, true);
    view.setUint16(6, UTF8_FLAG, true);
    view.setUint16(8, 0, true); // method: stored
    view.setUint16(10, DOS_TIME, true);
    view.setUint16(12, DOS_DATE, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, data.byteLength, true);
    view.setUint32(22, data.byteLength, true);
    view.setUint16(26, nameBytes.length, true);
    view.setUint16(28, 0, true); // extra length
    local.set(nameBytes, 30);
    const record = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(record.buffer);
    centralView.setUint32(0, CENTRAL_SIG, true);
    centralView.setUint16(4, MADE_BY, true);
    centralView.setUint16(6, VERSION, true);
    centralView.setUint16(8, UTF8_FLAG, true);
    centralView.setUint16(10, 0, true); // method: stored
    centralView.setUint16(12, DOS_TIME, true);
    centralView.setUint16(14, DOS_DATE, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, data.byteLength, true);
    centralView.setUint32(24, data.byteLength, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint16(30, 0, true); // extra length
    centralView.setUint16(32, 0, true); // comment length
    centralView.setUint16(34, 0, true); // disk start
    centralView.setUint16(36, 0, true); // internal attrs
    centralView.setUint32(38, EXTERNAL_ATTRS, true); // external attrs: rw-r--r--
    centralView.setUint32(42, this.offset, true);
    record.set(nameBytes, 46);
    this.parts.push(local, data);
    this.central.push(record);
    this.offset += total;
    this.count += 1;
  }

  /** The zip: the entry chunks in order, then the central directory and the end record. */
  finish(): Uint8Array[] {
    const centralSize = this.central.reduce((sum, record) => sum + record.byteLength, 0);
    if (this.offset + centralSize + 22 > 0xffffffff) throw new ZipWriterError("too-large");
    const end = new Uint8Array(22);
    const view = new DataView(end.buffer);
    view.setUint32(0, EOCD_SIG, true);
    view.setUint16(8, this.count, true);
    view.setUint16(10, this.count, true);
    view.setUint32(12, centralSize, true);
    view.setUint32(16, this.offset, true);
    return [...this.parts, ...this.central, end];
  }
}
