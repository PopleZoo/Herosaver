// Minimal ZIP writer (store method, no compression) - enough to bundle the
// OBJ, MTL and PNG textures into one download. PNGs are already compressed and
// the text files are small, so storing beats the complexity of deflate here.

const crcTable = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

const crc32 = bytes => {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

const u16 = n => [n & 0xff, (n >>> 8) & 0xff]
const u32 = n => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]

// files: [{ name, data: Uint8Array }] -> Uint8Array of the zip archive
export const createZip = files => {
  const chunks = []
  const central = []
  let offset = 0

  for (const { name, data } of files) {
    const nameBytes = new TextEncoder().encode(name)
    const crc = crc32(data)
    const header = [
      ...u32(0x04034b50), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
      ...u32(crc), ...u32(data.length), ...u32(data.length),
      ...u16(nameBytes.length), ...u16(0)
    ]
    chunks.push(Uint8Array.from(header), nameBytes, data)
    central.push({ nameBytes, crc, size: data.length, offset })
    offset += header.length + nameBytes.length + data.length
  }

  const centralStart = offset
  for (const { nameBytes, crc, size, offset: localOffset } of central) {
    const entry = [
      ...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
      ...u32(crc), ...u32(size), ...u32(size),
      ...u16(nameBytes.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0),
      ...u32(localOffset)
    ]
    chunks.push(Uint8Array.from(entry), nameBytes)
    offset += entry.length + nameBytes.length
  }

  chunks.push(Uint8Array.from([
    ...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(central.length), ...u16(central.length),
    ...u32(offset - centralStart), ...u32(centralStart), ...u16(0)
  ]))

  let total = 0
  for (const c of chunks) total += c.length
  const out = new Uint8Array(total)
  let o = 0
  for (const c of chunks) { out.set(c, o); o += c.length }
  return out
}
