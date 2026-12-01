export const maximumExportBytes = 64 * 1024 * 1024;
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++)
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function crc32(content: Buffer) {
  let value = 0xffffffff;
  for (const byte of content)
    value = crcTable[(value ^ byte) & 255]! ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

// Standard ZIP STORE entries: UTF-8 names, fixed DOS date, no ZIP64 or paths.
export function exportZip(files: { name: string; content: Buffer }[]) {
  if (
    files.length > 65535 ||
    new Set(files.map((file) => file.name)).size !== files.length
  )
    throw new Error('INVALID_EXPORT_ZIP');
  const local: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    if (!/^[a-z][a-z0-9-]*\.(json|jsonl|csv|md)$/.test(file.name))
      throw new Error('INVALID_EXPORT_ZIP_NAME');
    const name = Buffer.from(file.name, 'utf8');
    const crc = crc32(file.content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(0x21, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(file.content.length, 18);
    header.writeUInt32LE(file.content.length, 22);
    header.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(file.content.length, 20);
    central.writeUInt32LE(file.content.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    local.push(header, name, file.content);
    directory.push(central, name);
    offset += header.length + name.length + file.content.length;
    if (offset > maximumExportBytes) throw new Error('EXPORT_TOO_LARGE');
  }
  const size = directory.reduce((sum, buffer) => sum + buffer.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  if (offset + size + 22 > maximumExportBytes)
    throw new Error('EXPORT_TOO_LARGE');
  return Buffer.concat([...local, ...directory, end]);
}
