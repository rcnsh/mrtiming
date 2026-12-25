/**
 * Read the files out of a zip, inflating with the platform's own
 * `DecompressionStream` (Node 22 and Workers both have it). Native inflate
 * takes about a third of the time of a JavaScript one on LTA's 24 MB feed,
 * and the reader is small because a GTFS zip needs no more: stored or
 * deflated entries, no zip64, no encryption.
 *
 * `want` picks entries by name, so one small file can be read without
 * inflating the rest.
 */
export async function unzip(zip: Uint8Array, want: (name: string) => boolean = () => true): Promise<Record<string, Uint8Array>> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // The end-of-central-directory record is the last thing in the file, after
  // at most a 64 KiB comment.
  let end = zip.length - 22;
  const stop = Math.max(0, end - 0xffff);
  while (end >= stop && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < stop) throw new Error("not a zip file");
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  if (count === 0xffff || at === 0xffffffff) throw new Error("zip64 files aren't supported");

  // Read the whole directory before inflating anything: a damaged entry
  // then fails here, with no inflate left running to fail unheard.
  const names = new TextDecoder();
  const entries: { name: string; packed: Uint8Array; size: number; crc: number; deflated: boolean }[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > zip.length || view.getUint32(at, true) !== 0x02014b50) throw new Error("zip file is damaged");
    const method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true);
    const packedSize = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const name = names.decode(zip.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    if (!want(name)) continue;
    if (packedSize === 0xffffffff || size === 0xffffffff || local === 0xffffffff) throw new Error("zip64 files aren't supported");
    if (method !== 0 && method !== 8) throw new Error(`zip compression method ${method} isn't supported (${name})`);
    // The local header repeats the name and has its own extra field; the
    // sizes there can be zero (written after the data), so take them from
    // the central directory.
    if (local + 30 > zip.length || view.getUint32(local, true) !== 0x04034b50) throw new Error("zip file is damaged");
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (start + packedSize > zip.length) throw new Error("zip file is damaged");
    entries.push({ name, packed: zip.subarray(start, start + packedSize), size, crc, deflated: method === 8 });
  }

  const files = await Promise.all(entries.map((e) => (e.deflated ? inflateRaw(e.name, e.packed) : e.packed)));
  // In directory order, so a name that appears twice resolves the same way every time: the later entry.
  const out: Record<string, Uint8Array> = {};
  entries.forEach(({ name, size, crc }, i) => {
    const bytes = files[i]!;
    if (bytes.length !== size) throw new Error(`zip file is damaged: ${name} is ${bytes.length} bytes, expected ${size}`);
    if (crc32(bytes) !== crc) throw new Error(`zip file is damaged: ${name} doesn't match its checksum`);
    out[name] = bytes;
  });
  return out;
}

async function inflateRaw(name: string, packed: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([packed as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  try {
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (cause) {
    // The platform's own error has an empty message.
    throw new Error(`zip file is damaged: can't inflate ${name}`, { cause });
  }
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});

/** Written out because node:zlib's needs Node 22.2, and a compatibility flag on Workers. */
function crc32(bytes: Uint8Array): number {
  let crc = -1;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return ~crc >>> 0;
}
