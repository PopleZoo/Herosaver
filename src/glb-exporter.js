// Minimal GLB (binary glTF 2.0) writer for the triangle list produced by
// collectTriangles() in herosaver.js:
//
//   { material?, vertices: [[x, y, z] x3], uvs?: [[u, v] x3], normal: [x, y, z],
//     normals?: [[x, y, z] x3] }   // optional smooth per-corner normals
//
// Two modes:
//   - single material: pass `images` ({ baseColor, metallicRoughness, sheen })
//   - one material per group: pass `materials` ([{ name, color?, image? }]) and
//     every triangle's `material` picks its group. Each group becomes its own
//     primitive (one Blender material slot per color).
//
// Textures are embedded as PNG data URIs, so the exported .glb is a single
// file. Corners sharing position + UV + normal are welded into indexed
// vertices. Smooth per-corner normals (when provided) weld across faces,
// so the mesh imports smooth-shaded instead of as a flat-shaded triangle
// soup; hard edges and UV seams still split.

const GLB_MAGIC = 0x46546c67 // 'glTF'
const JSON_CHUNK = 0x4e4f534a
const BIN_CHUNK = 0x004e4942

const FLOAT = 5126
const UINT32 = 5125
const ARRAY_BUFFER = 34962
const ELEMENT_ARRAY_BUFFER = 34963

const align4 = n => (n + 3) & ~3
const vecKey = v => v[0].toFixed(5) + ',' + v[1].toFixed(5) + ',' + v[2].toFixed(5)
const ITEM_SIZE = { SCALAR: 1, VEC2: 2, VEC3: 3 }

// The export pipeline works Z-up (rotated for printing), glTF is Y-up.
// Rotating -90° about X keeps the winding intact and makes Blender (which
// converts back to Z-up) show the model upright.
const toYUp = v => [v[0], v[2], -v[1]]

export const exportGLBFromTriangles = (triangles, { images = {}, materials: materialSpecs, name = 'herosaver' } = {}) => {
  // Fallback only: smooth per-corner normals from collectTriangles are
  // preferred (flat face normals render as coarse facets on dense parts).
  const flatNormal = normal => {
    const n = normal || [0, 1, 0]
    const len = Math.hypot(n[0], n[1], n[2]) || 1
    return [n[0] / len, n[1] / len, n[2] / len]
  }

  // Build the material groups.
  let groups
  if (materialSpecs) {
    groups = materialSpecs.map(spec => ({ ...spec, triangles: [] }))
    const byName = new Map(groups.map(g => [g.name, g]))
    let unmatched = 0
    for (const t of triangles) {
      const g = byName.get(t.material)
      if (g) g.triangles.push(t)
      else unmatched++
    }
    if (unmatched) console.warn('[Herosaver] triangles without a material group:', unmatched)
  } else {
    groups = [{ name, image: images.baseColor, metallicRoughness: images.metallicRoughness, sheen: images.sheen, triangles }]
  }

  // Binary chunk.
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

  const accessors = []
  const addAccessor = (array, target, type, extra = {}) => {
    const view = addView(array, target)
    accessors.push({
      bufferView: view,
      componentType: FLOAT,
      count: array.length / ITEM_SIZE[type],
      type,
      ...extra
    })
    return accessors.length - 1
  }

  // All groups live in one mesh as separate primitives (one material slot
  // each), so the imported object can be split up in Blender as wanted.
  const primitives = []
  const materialsJson = []
  const imagesJson = []
  const texturesJson = []
  const extensionsUsed = new Set()

  // Identical data URIs (e.g. one shared metallic/roughness atlas across all
  // color groups) are only embedded once.
  const textureByUri = new Map()
  const addTexture = uri => {
    const existing = textureByUri.get(uri)
    if (existing !== undefined) return existing
    imagesJson.push({ uri })
    texturesJson.push({ source: imagesJson.length - 1, sampler: 0 })
    textureByUri.set(uri, texturesJson.length - 1)
    return texturesJson.length - 1
  }

  for (const group of groups) {
    if (!group.triangles.length) continue

    // Weld corners by position + UV + normal (flat normals mean faces don't
    // share vertices, which is exactly what flat shading needs).
    const lookup = new Map()
    const verts = []
    const indices = []
    for (const { vertices, uvs, normal, normals } of group.triangles) {
      for (let i = 0; i < 3; i++) {
        const n = normals ? flatNormal(normals[i]) : flatNormal(normal)
        const p = vertices[i]
        const uv = uvs ? uvs[i] : [0, 0]
        const k = vecKey(p) + '|' + uv[0].toFixed(5) + ',' + uv[1].toFixed(5) +
          '|' + n[0].toFixed(3) + ',' + n[1].toFixed(3) + ',' + n[2].toFixed(3)
        let idx = lookup.get(k)
        if (idx === undefined) {
          idx = verts.length
          verts.push({ p, uv, n })
          lookup.set(k, idx)
        }
        indices.push(idx)
      }
    }

    const count = verts.length
    const positions = new Float32Array(count * 3)
    const normals = new Float32Array(count * 3)
    const texcoords = new Float32Array(count * 2)
    const min = [Infinity, Infinity, Infinity]
    const max = [-Infinity, -Infinity, -Infinity]
    verts.forEach(({ p, uv, n }, i) => {
      const position = toYUp(p)
      positions.set(position, i * 3)
      normals.set(toYUp(n), i * 3)
      texcoords.set(uv, i * 2)
      for (let k = 0; k < 3; k++) {
        if (position[k] < min[k]) min[k] = position[k]
        if (position[k] > max[k]) max[k] = position[k]
      }
    })
    const indexArray = new Uint32Array(indices)

    const posAcc = addAccessor(positions, ARRAY_BUFFER, 'VEC3', { min, max })
    const nrmAcc = addAccessor(normals, ARRAY_BUFFER, 'VEC3')
    const uvAcc = addAccessor(texcoords, ARRAY_BUFFER, 'VEC2')
    const idxView = addView(indexArray, ELEMENT_ARRAY_BUFFER)
    accessors.push({ bufferView: idxView, componentType: UINT32, count: indexArray.length, type: 'SCALAR' })
    const idxAcc = accessors.length - 1

    const material = { name: group.name, doubleSided: true, pbrMetallicRoughness: {} }
    let baseTextureIndex = null
    if (group.image) {
      // The texture already contains the group's colors; baseColorFactor would
      // be multiplied into it and darken everything, so it stays white.
      baseTextureIndex = addTexture(group.image)
      material.pbrMetallicRoughness.baseColorTexture = { index: baseTextureIndex }
    } else if (group.color) {
      material.pbrMetallicRoughness.baseColorFactor = [group.color[0], group.color[1], group.color[2], 1]
    }
    if (group.metallicRoughness) {
      material.pbrMetallicRoughness.metallicRoughnessTexture = { index: addTexture(group.metallicRoughness) }
      material.pbrMetallicRoughness.metallicFactor = 1
      material.pbrMetallicRoughness.roughnessFactor = 1
    }
    if (group.metallic !== undefined) material.pbrMetallicRoughness.metallicFactor = group.metallic
    if (group.roughness !== undefined) material.pbrMetallicRoughness.roughnessFactor = group.roughness
    if (group.sheen || group.sheenFactor) {
      const sheen = material.extensions = material.extensions || {}
      sheen.KHR_materials_sheen = { sheenRoughnessFactor: 0.5 }
      if (group.sheen) {
        sheen.KHR_materials_sheen.sheenColorTexture = { index: addTexture(group.sheen) }
        sheen.KHR_materials_sheen.sheenColorFactor = [1, 1, 1]
      }
      if (group.sheenFactor) {
        const s = group.sheenFactor
        sheen.KHR_materials_sheen.sheenColorFactor = [s, s, s]
      }
      extensionsUsed.add('KHR_materials_sheen')
    }
    if (group.clearcoat) {
      material.extensions = material.extensions || {}
      material.extensions.KHR_materials_clearcoat = {
        clearcoatFactor: group.clearcoat,
        clearcoatRoughnessFactor: 0.1
      }
      extensionsUsed.add('KHR_materials_clearcoat')
    }
    if (group.extras) material.extras = group.extras
    if (group.occlusion) material.occlusionTexture = { index: addTexture(group.occlusion) }
    if (group.alpha !== undefined && group.alpha < 0.999) {
      // Only the alpha component is ours: the RGB factor may already carry a
      // tint (or stay white over a base color texture).
      const pbr = material.pbrMetallicRoughness
      const factor = pbr.baseColorFactor || [1, 1, 1, 1]
      pbr.baseColorFactor = [factor[0], factor[1], factor[2], group.alpha]
      material.alphaMode = 'BLEND'
    }
    if (group.emissiveMap) {
      material.emissiveTexture = { index: addTexture(group.emissiveMap) }
      material.emissiveFactor = group.emissive || [1, 1, 1]
      if (group.emissiveStrength) {
        material.extensions = material.extensions || {}
        material.extensions.KHR_materials_emissive_strength = { emissiveStrength: group.emissiveStrength }
        extensionsUsed.add('KHR_materials_emissive_strength')
      }
    } else if (group.emissive && group.emissive.some(x => x > 0.001)) {
      material.emissiveFactor = group.emissive
      if (group.emissiveStrength) {
        material.extensions = material.extensions || {}
        material.extensions.KHR_materials_emissive_strength = { emissiveStrength: group.emissiveStrength }
        extensionsUsed.add('KHR_materials_emissive_strength')
      }
    }
    materialsJson.push(material)

    primitives.push({
      attributes: { POSITION: posAcc, NORMAL: nrmAcc, TEXCOORD_0: uvAcc },
      indices: idxAcc,
      material: materialsJson.length - 1
    })
  }

  const json = {
    asset: { version: '2.0', generator: 'Herosaver' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name }],
    meshes: [{ name, primitives }],
    materials: materialsJson,
    buffers: [{ byteLength: offset }],
    bufferViews,
    accessors
  }
  if (texturesJson.length) {
    json.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }]
    json.textures = texturesJson
    json.images = imagesJson
  }
  if (extensionsUsed.size) json.extensionsUsed = [...extensionsUsed]

  // Assemble the GLB: header + JSON chunk + BIN chunk.
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json))
  const jsonLength = align4(jsonBytes.length)
  const binLength = align4(offset)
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
