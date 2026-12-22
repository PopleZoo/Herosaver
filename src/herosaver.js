/* global Blob */

import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js'
import { saveAs } from 'file-saver'
import { character, getName, process } from './utils'
import { removeCubeTriangles, removeCubeFromSTL } from './cube-remover'
import { exportGLBFromTriangles } from './glb-exporter'
import { bakeEyesIntoAtlas } from './eye-baker'

// Marker so the console can tell which bundle is actually running
// (GitHub's raw cache can serve a stale bundle for a few minutes).
window.HEROSAVER_BUILD = 'eye-bake-3'

// Export the character to a binary STL ArrayBuffer (the common starting point
// for the STL/OBJ exports and the cube removal that both share).
const exportSTLBuffer = subdivisions => {
  const group = process(character, subdivisions, !!character.data.mirroredPose)
  const view = new STLExporter().parse(group, { binary: true })
  // STLExporter binary mode returns a DataView; normalize to a plain ArrayBuffer.
  return view.buffer
    ? view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength)
    : view
}

// export full scene as JSON (for debugging)
window.saveJson = () => saveAs(new Blob([JSON.stringify(window.CK.data.getJson())], { type: 'application/json;charset=utf-8' }), `${getName()}.json`)

// Debug: validate the corrected bakeSkinnedVertex formula against the live shader.
// Call debugSkin() in DevTools after loading herosaver.js to verify skinning output.
window.debugSkin = () => {
  let mesh = null
  character.traverseVisible(o => { if (o.isSkinnedMesh && o.name === 'bodyLower') mesh = o })
  if (!mesh) { character.traverseVisible(o => { if (o.isSkinnedMesh && !mesh) mesh = o }) }
  if (!mesh) { console.log('no skinned mesh found'); return }

  const geo = mesh.geometry
  const skel = mesh.skeleton

  // Sawtooth weight decoder (mirrors shader: abs(mod(v+1,2)-1))
  const decodeWeight = v => { let m = (v + 1) % 2; if (m < 0) m += 2; return Math.abs(m - 1) }

  // mat4 * vec3 (w=1), Three.js column-major
  const mulMV = (m, x, y, z) => [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14]
  ]
  const mulMM = (a, b) => {
    const r = new Array(16).fill(0)
    for (let c = 0; c < 4; c++) for (let row = 0; row < 4; row++) for (let k = 0; k < 4; k++) r[c * 4 + row] += a[k * 4 + row] * b[c * 4 + k]
    return r
  }

  // Verify vertex 0
  const posAttr = geo.getAttribute('position')
  let vx = posAttr.getX(0); let vy = posAttr.getY(0); let vz = posAttr.getZ(0)

  // Apply morph targets (matches shader)
  const infl = mesh.morphTargetInfluences || []
  for (let mt = 0; mt < infl.length; mt++) {
    if (!infl[mt]) continue
    const a = geo.getAttribute('morphTarget' + mt)
    if (!a) continue
    vx += a.getX(0) * infl[mt]; vy += a.getY(0) * infl[mt]; vz += a.getZ(0) * infl[mt]
  }
  console.log('morphed vertex[0]:', [vx, vy, vz].map(v => v.toFixed(6)))

  // Apply bindMatrix
  const bm = mesh.bindMatrix.elements
  ;[vx, vy, vz] = mulMV(bm, vx, vy, vz)

  // Weighted skinning over skin0, skin1, skin2
  const bmi = mesh.bindMatrixInverse.elements
  let sx = 0; let sy = 0; let sz = 0; let skinSum = 0
  const active = (geo.skinNames || ['skin0']).slice(0, 3)
  active.forEach(sname => {
    const attr = geo.getAttribute(sname)
    if (!attr) return
    const pairs = attr.itemSize / 2
    const base = 0 * attr.itemSize
    for (let p = 0; p < pairs; p++) {
      const bi = Math.round(attr.array[base + p * 2])
      const w = decodeWeight(attr.array[base + p * 2 + 1])
      if (!w) continue
      const bone = skel.bones[bi]
      const inv = skel.boneInverses[bi]
      if (!bone || !inv) continue
      const mat = mulMM(bone.matrixWorld.elements, inv.elements)
      const [cx, cy, cz] = mulMV(mat, vx, vy, vz)
      console.log(`  bone[${bi}] "${bone.name}" w=${w.toFixed(4)} → [${cx.toFixed(4)}, ${cy.toFixed(4)}, ${cz.toFixed(4)}]`)
      sx += cx * w; sy += cy * w; sz += cz * w; skinSum += w
    }
  })
  if (skinSum > 0) { sx /= skinSum; sy /= skinSum; sz /= skinSum }
  const [rx, ry, rz] = mulMV(bmi, sx, sy, sz)
  console.log('skinSum:', skinSum.toFixed(6))
  console.log('final baked vertex[0] (world):', [rx, ry, rz].map(v => v.toFixed(4)))
  console.log('Expected: right toe area, roughly [-0.41..0.06..0.75] or post-transform')
}

// export character as STL file, cube included (binary to avoid JS string length
// limits on large models). Kept for callers that want the raw, uncleaned export.
window.saveStl = subdivisions => {
  saveAs(new Blob([exportSTLBuffer(subdivisions)], { type: 'application/octet-stream' }), `${getName()}.stl`)
}

// Debug: list every mesh in the character so the cube/shell can be identified
// by name. Run heroMeshes() in DevTools and look for an axis-aligned box whose
// size encloses the whole figure - that is the cube.
window.heroMeshes = () => {
  const rows = []
  character.updateMatrixWorld(true)
  character.traverse(mesh => {
    const geo = mesh.geometry
    if (!geo || !(geo.attributes && geo.attributes.position)) return
    const pos = geo.getAttribute('position')
    let minX = Infinity; let minY = Infinity; let minZ = Infinity
    let maxX = -Infinity; let maxY = -Infinity; let maxZ = -Infinity
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i); const y = pos.getY(i); const z = pos.getZ(i)
      if (x < minX) minX = x; if (x > maxX) maxX = x
      if (y < minY) minY = y; if (y > maxY) maxY = y
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
    }
    rows.push({
      name: mesh.name || '(unnamed)',
      type: mesh.type,
      visible: mesh.visible,
      skinned: !!(mesh.isSkinnedMesh || (mesh.skeleton && mesh.skeleton.bones && mesh.skeleton.bones.length)),
      verts: pos.count,
      size: [maxX - minX, maxY - minY, maxZ - minZ].map(s => +s.toFixed(3)).join(' x ')
    })
  })
  console.table(rows)
  return rows
}

// export character as STL file with the surrounding cube/shell removed.
// Same pipeline as saveStl, then the cube is stripped from the exported buffer.
window.saveCleanStl = subdivisions => {
  const cleaned = removeCubeFromSTL(exportSTLBuffer(subdivisions))
  saveAs(new Blob([cleaned], { type: 'application/octet-stream' }), `${getName()}_clean.stl`)
}

// File-name-safe character name (no spaces, so MTL `map_Kd` paths stay valid).
const getFileBase = () => getName().replace(/[^\w.-]+/g, '_')

// The baked color atlas lives on a render target owned by the character's
// colorBake pass. Read its pixels back into a canvas (this is what
// saveTextures writes out as PNG).
const getColorBake = () => {
  const bake = window.CK.scene.children[0]
    .children[3]
    ._partLightGroup
    .parent
    .colorBake
  return bake || null
}

const getColorAtlasTarget = () => {
  const bake = getColorBake()
  return (bake && bake.targetsRGBA && bake.targetsRGBA.color) || null
}

// HeroForge packs every part into one shared color atlas. atlasLayoutKeys.color
// is a string like:
//   "1699999999999|4096|2048|face,0.5,0,0.25,0.5|chest,0,0.5,0.125,0.25|..."
// mapping each mesh name to its atlas rectangle (offset + scale in UV space).
// The first three entries are a timestamp and the atlas dimensions.
const getAtlasLayout = () => {
  const layout = { rects: {}, width: 0, height: 0 }
  const bake = getColorBake()
  const keys = bake && bake.atlasBaker && bake.atlasBaker.atlasLayoutKeys && bake.atlasBaker.atlasLayoutKeys.color
  if (!keys) return layout

  const parts = keys.split('|')
  layout.width = +parts[1] || 0
  layout.height = +parts[2] || 0
  for (let i = 3; i < parts.length; i++) {
    const [name, ox, oy, sx, sy] = parts[i].split(',')
    if (!name) continue
    layout.rects[name] = [+ox, +oy, +sx, +sy]
  }
  return layout
}

// Atlas rect for a mesh: the material's uvPosScl uniform is [ox, oy, sx, sy]
// and works for unnamed meshes too; fall back to the layout string by name.
const getMeshRect = (mesh, rects) => {
  const v = mesh.material && mesh.material.uniforms &&
    mesh.material.uniforms.uvPosScl && mesh.material.uniforms.uvPosScl.value
  const arr = v && v.toArray ? v.toArray() : v
  if (arr && arr.length >= 4) return [arr[0], arr[1], arr[2], arr[3]]
  return rects[mesh.name]
}

const readTargetToCanvas = target => {
  const renderer = window.CK.renderManager.renderer
  const w = target.width
  const h = target.height

  const pixels = new Uint8Array(w * h * 4)
  renderer.readRenderTargetPixels(target, 0, 0, w, h, pixels)

  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h

  const ctx = canvas.getContext('2d')
  const data = ctx.createImageData(w, h)
  data.data.set(pixels)
  ctx.putImageData(data, 0, 0)
  return canvas
}

const saveCanvasPNG = (canvas, name) => {
  canvas.toBlob(blob => {
    if (blob) saveAs(blob, name)
  }, 'image/png')
}

// Draw a live three.js texture to a canvas and return its RGBA pixels.
const textureToImageData = texture => {
  const img = texture && texture.image
  if (!img || !img.width || !img.height) return null

  // Some HeroForge textures are raw RGBA dumps ({ data, width, height })
  // instead of drawable images (the eye iris texture is one of them).
  if (img.data) {
    const canvas = document.createElement('canvas')
    canvas.width = img.width
    canvas.height = img.height
    const ctx = canvas.getContext('2d')
    const image = ctx.createImageData(img.width, img.height)
    image.data.set(img.data)
    ctx.putImageData(image, 0, 0)
    return image
  }

  const canvas = document.createElement('canvas')
  canvas.width = img.width
  canvas.height = img.height
  const ctx = canvas.getContext('2d')
  try {
    ctx.drawImage(img, 0, 0)
    return ctx.getImageData(0, 0, img.width, img.height)
  } catch (e) {
    return null
  }
}

// The eye iris/sclera is generated at display time from HeroForge's own
// textures and per-material uniforms (the atlas only holds a flat eyeball).
// Bake the generated look into the eye rects so exports match the app.
const bakeEyes = atlasCanvas => {
  const { rects, width, height } = getAtlasLayout()
  if (!width || !height) return

  const eyes = []
  character.traverse(mesh => {
    const uniforms = mesh.material && mesh.material.uniforms
    if (!uniforms || !uniforms.irisAndDistanceTexture || !uniforms.scleraTexture) return
    const rect = getMeshRect(mesh, rects)
    if (!rect) {
      console.warn('[Herosaver] eye mesh has no atlas rect:', mesh.name)
      return
    }

    const iris = textureToImageData(uniforms.irisAndDistanceTexture.value)
    const sclera = textureToImageData(uniforms.scleraTexture.value)
    if (!iris || !sclera) {
      console.warn('[Herosaver] could not read eye textures:', mesh.name, { iris: !!iris, sclera: !!sclera })
      return
    }

    const num = (name, fallback) => {
      const v = uniforms[name] && uniforms[name].value
      return v === undefined || v === null ? fallback : v
    }
    const rgb = (name, fallback) => {
      const v = num(name, null)
      return v && v.toArray ? v.toArray() : (v || fallback)
    }

    eyes.push({
      rect,
      iris,
      sclera,
      uniforms: {
        iris0: rgb('iris0', [0, 0, 0]),
        iris1: rgb('iris1', [0.5, 0.5, 0.5]),
        iris2: rgb('iris2', [1, 1, 1]),
        pupil: rgb('pupil', [0, 0, 0]),
        sclera0: rgb('sclera0', [0.6, 0, 0]),
        sclera1: rgb('sclera1', [0.6, 0.4, 0.3]),
        sclera2: rgb('sclera2', [0.65, 0.6, 0.5]),
        irisSize: num('irisSize', 1),
        irisRotate: num('irisRotate', 0)
      }
    })
  })

  console.log('[Herosaver] eye meshes to bake:', eyes.length)
  if (eyes.length) bakeEyesIntoAtlas(atlasCanvas.getContext('2d'), width, height, eyes)
}

// Collect the processed character as world-space triangles that keep their
// UVs (process() bakes positions but leaves the uv attribute untouched).
const faceNormal = ([ax, ay, az], [bx, by, bz], [cx, cy, cz]) => {
  const ux = bx - ax; const uy = by - ay; const uz = bz - az
  const vx = cx - ax; const vy = cy - ay; const vz = cz - az
  const nx = uy * vz - uz * vy
  const ny = uz * vx - ux * vz
  const nz = ux * vy - uy * vx
  const len = Math.hypot(nx, ny, nz) || 1
  return [nx / len, ny / len, nz / len]
}

const collectTriangles = group => {
  const triangles = []
  let meshIndex = 0

  // `part` is the coarse region written as an OBJ object (head, torso, ...),
  // `meshName` is the original HeroForge mesh name (face, k_0, ...) used for
  // material-family classification.
  const pushTriangle = (part, meshName, a, b, c, uva, uvb, uvc) => {
    const triangle = { part, meshName, vertices: [a, b, c], normal: faceNormal(a, b, c) }
    if (uva && uvb && uvc) triangle.uvs = [uva, uvb, uvc]
    triangles.push(triangle)
  }

  // Classify meshes into a handful of recognizable groups (head, eyes, torso,
  // base) instead of dozens of cryptic fragments. Known names win; the rest is
  // decided by height.
  const partNames = new Map()
  const centers = []
  group.traverse(mesh => {
    const geometry = mesh.geometry
    if (!geometry || !geometry.computeBoundingBox) return
    geometry.computeBoundingBox()
    const box = geometry.boundingBox
    if (!box) return
    centers.push({ mesh, z: (box.min.z + box.max.z) / 2 })
  })
  let minZ = Infinity
  let maxZ = -Infinity
  for (const { z } of centers) { if (z < minZ) minZ = z; if (z > maxZ) maxZ = z }
  const span = maxZ - minZ || 1
  for (const { mesh, z } of centers) {
    const name = mesh.name || ''
    const t = (z - minZ) / span
    let part
    if (/^eye/.test(name)) part = 'eyes'
    else if (/^(face|eyebrow|humanEar|teeth|humanTongue)/.test(name)) part = 'head'
    else if (/^(bodyLower|bodyUpper|chest|torsoBridge)$/.test(name)) part = 'torso'
    else if (t > 0.6) part = 'head'
    else if (t > 0.15) part = 'torso'
    else part = 'base'
    partNames.set(mesh, part)
  }

  const readVec3 = (attr, i) => [attr.getX(i), attr.getY(i), attr.getZ(i)]
  const { rects, width: atlasWidth, height: atlasHeight } = getAtlasLayout()
  const missingRects = new Set()
  // Half-texel inset: source UVs can overshoot 0..1 slightly, which would
  // sample the neighbouring part at a rect border, and mip filtering bleeds
  // across the tightly packed rects anyway.
  const insetU = atlasWidth ? 0.5 / atlasWidth : 0
  const insetV = atlasHeight ? 0.5 / atlasHeight : 0
  const clamp01 = n => Math.min(1, Math.max(0, n))

  group.traverse(mesh => {
    const geometry = mesh.geometry
    if (!geometry) return

    // Each part becomes its own named object in the OBJ, so overlapping
    // parts can be hidden or removed individually in Blender.
    const part = partNames.get(mesh) || 'part'
    const meshName = mesh.name || 'mesh_' + meshIndex++

    // Map this part's 0..1 UVs into its rectangle of the shared atlas. Values
    // are in the atlas's own UV space; the OBJ writer flips V for Blender's
    // bottom-left image origin (the saved atlas PNG is stored with v = 0 at
    // the top row).
    const rect = getMeshRect(mesh, rects)
    if (!rect && mesh.name) missingRects.add(mesh.name)
    const [ox, oy, sx, sy] = rect || [0, 0, 1, 1]
    const mapUV = (u, v) => [
      ox + insetU + clamp01(u) * Math.max(0, sx - 2 * insetU),
      oy + insetV + clamp01(v) * Math.max(0, sy - 2 * insetV)
    ]
    const readVec2 = (attr, i) => mapUV(attr.getX(i), attr.getY(i))

    if (geometry.attributes && geometry.attributes.position) {
      const position = geometry.attributes.position
      const uv = geometry.attributes.uv
      const index = geometry.index
      const count = index ? index.count : position.count

      for (let i = 0; i + 2 < count; i += 3) {
        const ia = index ? index.getX(i) : i
        const ib = index ? index.getX(i + 1) : i + 1
        const ic = index ? index.getX(i + 2) : i + 2
        pushTriangle(
          part, meshName,
          readVec3(position, ia), readVec3(position, ib), readVec3(position, ic),
          uv ? readVec2(uv, ia) : null, uv ? readVec2(uv, ib) : null, uv ? readVec2(uv, ic) : null
        )
      }
    } else if (geometry.faces && geometry.vertices) {
      // Old-style Geometry, as returned by SubdivisionModifier when smoothing.
      const uvFaces = geometry.faceVertexUvs && geometry.faceVertexUvs[0]
      const readFaceUV = uv => uv ? mapUV(uv.x, uv.y) : null

      geometry.faces.forEach((face, fi) => {
        const a = geometry.vertices[face.a]
        const b = geometry.vertices[face.b]
        const c = geometry.vertices[face.c]
        const uvs = uvFaces && uvFaces[fi]
        pushTriangle(
          part, meshName,
          [a.x, a.y, a.z], [b.x, b.y, b.z], [c.x, c.y, c.z],
          uvs ? readFaceUV(uvs[0]) : null, uvs ? readFaceUV(uvs[1]) : null, uvs ? readFaceUV(uvs[2]) : null
        )
      })
    }
  })

  if (missingRects.size) {
    console.warn('[Herosaver] No atlas rectangle for meshes:', [...missingRects].join(', '))
  }

  // Keep each part's triangles contiguous so the OBJ has one `o` per part.
  triangles.sort((a, b) => (a.part === b.part ? 0 : a.part < b.part ? -1 : 1))

  return triangles
}

// Material families. HeroForge classifies every paint by a surface type
// (CK.Options.shaders[id].surfaceID -> CK.Options.surfaces[id].name): metal,
// skin, cloth, hair, leather, gem, bone, fur, ... Each family gets hand-tuned
// PBR factors so it can be restyled independently in Blender.
// clearcoat gives paint/plastic/gem materials the glossy top layer that makes
// them read as coated rather than matte clay.
const FAMILY_PBR = {
  skin: { metallic: 0, roughness: 0.55, clearcoat: 0.05 },
  fur: { metallic: 0, roughness: 0.8, clearcoat: 0 },
  hair: { metallic: 0, roughness: 0.45, clearcoat: 0.3 },
  cloth: { metallic: 0, roughness: 0.85, clearcoat: 0 },
  leather: { metallic: 0, roughness: 0.6, clearcoat: 0 },
  metal: { metallic: 1, roughness: 0.35, clearcoat: 0 },
  bone: { metallic: 0, roughness: 0.4, clearcoat: 0.2 },
  eyes: { metallic: 0, roughness: 0.25, clearcoat: 0.8 },
  teeth: { metallic: 0, roughness: 0.3, clearcoat: 0.4 },
  gem: { metallic: 0.3, roughness: 0.1, clearcoat: 1 },
  glass: { metallic: 0, roughness: 0.05, clearcoat: 1 },
  flame: { metallic: 0, roughness: 0.4, clearcoat: 0 },
  paint: { metallic: 0, roughness: 0.5, clearcoat: 0.3 },
  wood: { metallic: 0, roughness: 0.7, clearcoat: 0.1 },
  stone: { metallic: 0, roughness: 0.9, clearcoat: 0 },
  plastic: { metallic: 0, roughness: 0.4, clearcoat: 0.6 },
  paper: { metallic: 0, roughness: 0.9, clearcoat: 0 },
  generic: { metallic: 0, roughness: 0.6, clearcoat: 0.1 },
  unpainted: { metallic: 0, roughness: 0.6, clearcoat: 0.1 }
}

const familyPbr = name => FAMILY_PBR[name] || { metallic: 0, roughness: 0.6, clearcoat: 0.2 }

// Nudge each part outward along its own normals so overlapping HeroForge
// layers stop z-fighting. Smaller parts (overlays: decals, eyes, trim) move
// further than the big base meshes, so they end up in front.
const offsetParts = (triangles, strength) => {
  if (!strength) return

  const key = v => v[0].toFixed(5) + ',' + v[1].toFixed(5) + ',' + v[2].toFixed(5)
  const byPart = new Map()
  for (const t of triangles) {
    let list = byPart.get(t.meshName)
    if (!list) { list = []; byPart.set(t.meshName, list) }
    list.push(t)
  }

  const parts = [...byPart.values()].sort((a, b) => b.length - a.length) // largest first
  parts.forEach((list, rank) => {
    // Largest part: 10% of the strength. Smallest part: the full strength.
    const offset = strength * (0.1 + 0.9 * (parts.length - 1 - rank) / Math.max(1, parts.length - 1))

    const sums = new Map()
    for (const { vertices, normal } of list) {
      for (const v of vertices) {
        const k = key(v)
        const acc = sums.get(k)
        if (acc) { acc[0] += normal[0]; acc[1] += normal[1]; acc[2] += normal[2] } else sums.set(k, [normal[0], normal[1], normal[2]])
      }
    }

    for (const t of list) {
      t.vertices = t.vertices.map(v => {
        const n = sums.get(key(v))
        const len = Math.hypot(n[0], n[1], n[2]) || 1
        return [v[0] + n[0] / len * offset, v[1] + n[1] / len * offset, v[2] + n[2] / len * offset]
      })
    }
  })
}

// export character as GLB split into one material per HeroForge paint (named
// after the paint, e.g. "Autumn Spirit"), each with the shared color atlas and
// the paint's own metallic/roughness values. Parts without paint entries fall
// back to their surface family or the baked physical atlas.
window.saveGlbByFamily = (subdivisions, offsetStrength = 0.1) => {
  const base = getFileBase()
  const colorTarget = getColorAtlasTarget()
  if (!colorTarget || !colorTarget.texture) {
    console.warn('[Herosaver] no color atlas available')
    return
  }

  const group = process(character, subdivisions, !!character.data.mirroredPose)
  const triangles = removeCubeTriangles(collectTriangles(group))
  offsetParts(triangles, offsetStrength)

  const canvas = readTargetToCanvas(colorTarget)
  bakeEyes(canvas)
  const colorPixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data

  // Physical data per part, to tell metal from cloth.
  const bake = getColorBake()
  const physicalTarget = bake && bake.targetsRGBA && bake.targetsRGBA.physical
  let physicalPixels = null
  let pw = 0
  let ph = 0
  if (physicalTarget && physicalTarget.texture) {
    const physical = readTargetToCanvas(physicalTarget)
    pw = physical.width
    ph = physical.height
    physicalPixels = physical.getContext('2d').getImageData(0, 0, pw, ph).data
  }

  // Aggregate metalness (G) and roughness (R) per part.
  const partStats = new Map()
  if (physicalPixels) {
    for (const t of triangles) {
      if (!t.uvs) continue
      const u = (t.uvs[0][0] + t.uvs[1][0] + t.uvs[2][0]) / 3
      const v = (t.uvs[0][1] + t.uvs[1][1] + t.uvs[2][1]) / 3
      const x = Math.min(pw - 1, Math.max(0, Math.floor(u * pw)))
      const y = Math.min(ph - 1, Math.max(0, Math.floor(v * ph)))
      const o = (y * pw + x) * 4
      let s = partStats.get(t.meshName)
      if (!s) { s = { rough: 0, metal: 0, n: 0 }; partStats.set(t.meshName, s) }
      s.rough += physicalPixels[o]
      s.metal += physicalPixels[o + 1]
      s.n++
    }
  }

  // Paint definitions: the character carries its own shader table
  // (CK.character.data.shaders[id] -> { name, surfaceID, rough, metal, ... }),
  // the preset catalog lives in CK.Options.shaders and surface types in
  // CK.Options.surfaces.
  const paintTable = window.CK.Options
  const catalog = (paintTable && paintTable.shaders) || {}
  const surfaces = (paintTable && paintTable.surfaces) || {}
  const localShaders = character.data.shaders || {}
  const userPaints = (window.HF && window.HF.UserPaints) || {}

  const paintDef = id => localShaders[id] || catalog[id] || userPaints[id] || null

  const surfaceNameOf = id => {
    const def = paintDef(id)
    const surface = def && def.surfaceID !== undefined && surfaces[def.surfaceID]
    return (surface && surface.name) || (def && typeof def.surface === 'string' && def.surface) || null
  }

  const meshPaintIds = meshName => {
    const ids = []
    const paints = (character.data.paints && character.data.paints[meshName]) || {}
    for (const k in paints) if (typeof paints[k] === 'number' && paints[k] >= 0) ids.push(paints[k])
    const byIntent = (character.data.paintByIntent && character.data.paintByIntent[meshName]) || {}
    for (const k in byIntent) {
      const v = byIntent[k]
      if (Array.isArray(v) && v[0] >= 0) ids.push(v[0])
    }
    return ids
  }

  const hsvToRgb = (h, s, v) => {
    const i = Math.floor(h * 6)
    const f = h * 6 - i
    const p = v * (1 - s)
    const q = v * (1 - f * s)
    const w = v * (1 - (1 - f) * s)
    switch (i % 6) {
      case 0: return [v, w, p]
      case 1: return [q, v, p]
      case 2: return [p, v, w]
      case 3: return [p, q, v]
      case 4: return [w, p, v]
      default: return [v, p, q]
    }
  }

  // Compare colors ignoring overall brightness (the atlas carries baked
  // shading), so a shaded texel still matches its paint.
  const normalizeColor = c => {
    const m = Math.max(c[0], c[1], c[2], 1e-6)
    return [c[0] / m, c[1] / m, c[2] / m]
  }
  const colorDistance = (a, b) => {
    const na = normalizeColor(a)
    const nb = normalizeColor(b)
    return Math.hypot(na[0] - nb[0], na[1] - nb[1], na[2] - nb[2])
  }

  // Every paint gets one material. Paints sharing a display name stay unique
  // by appending their id.
  const nameCount = {}
  const allIds = new Set()
  for (const t of triangles) for (const id of meshPaintIds(t.meshName)) allIds.add(id)
  for (const id of allIds) {
    const def = paintDef(id)
    if (def && def.name) nameCount[def.name] = (nameCount[def.name] || 0) + 1
  }

  const materialsMeta = new Map()
  const addMaterial = (name, pbr) => {
    if (!materialsMeta.has(name)) materialsMeta.set(name, pbr)
    return name
  }

  const paintEntry = id => {
    const def = paintDef(id) || {}
    const baseName = def.name || ('paint_' + id)
    const name = nameCount[baseName] > 1 ? `${baseName} (${id})` : baseName
    const avg = arr => Array.isArray(arr) && arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : null
    const surface = surfaceNameOf(id)
    const fallback = familyPbr(surface || 'generic')
    const rough = avg(def.rough)
    const metal = avg(def.metal)
    const stops = (def.gradientHSV || [])
      .filter(stop => Array.isArray(stop) && stop.length >= 3)
      .map(([h, s, v]) => hsvToRgb(h, s, v))
    // Metal/gem/glass keep their paint metallic values but with the family's
    // roughness as a ceiling - HeroForge's paint roughness averages high and
    // makes metals look satin. Everything else keeps its matte response.
    const canBeShiny = /^(metal|gem|glass)$/.test(surface || '')
    return {
      name,
      isMetal: surface === 'metal',
      metallic: metal === null ? fallback.metallic : metal,
      roughness: canBeShiny
        ? Math.min(rough === null ? fallback.roughness : rough, fallback.roughness)
        : (rough === null ? fallback.roughness : rough),
      clearcoat: fallback.clearcoat,
      stops
    }
  }

  const entriesByMesh = new Map()
  const entriesFor = meshName => {
    if (!entriesByMesh.has(meshName)) entriesByMesh.set(meshName, meshPaintIds(meshName).map(paintEntry))
    return entriesByMesh.get(meshName)
  }

  // Clean the assignment afterwards: color matching alone can flip between
  // two similar paints on every triangle (faceted shading), and tiny
  // disconnected specks of one paint survive smoothing.
  const cleanMaterials = (passes = 2, minIsland = 20) => {
    const key = v => v[0].toFixed(5) + ',' + v[1].toFixed(5) + ',' + v[2].toFixed(5)
    const cornerKeys = triangles.map(t => t.vertices.map(key))
    const edgeMap = new Map()
    cornerKeys.forEach((keys, i) => {
      for (let e = 0; e < 3; e++) {
        const a = keys[e]
        const b = keys[(e + 1) % 3]
        const k = a < b ? a + '|' + b : b + '|' + a
        let list = edgeMap.get(k)
        if (!list) { list = []; edgeMap.set(k, list) }
        list.push(i)
      }
    })
    const neighbours = i => {
      const keys = cornerKeys[i]
      const out = []
      for (let e = 0; e < 3; e++) {
        const a = keys[e]
        const b = keys[(e + 1) % 3]
        const k = a < b ? a + '|' + b : b + '|' + a
        for (const j of edgeMap.get(k) || []) if (j !== i) out.push(j)
      }
      return out
    }

    // Majority smoothing (hysteresis: a triangle only switches when its
    // neighbours clearly outvote its own paint).
    for (let pass = 0; pass < passes; pass++) {
      const next = triangles.map(t => t.material)
      for (let i = 0; i < triangles.length; i++) {
        const counts = {}
        for (const j of neighbours(i)) {
          const m = triangles[j].material
          counts[m] = (counts[m] || 0) + 1
        }
        let best = triangles[i].material
        let bestCount = counts[best] || 0
        for (const m in counts) if (counts[m] > bestCount) { bestCount = counts[m]; best = m }
        next[i] = best
      }
      triangles.forEach((t, i) => { t.material = next[i] })
    }

    // Merge tiny islands into their dominant neighbour material.
    const visited = new Uint8Array(triangles.length)
    for (let start = 0; start < triangles.length; start++) {
      if (visited[start]) continue
      const material = triangles[start].material
      const component = []
      const stack = [start]
      visited[start] = 1
      while (stack.length) {
        const i = stack.pop()
        component.push(i)
        for (const j of neighbours(i)) {
          if (!visited[j] && triangles[j].material === material) { visited[j] = 1; stack.push(j) }
        }
      }
      if (component.length >= minIsland) continue

      const counts = {}
      for (const i of component) {
        for (const j of neighbours(i)) {
          if (triangles[j].material === material) continue
          counts[triangles[j].material] = (counts[triangles[j].material] || 0) + 1
        }
      }
      const best = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0]
      if (best) for (const i of component) triangles[i].material = best
    }
  }

  // Assign every triangle to the closest paint of its mesh (by color); fall
  // back to the surface family, then to the baked physical atlas stats.
  const width = canvas.width
  const height = canvas.height
  for (const t of triangles) {
    if (/^eye/.test(t.meshName)) { t.material = addMaterial('eyes', familyPbr('eyes')); continue }
    if (/^teeth/.test(t.meshName)) { t.material = addMaterial('teeth', familyPbr('teeth')); continue }

    const entries = entriesFor(t.meshName)
    if (entries.length && t.uvs) {
      const u = (t.uvs[0][0] + t.uvs[1][0] + t.uvs[2][0]) / 3
      const v = (t.uvs[0][1] + t.uvs[1][1] + t.uvs[2][1]) / 3
      const x = Math.min(width - 1, Math.max(0, Math.floor(u * width)))
      const y = Math.min(height - 1, Math.max(0, Math.floor(v * height)))
      const o = (y * width + x) * 4
      const color = [colorPixels[o] / 255, colorPixels[o + 1] / 255, colorPixels[o + 2] / 255]

      // Metalness at the same texel, to keep metal paints off non-metal
      // surfaces (e.g. leather straps) and vice versa.
      let metalness = null
      if (physicalPixels) {
        const px = Math.min(pw - 1, Math.max(0, Math.floor(u * pw)))
        const py = Math.min(ph - 1, Math.max(0, Math.floor(v * ph)))
        metalness = physicalPixels[(py * pw + px) * 4 + 1] / 255
      }

      let best = null
      let bestDistance = Infinity
      for (const entry of entries) {
        for (const stop of entry.stops) {
          let d = colorDistance(color, stop)
          if (metalness !== null) d += Math.abs(metalness - entry.metallic) * 0.4
          if (d < bestDistance) { bestDistance = d; best = entry }
        }
      }
      if (best) { t.material = addMaterial(best.name, best); continue }
    }

    const s = partStats.get(t.meshName)
    const meanMetal = s && s.n ? s.metal / s.n / 255 : 0
    const meanRough = s && s.n ? s.rough / s.n / 255 : 1
    const family = meanMetal >= 0.6 ? 'metal' : meanRough >= 0.75 ? 'cloth' : 'plastic'
    t.material = addMaterial(family, familyPbr(family))
  }

  cleanMaterials()

  // Neutralize the albedo of metal surfaces: HeroForge bakes a dark, tinted
  // color there, and a metal's base color tints its reflections - which made
  // the armor look green instead of silver. Lift those texels to light grey.
  // Parts that are mostly metal are neutralized completely: the edges of
  // armor plates often get assigned a neighbouring fabric paint.
  const partCount = new Map()
  const partMetal = new Map()
  for (const t of triangles) {
    partCount.set(t.meshName, (partCount.get(t.meshName) || 0) + 1)
    const meta = materialsMeta.get(t.material)
    if (meta && meta.isMetal) partMetal.set(t.meshName, (partMetal.get(t.meshName) || 0) + 1)
  }
  const metalParts = new Set()
  for (const [meshName, count] of partCount) {
    if ((partMetal.get(meshName) || 0) / count > 0.5) metalParts.add(meshName)
  }

  const atlasCtx = canvas.getContext('2d')
  const atlasImage = atlasCtx.getImageData(0, 0, canvas.width, canvas.height)
  const atlasData = atlasImage.data
  for (const t of triangles) {
    const meta = materialsMeta.get(t.material)
    if (!t.uvs || !(metalParts.has(t.meshName) || (meta && meta.isMetal))) continue
    const p = t.uvs.map(uv => [uv[0] * canvas.width, uv[1] * canvas.height])
    const minX = Math.max(0, Math.floor(Math.min(p[0][0], p[1][0], p[2][0])))
    const maxX = Math.min(canvas.width - 1, Math.ceil(Math.max(p[0][0], p[1][0], p[2][0])))
    const minY = Math.max(0, Math.floor(Math.min(p[0][1], p[1][1], p[2][1])))
    const maxY = Math.min(canvas.height - 1, Math.ceil(Math.max(p[0][1], p[1][1], p[2][1])))
    const d = (p[1][0] - p[0][0]) * (p[2][1] - p[0][1]) - (p[2][0] - p[0][0]) * (p[1][1] - p[0][1])
    if (Math.abs(d) < 1e-9) continue
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const w0 = ((p[1][0] - x) * (p[2][1] - y) - (p[2][0] - x) * (p[1][1] - y)) / d
        const w1 = ((p[2][0] - x) * (p[0][1] - y) - (p[0][0] - x) * (p[2][1] - y)) / d
        const w2 = 1 - w0 - w1
        if (w0 < -0.002 || w1 < -0.002 || w2 < -0.002) continue
        const o = (y * canvas.width + x) * 4
        const r = atlasData[o]
        const g = atlasData[o + 1]
        const b = atlasData[o + 2]
        // Only neutralize teal/green/blue tints - warm metals (bronze, gold)
        // should keep their hue.
        const max = Math.max(r, g, b)
        const delta = max - Math.min(r, g, b)
        let hue = 0
        if (delta > 0) {
          if (max === r) hue = 60 * (((g - b) / delta) % 6)
          else if (max === g) hue = 60 * ((b - r) / delta + 2)
          else hue = 60 * ((r - g) / delta + 4)
        }
        if (hue < 0) hue += 360
        if (!(delta / (max || 1) > 0.15 && hue >= 90 && hue <= 270)) continue

        const l = 0.2126 * r + 0.7152 * g + 0.0722 * b
        const grey = Math.min(255, 130 + l * 0.4)
        atlasData[o] = grey
        atlasData[o + 1] = grey
        atlasData[o + 2] = grey
      }
    }
  }
  atlasCtx.putImageData(atlasImage, 0, 0)
  const colorImage = canvas.toDataURL('image/png')

  const materials = [...materialsMeta.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([name, pbr]) => ({ name, image: colorImage, metallic: pbr.metallic, roughness: pbr.roughness, clearcoat: pbr.clearcoat }))
  console.log(`[Herosaver] materials: ${materials.map(m => m.name).join(', ')}`)

  saveAs(new Blob([exportGLBFromTriangles(triangles, { materials, name: 'herosaver' })], { type: 'model/gltf-binary' }), `${base}_families.glb`)
}

// Debug: dump every part's material options (the paint/material definitions
// as the app sees them) to JSON, so they can be inspected offline.
window.saveMaterialProbe = () => {
  // Fresh cycle tracking per value, so shared objects aren't hidden as
  // "[circular]" just because an earlier row already visited them.
  const safeStringify = value => {
    const seen = new WeakSet()
    return JSON.stringify(value, (key, v) => {
      if (typeof v === 'function') return '[function]'
      if (v && typeof v === 'object') {
        if (seen.has(v)) return '[circular]'
        seen.add(v)
        if (v.isTexture) return '[texture ' + v.type + ']'
        if (v.isColor) return '#' + v.getHexString()
        if (v instanceof Map) return Object.fromEntries(v)
        if (v instanceof Set) return [...v]
      }
      return v
    }, 2)
  }

  const rows = []
  character.traverse(mesh => {
    const m = mesh.material
    if (!m) return
    let options = null
    try { options = m.options } catch (e) { options = null }
    rows.push({
      mesh: mesh.name || '',
      type: m.type,
      shader: m.shaderInfo && m.shaderInfo.shaderName,
      defines: m.defines,
      options: options === null ? null : safeStringify(options)
    })
  })

  saveAs(new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json;charset=utf-8' }), `${getFileBase()}_probe.json`)
}

// pulls the colorBake atlases from the webgl renderer
// Each atlas is drawn to a canvas and saved as a PNG.
window.saveTextures = () => {
  const seen = new Set()

  const saveTarget = (name, target) => {
    if (!target || !target.texture || seen.has(target.texture.uuid)) return
    seen.add(target.texture.uuid)
    const canvas = readTargetToCanvas(target)
    // Match the exported look: the eye iris/sclera is generated, not stored.
    if (name === 'colorAtlas') bakeEyes(canvas)
    saveCanvasPNG(canvas, `${getName()}_${name}.png`)
  }

  const bake = getColorBake()
  if (!bake || !bake.targetsRGBA) return

  saveTarget(
    'colorAtlas',
    bake.targetsRGBA.color
  )

 /* Doesn't seem to produce emissive atlas even when character has glowing textures

 saveTarget(
    'emissiveAtlas',
    bake.targetsRGBA.emissive
  )
  */
}
