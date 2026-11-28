import { deflateRawSync } from 'node:zlib';

const table = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = table[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function zip(entries) {
  const local = [];
  const directory = [];
  const written = new Set();
  let offset = 0;
  if (entries.length > 65535) throw new Error('Too many archive entries.');
  for (const [filename, data] of entries) {
    if (filename.startsWith('/') || filename.includes('\\') ||
      filename.split('/').some(part => !part || part === '.' || part === '..') || written.has(filename)) {
      throw new Error('Invalid or duplicate archive entry.');
    }
    written.add(filename);
    const name = Buffer.from(filename);
    const bytes = Buffer.from(data);
    const compressed = deflateRawSync(bytes);
    const crc = crc32(bytes);
    if (name.length > 65535 || offset + compressed.length + 30 + name.length >= 0xffffffff) {
      throw new Error('Archive exceeds supported ZIP size.');
    }
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(33, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, compressed);

    const index = Buffer.alloc(46);
    index.writeUInt32LE(0x02014b50, 0);
    index.writeUInt16LE(20, 4);
    index.writeUInt16LE(20, 6);
    index.writeUInt16LE(0x800, 8);
    index.writeUInt16LE(8, 10);
    index.writeUInt16LE(33, 14);
    index.writeUInt32LE(crc, 16);
    index.writeUInt32LE(compressed.length, 20);
    index.writeUInt32LE(bytes.length, 24);
    index.writeUInt16LE(name.length, 28);
    index.writeUInt32LE(offset, 42);
    directory.push(index, name);
    offset += header.length + name.length + compressed.length;
  }
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50, 0);
  footer.writeUInt16LE(entries.length, 8);
  footer.writeUInt16LE(entries.length, 10);
  footer.writeUInt32LE(directory.reduce((sum, entry) => sum + entry.length, 0), 12);
  footer.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...directory, footer]);
}
