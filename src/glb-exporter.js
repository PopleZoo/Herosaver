// Minimal GLB (binary glTF 2.0) writer for the triangle list produced by
// collectTriangles() in herosaver.js:
//
//   { vertices: [[x, y, z] x3], uvs?: [[u, v] x3], normal: [x, y, z] }
//
// glTF is used in addition to OBJ because it can carry PBR material maps
// (base color + metallic/roughness) that MTL has no way to express. Textures
// are embedded as PNG data URIs, so the exported .glb is a single file.
//
// Corners sharing position + UV are welded into indexed vertices; normals are
// smoothed across corners that share a position (so UV seams don't get a
// shading seam), keeping hard edges where the mesh actually splits.

const GLB_MAGIC = 0x46546c67 // 'glTF'
const JSON_CHUNK = 0x4e4f534a
const BIN_CHUNK = 0x004e4942

const FLOAT = 5126
const UINT32 = 5125
const ARRAY_BUFFER = 34962
const ELEMENT_ARRAY_BUFFER = 34963

const align4 = n => (n + 3) & ~3
const vecKey = v => v[0].toFixed(5) + ',' + v[1].toFixed(5) + ',' + v[2].toFixed(5)

export const exportGLBFromTriangles = (triangles, { images = {}, name = 'herosaver' } = {}) => {
  // Smooth normals: sum every face normal into the positions it touches.
  const normalSum = new Map()
  for (const { vertices, normal } of triangles) {
    const n = normal || [0, 1, 0]
    for (const v of vertices) {
      const k = vecKey(v)
      const acc = normalSum.get(k)
      if (acc) { acc[0] += n[0]; acc[1] += n[1]; acc[2] += n[2] } else normalSum.set(k, [n[0], n[1], n[2]])
    }
  }

  // Weld corners by position + UV, referencing the smoothed normal.
  const vertices = []
  const lookup = new Map()
  const indices = []
  for (const { vertices: corners, uvs } of triangles) {
    for (let i = 0; i < 3; i++) {
      const p = corners[i]
      const uv = uvs ? uvs[i] : [0, 0]
      const k = vecKey(p) + '|' + uv[0].toFixed(5) + ',' + uv[1].toFixed(5)
      let idx = lookup.get(k)
      if (idx === undefined) {
        idx = vertices.length
        const n = normalSum.get(vecKey(p)) || [0, 1, 0]
        const len = Math.hypot(n[0], n[1], n[2]) || 1
        vertices.push({ p, uv, n: [n[0] / len, n[1] / len, n[2] / len] })
        lookup.set(k, idx)
      }
      indices.push(idx)
    }
  }

  const count = vertices.length
  const positions = new Float32Array(count * 3)
  const normals = new Float32Array(count * 3)
  const texcoords = new Float32Array(count * 2)
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]

  vertices.forEach(({ p, uv, n }, i) => {
    positions.set(p, i * 3)
    normals.set(n, i * 3)
    texcoords.set(uv, i * 2)
    for (let k = 0; k < 3; k++) {
      if (p[k] < min[k]) min[k] = p[k]
      if (p[k] > max[k]) max[k] = p[k]
    }
  })
  const indexArray = new Uint32Array(indices)

  // Binary chunk: positions, normals, uvs, indices (all naturally 4-aligned).
  const bufferViews = []
  const chunks = []
  let offset = 0
  const addView = (array, target) => {
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.byteLength, target })
    chunks.push(bytes)
    offset = align4(offset + bytes.byteLength)
    return bufferViews.length - 1
  }
  const viewPosition = addView(positions, ARRAY_BUFFER)
  const viewNormal = addView(normals, ARRAY_BUFFER)
  const viewTexcoord = addView(texcoords, ARRAY_BUFFER)
  const viewIndex = addView(indexArray, ELEMENT_ARRAY_BUFFER)
  const bufferLength = offset

  // Textures / material.
  const imagesJson = []
  const texturesJson = []
  const addTexture = uri => {
    imagesJson.push({ uri })
    texturesJson.push({ source: imagesJson.length - 1, sampler: 0 })
    return texturesJson.length - 1
  }

  const material = { name, doubleSided: true, pbrMetallicRoughness: {} }
  if (images.baseColor) {
    material.pbrMetallicRoughness.baseColorTexture = { index: addTexture(images.baseColor) }
  }
  if (images.metallicRoughness) {
    material.pbrMetallicRoughness.metallicRoughnessTexture = { index: addTexture(images.metallicRoughness) }
    material.pbrMetallicRoughness.metallicFactor = 1
    material.pbrMetallicRoughness.roughnessFactor = 1
  } else {
    material.pbrMetallicRoughness.metallicFactor = 0
    material.pbrMetallicRoughness.roughnessFactor = 0.8
  }
  if (images.occlusion) material.occlusionTexture = { index: addTexture(images.occlusion) }
  if (images.emissive) {
    material.emissiveTexture = { index: addTexture(images.emissive) }
    material.emissiveFactor = [1, 1, 1]
  }
  // Sheen is not part of core glTF; HeroForge's sheen (physical atlas alpha)
  // goes into KHR_materials_sheen, which Blender imports into the Principled
  // BSDF's sheen inputs.
  const extensionsUsed = []
  if (images.sheen) {
    material.extensions = {
      KHR_materials_sheen: {
        sheenColorTexture: { index: addTexture(images.sheen) },
        sheenColorFactor: [1, 1, 1],
        sheenRoughnessFactor: 0.5
      }
    }
    extensionsUsed.push('KHR_materials_sheen')
  }

  const json = {
    asset: { version: '2.0', generator: 'Herosaver' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name }],
    meshes: [{
      name,
      primitives: [{
        attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
        indices: 3,
        material: 0
      }]
    }],
    materials: [material],
    buffers: [{ byteLength: bufferLength }],
    bufferViews,
    accessors: [
      { bufferView: viewPosition, componentType: FLOAT, count, type: 'VEC3', min, max },
      { bufferView: viewNormal, componentType: FLOAT, count, type: 'VEC3' },
      { bufferView: viewTexcoord, componentType: FLOAT, count, type: 'VEC2' },
      { bufferView: viewIndex, componentType: UINT32, count: indexArray.length, type: 'SCALAR' }
    ]
  }
  if (texturesJson.length) {
    json.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }]
    json.textures = texturesJson
    json.images = imagesJson
  }
  if (extensionsUsed.length) json.extensionsUsed = extensionsUsed

  // Assemble the GLB: header + JSON chunk + BIN chunk.
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json))
  const jsonLength = align4(jsonBytes.length)
  const binLength = align4(bufferLength)
  const total = 12 + 8 + jsonLength + 8 + binLength

  const out = new Uint8Array(total)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, GLB_MAGIC, true)
  dv.setUint32(4, 2, true)
  dv.setUint32(8, total, true)
  dv.setUint32(12, jsonLength, true)
  dv.setUint32(16, JSON_CHUNK, true)
  out.set(jsonBytes, 20)
  out.fill(0x20, 20 + jsonBytes.length, 20 + jsonLength) // pad JSON with spaces

  let o = 20 + jsonLength
  dv.setUint32(o, binLength, true)
  dv.setUint32(o + 4, BIN_CHUNK, true)
  o += 8
  let binOffset = 0
  for (const chunk of chunks) {
    out.set(chunk, o + binOffset)
    binOffset = align4(binOffset + chunk.byteLength)
  }

  return out.buffer
}
