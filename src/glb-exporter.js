// Minimal GLB (binary glTF 2.0) writer.
//
//   exportDirectGLB(meshes, opts)
//     One primitive per source mesh with its original index buffer
//     preserved (no welding, no soup expansion).
//       { name, positions, normals, tangents?, uvs?, indices, material }
//     positions/normals/tangents are in three.js world space (Y-up) when
//     `rawYUp` is set (exact exporter), or in processed Z-up space
//     (converted to glTF Y-up here) otherwise. `material` is a material
//     spec (image/metallicRoughness/occlusion/emissiveMap/normalMap are
//     PNG data URIs, plus scalar PBR fields, per-texture transforms and
//     extras).
//
// Textures are embedded as PNG data URIs, so the exported .glb is a single
// file. Identical data URIs are only embedded once.

const GLB_MAGIC = 0x46546c67 // 'glTF'
const JSON_CHUNK = 0x4e4f534a
const BIN_CHUNK = 0x004e4942

const FLOAT = 5126
const UINT32 = 5125
const ARRAY_BUFFER = 34962
const ELEMENT_ARRAY_BUFFER = 34963

const align4 = n => (n + 3) & ~3
const ITEM_SIZE = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }

// The export pipeline works Z-up (rotated for printing), glTF is Y-up.
// Rotating -90° about X keeps the winding intact and makes Blender (which
// converts back to Z-up) show the model upright.
const toYUp = v => [v[0], v[2], -v[1]]

// Shared binary-chunk/texture/material assembly for both exporters.
class GlbBuilder {
  constructor () {
    this.bufferViews = []
    this.chunks = []
    this.accessors = []
    this.offset = 0
    this.texturesJson = []
    this.imagesJson = []
    this.extensionsUsed = new Set()
    this.textureByUri = new Map()
  }

  addView (array, target) {
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
    this.bufferViews.push({ buffer: 0, byteOffset: this.offset, byteLength: bytes.byteLength, target })
    this.chunks.push(bytes)
    this.offset = align4(this.offset + bytes.byteLength)
    return this.bufferViews.length - 1
  }

  addAccessor (array, target, type, extra = {}) {
    const view = this.addView(array, target)
    this.accessors.push({
      bufferView: view,
      componentType: FLOAT,
      count: array.length / ITEM_SIZE[type],
      type,
      ...extra
    })
    return this.accessors.length - 1
  }

  addIndexAccessor (indexArray) {
    const view = this.addView(indexArray, ELEMENT_ARRAY_BUFFER)
    this.accessors.push({ bufferView: view, componentType: UINT32, count: indexArray.length, type: 'SCALAR' })
    return this.accessors.length - 1
  }

  addTexture (uri) {
    const existing = this.textureByUri.get(uri)
    if (existing !== undefined) return existing
    this.imagesJson.push({ uri })
    this.texturesJson.push({ source: this.imagesJson.length - 1, sampler: 0 })
    this.textureByUri.set(uri, this.texturesJson.length - 1)
    return this.texturesJson.length - 1
  }

  // Texture info with optional KHR_texture_transform. Transform is
  // [ox, oy, sx, sy] in the same UV value space as the authored TEXCOORDs
  // (the exact exporter's uvPosScl rect, applied how HeroForge's shader
  // applies it). No axis flip: our exported PNGs have v=0 at the top row,
  // matching authored three.js UVs in this export chain.
  texInfo (uri, transform) {
    const info = { index: this.addTexture(uri) }
    if (transform) {
      const [ox, oy, sx, sy] = transform
      this.extensionsUsed.add('KHR_texture_transform')
      info.extensions = { KHR_texture_transform: { offset: [ox, oy], scale: [sx, sy] } }
    }
    return info
  }

  // Material JSON for one group/material spec (shared by both exporters).
  // The texture already contains the group's colors when present, so
  // baseColorFactor stays white in that case (it would multiply in).
  makeMaterial (group) {
    const material = { name: group.name, doubleSided: group.doubleSide !== false, pbrMetallicRoughness: {} }
    if (group.image) {
      material.pbrMetallicRoughness.baseColorTexture = this.texInfo(group.image, group.imageTransform)
    } else if (group.color) {
      material.pbrMetallicRoughness.baseColorFactor = [group.color[0], group.color[1], group.color[2], 1]
    }
    if (group.metallicRoughness) {
      material.pbrMetallicRoughness.metallicRoughnessTexture = this.texInfo(group.metallicRoughness, group.metallicRoughnessTransform)
      material.pbrMetallicRoughness.metallicFactor = 1
      material.pbrMetallicRoughness.roughnessFactor = 1
    }
    if (group.metallic !== undefined) material.pbrMetallicRoughness.metallicFactor = group.metallic
    if (group.roughness !== undefined) material.pbrMetallicRoughness.roughnessFactor = group.roughness
    if (group.sheen || group.sheenFactor || group.sheenColorFactor) {
      const sheen = material.extensions = material.extensions || {}
      sheen.KHR_materials_sheen = { sheenRoughnessFactor: group.sheenRoughness !== undefined ? group.sheenRoughness : 0.5 }
      if (group.sheen) {
        sheen.KHR_materials_sheen.sheenColorTexture = { index: this.addTexture(group.sheen) }
        sheen.KHR_materials_sheen.sheenColorFactor = [1, 1, 1]
      }
      if (group.sheenColorFactor) {
        sheen.KHR_materials_sheen.sheenColorFactor = group.sheenColorFactor
      } else if (group.sheenFactor) {
        const s = group.sheenFactor
        sheen.KHR_materials_sheen.sheenColorFactor = [s, s, s]
      }
      this.extensionsUsed.add('KHR_materials_sheen')
    }
    if (group.clearcoat) {
      material.extensions = material.extensions || {}
      material.extensions.KHR_materials_clearcoat = {
        clearcoatFactor: group.clearcoat,
        clearcoatRoughnessFactor: group.clearcoatRoughness !== undefined ? group.clearcoatRoughness : 0.1
      }
      this.extensionsUsed.add('KHR_materials_clearcoat')
    }
    if (group.specularFactor !== undefined) {
      // 0 is meaningful (kill dielectric env reflection) — no truthiness guard.
      material.extensions = material.extensions || {}
      const spec = { specularFactor: group.specularFactor }
      if (group.specularColorFactor) spec.specularColorFactor = group.specularColorFactor
      material.extensions.KHR_materials_specular = spec
      this.extensionsUsed.add('KHR_materials_specular')
    }
    if (group.extras) material.extras = group.extras
    if (group.occlusion) material.occlusionTexture = this.texInfo(group.occlusion, group.occlusionTransform)
    if (group.normalMap) material.normalTexture = this.texInfo(group.normalMap, group.normalTransform)
    if (group.alphaMode) material.alphaMode = group.alphaMode
    if (group.alpha !== undefined && group.alpha < 0.999) {
      // Only the alpha component is ours: the RGB factor may already carry a
      // tint (or stay white over a base color texture).
      const pbr = material.pbrMetallicRoughness
      const factor = pbr.baseColorFactor || [1, 1, 1, 1]
      pbr.baseColorFactor = [factor[0], factor[1], factor[2], group.alpha]
      material.alphaMode = 'BLEND'
    }
    if (group.emissiveMap) {
      material.emissiveTexture = this.texInfo(group.emissiveMap, group.emissiveTransform)
      material.emissiveFactor = group.emissive || [1, 1, 1]
      if (group.emissiveStrength) {
        material.extensions = material.extensions || {}
        material.extensions.KHR_materials_emissive_strength = { emissiveStrength: group.emissiveStrength }
        this.extensionsUsed.add('KHR_materials_emissive_strength')
      }
    } else if (group.emissive && group.emissive.some(x => x > 0.001)) {
      material.emissiveFactor = group.emissive
      if (group.emissiveStrength) {
        material.extensions = material.extensions || {}
        material.extensions.KHR_materials_emissive_strength = { emissiveStrength: group.emissiveStrength }
        this.extensionsUsed.add('KHR_materials_emissive_strength')
      }
    }
    return material
  }

  assemble (name, primitives, materialsJson) {
    const json = {
      asset: { version: '2.0', generator: 'Herosaver' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, name }],
      meshes: [{ name, primitives }],
      materials: materialsJson,
      buffers: [{ byteLength: this.offset }],
      bufferViews: this.bufferViews,
      accessors: this.accessors
    }
    if (this.texturesJson.length) {
      // ClampToEdge: direct-export textures are standalone per-part crops
      // whose UVs sit in 0..1 (edge texels must clamp, not wrap). The soup
      // path already insets/clamps UVs into the atlas, so clamp is safe
      // there too and prevents wrap into neighbouring atlas rects.
      json.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 10496, wrapT: 10496 }]
      json.textures = this.texturesJson
      json.images = this.imagesJson
    }
    if (this.extensionsUsed.size) json.extensionsUsed = [...this.extensionsUsed]

    // Assemble the GLB: header + JSON chunk + BIN chunk.
    const jsonBytes = new TextEncoder().encode(JSON.stringify(json))
    const jsonLength = align4(jsonBytes.length)
    const binLength = align4(this.offset)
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
    for (const chunk of this.chunks) {
      out.set(chunk, o + binOffset)
      binOffset = align4(binOffset + chunk.byteLength)
    }

    return out.buffer
  }
}

// Direct export: meshes keep their original index buffers and authored
// normals/UVs (baked by the caller into processed Z-up space). No welding
// or soup expansion, so topology, seams and sharp features survive intact.
// meshData: { name, positions, normals, uvs?, indices, material }
export const exportDirectGLB = (meshes, { name = 'herosaver', rawYUp = false } = {}) => {
  const builder = new GlbBuilder()
  const primitives = []
  const materialsJson = []
  // Paint-split regions of one mesh share the same source attribute arrays:
  // reuse their accessors so vertex buffers are embedded once per mesh,
  // not once per region primitive.
  const attrCache = new Map()

  for (const md of meshes) {
    if (!md.indices || !md.indices.length) continue

    let attributes = null
    const cached = attrCache.get(md.positions)
    if (cached && cached.normals === md.normals && cached.tangents === md.tangents && cached.uvs === md.uvs) {
      attributes = cached.attributes
    } else {
      const vertCount = md.positions.length / 3
      const positions = new Float32Array(vertCount * 3)
      const normals = md.normals ? new Float32Array(vertCount * 3) : null
      const min = [Infinity, Infinity, Infinity]
      const max = [-Infinity, -Infinity, -Infinity]
      for (let i = 0; i < vertCount; i++) {
        // rawYUp: input is already glTF Y-up world space (exact exporter) —
        // applying toYUp again would rotate the model -90deg about X.
        const p = rawYUp
          ? [md.positions[i * 3], md.positions[i * 3 + 1], md.positions[i * 3 + 2]]
          : toYUp([md.positions[i * 3], md.positions[i * 3 + 1], md.positions[i * 3 + 2]])
        positions.set(p, i * 3)
        for (let k = 0; k < 3; k++) {
          if (p[k] < min[k]) min[k] = p[k]
          if (p[k] > max[k]) max[k] = p[k]
        }
        if (normals) {
          normals.set(rawYUp
            ? [md.normals[i * 3], md.normals[i * 3 + 1], md.normals[i * 3 + 2]]
            : toYUp([md.normals[i * 3], md.normals[i * 3 + 1], md.normals[i * 3 + 2]]), i * 3)
        }
      }

      attributes = { POSITION: builder.addAccessor(positions, ARRAY_BUFFER, 'VEC3', { min, max }) }
      if (normals) attributes.NORMAL = builder.addAccessor(normals, ARRAY_BUFFER, 'VEC3')
      if (md.tangents) {
        const tangents = new Float32Array(vertCount * 4)
        for (let i = 0; i < vertCount; i++) {
          const t = rawYUp
            ? [md.tangents[i * 4], md.tangents[i * 4 + 1], md.tangents[i * 4 + 2], md.tangents[i * 4 + 3]]
            : (() => { const v = toYUp([md.tangents[i * 4], md.tangents[i * 4 + 1], md.tangents[i * 4 + 2]]); return [v[0], v[1], v[2], md.tangents[i * 4 + 3]] })()
          tangents.set(t, i * 4)
        }
        attributes.TANGENT = builder.addAccessor(tangents, ARRAY_BUFFER, 'VEC4')
      }
      if (md.uvs) attributes.TEXCOORD_0 = builder.addAccessor(new Float32Array(md.uvs), ARRAY_BUFFER, 'VEC2')
      attrCache.set(md.positions, { normals: md.normals, tangents: md.tangents, uvs: md.uvs, attributes })
    }
    const idxAcc = builder.addIndexAccessor(new Uint32Array(md.indices))

    materialsJson.push(builder.makeMaterial(md.material))

    primitives.push({
      attributes,
      indices: idxAcc,
      material: materialsJson.length - 1
    })
  }

  return builder.assemble(name, primitives, materialsJson)
}
