/* global Blob */

import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js'
import { saveAs } from 'file-saver'
import { character, getName, process } from './utils'
import { removeCubeTriangles, removeCubeFromSTL } from './cube-remover'
import { exportGLBFromTriangles } from './glb-exporter'
import { bakeEyesIntoAtlas } from './eye-baker'
import { parseAtlasLayout, compositeDecalPixels } from './decal-compositor'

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
  const bake = getColorBake()
  const keys = bake && bake.atlasBaker && bake.atlasBaker.atlasLayoutKeys && bake.atlasBaker.atlasLayoutKeys.color
  return parseAtlasLayout(keys)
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
  let degenerate = 0
  const pushTriangle = (part, meshName, a, b, c, uva, uvb, uvc) => {
    // Drop degenerate triangles (zero area: repeated/collapsed corners).
    // Skinning or subdivision glitches can collapse a whole part onto a
    // point; those faces are invisible but arrive in Blender as thousands
    // of zero-area faces with zero-length edges that break selection,
    // shading and mesh cleanup.
    const ux = b[0] - a[0]; const uy = b[1] - a[1]; const uz = b[2] - a[2]
    const vx = c[0] - a[0]; const vy = c[1] - a[1]; const vz = c[2] - a[2]
    const cx = uy * vz - uz * vy
    const cy = uz * vx - ux * vz
    const cz = ux * vy - uy * vx
    if (cx * cx + cy * cy + cz * cz < 1e-12) { degenerate++; return }
    const triangle = { part, meshName, vertices: [a, b, c], normal: faceNormal(a, b, c), cross: [cx, cy, cz] }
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
  if (degenerate) {
    console.warn(`[Herosaver] dropped ${degenerate} degenerate triangle(s)`)
  }

  // Smooth per-corner normals: area-weighted average of the face normals
  // around each vertex position (within the same part), limited to faces
  // within ~40 degrees so creases (knuckles, eyelids, lips, nose) stay
  // sharp - a wider cone inflates extremities into sausage shapes. The triangulated soup
  // otherwise loses the source vertex normals (they are stale after the
  // skin bake), and flat face normals make the model render as coarse
  // facets in Blender even where the geometry is dense.
  const posKey = v => v[0].toFixed(4) + ',' + v[1].toFixed(4) + ',' + v[2].toFixed(4)
  const incident = new Map()
  triangles.forEach((t, ti) => {
    for (const v of t.vertices) {
      const k = t.meshName + '|' + posKey(v)
      let list = incident.get(k)
      if (!list) { list = []; incident.set(k, list) }
      list.push(ti)
    }
  })
  for (const t of triangles) {
    t.normals = t.vertices.map(v => {
      const list = incident.get(t.meshName + '|' + posKey(v)) || []
      let nx = 0; let ny = 0; let nz = 0
      for (const ti of list) {
        const o = triangles[ti]
        if (o.normal[0] * t.normal[0] + o.normal[1] * t.normal[1] + o.normal[2] * t.normal[2] <= 0.766) continue
        nx += o.cross[0]; ny += o.cross[1]; nz += o.cross[2]
      }
      const len = Math.hypot(nx, ny, nz)
      return len > 0 ? [nx / len, ny / len, nz / len] : t.normal
    })
    delete t.cross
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
  metal: { metallic: 1, roughness: 0.25, clearcoat: 0 },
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

// Surfaces that are actually see-through in HeroForge: every paint with a real
// alpha below 1 belongs to one of these (gems, potions/stained glass, flames).
// Other paints carry alpha values for the preview renderer but are drawn
// opaque - keeping their alpha would make glowing parts invisible, because
// glTF/Blender multiply the emissive by the fragment alpha.
const TRANSPARENT_SURFACES = new Set(['gem', 'glass', 'flame'])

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

// Atlas targets are only re-rendered when HeroForge marks them dirty - reading
// them at export time can return a stale (white) emissive atlas. Force a bake
// and let the render loop run a moment before the pixels are read.
// Polls a few 64x64 tiles of a render target and returns true once they are
// no longer uniformly white (the stale clear color).
const targetHasData = target => {
  try {
    const renderer = window.CK.renderManager.renderer
    const w = target.width
    const h = target.height
    const size = 64
    const px = new Uint8Array(size * size * 4)
    const spots = [[0, 0], [w - size, 0], [0, h - size], [w - size, h - size], [w / 2 - size / 2, h / 2 - size / 2]]
    for (const [x, y] of spots) {
      renderer.readRenderTargetPixels(target, x, y, size, size, px)
      let min = 255
      for (let i = 0; i < px.length; i += 4) {
        const l = Math.max(px[i], px[i + 1], px[i + 2])
        if (l < min) min = l
      }
      if (min < 250) return true
    }
  } catch (err) {
    console.warn('[Herosaver] atlas probe failed:', err)
    return true
  }
  return false
}

const refreshAtlases = async () => {
  const bake = getColorBake()
  const display = bake && (bake.display || (bake.atlasBaker && bake.atlasBaker.display))
  const emissiveTarget = bake && bake.targetsRGBA && bake.targetsRGBA.emissive
  try {
    // Only the emissive needs a forced rebake - it is the target that goes
    // stale (the color atlas is kept current by the viewer). A full
    // requestRefresh() rebakes 13 targets and takes far too long.
    if (display && display.requestRefreshEmissive) display.requestRefreshEmissive()
  } catch (err) {
    console.warn('[Herosaver] atlas refresh failed:', err)
  }
  console.log('[Herosaver] waiting for the emissive bake')
  await new Promise(resolve => requestAnimationFrame(resolve))
  // Wait for HeroForge's own bake state: the display clears each target's
  // needsRefresh entry when its bake pass is done. The pixel probe afterwards
  // is a fallback in case the flag lies; the deadline only prevents a hang.
  const deadline = Date.now() + 8000
  const pending = () => bake && bake.needsRefresh && bake.needsRefresh.emissive
  while (pending() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  while (emissiveTarget && emissiveTarget.texture && !targetHasData(emissiveTarget) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  await new Promise(resolve => requestAnimationFrame(resolve))
}

// HeroForge decals (tattoos, the glowing corruption overlay, ...) are not in
// the baked atlases: each part's decal layers are rendered into their own
// <part>_<type> target in the part's local UV square. Composite those targets
// into an atlas canvas using the part rectangles - this is what brings the
// decals over to Blender. Returns the number of parts composited.
const compositePartDecals = (type, canvas, layout, additive = false) => {
  const bake = getColorBake()
  const targets = bake && bake.liveTextures && bake.liveTextures.partDecalTargets
  const renderer = window.CK.renderManager && window.CK.renderManager.renderer
  const suffix = '_' + type
  const entries = targets instanceof Map ? [...targets.entries()] : Object.entries(targets || {})
  const matching = entries.filter(([key]) => key.endsWith(suffix))
  if (!renderer) {
    if (matching.length) console.warn(`[Herosaver] ${type} decal targets found, but the WebGL renderer is unavailable`)
    return { discovered: matching.length, matched: 0, unmatched: [], invalid: [], drawn: 0, changedPixels: 0, parts: 0 }
  }
  const ctx = canvas.getContext('2d')
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const readable = []
  for (const [key, value] of matching) {
    const partTargets = Array.isArray(value) ? value : [value]
    for (const target of partTargets) {
      if (!target || !target.texture || !target.width || !target.height) {
        readable.push({ key, pixels: null, width: target && target.width, height: target && target.height })
        continue
      }
      const pixels = new Uint8Array(target.width * target.height * 4)
      try {
        renderer.readRenderTargetPixels(target, 0, 0, target.width, target.height, pixels)
        readable.push({ key, width: target.width, height: target.height, pixels })
      } catch (err) {
        readable.push({ key, width: target.width, height: target.height, pixels: null })
        console.warn('[Herosaver] decal target not readable:', key, err)
      }
    }
  }
  const result = compositeDecalPixels({ data: image.data, width: canvas.width, height: canvas.height, targets: readable, rects: layout.rects, additive })
  result.discovered = matching.length
  if (result.changedPixels) ctx.putImageData(image, 0, 0)
  console.log(`[Herosaver] ${type} decal targets: discovered=${matching.length}, matched=${result.matched}, unmatched=${result.unmatched.length}, decals drawn=${result.drawn}, canvas=${canvas.width}x${canvas.height}, changed pixels=${result.changedPixels}`)
  if (result.unmatched.length) console.warn(`[Herosaver] unmatched ${type} decal targets:`, result.unmatched)
  if (result.invalid.length) console.warn(`[Herosaver] missing or invalid ${type} decal image data:`, result.invalid)
  if (!matching.length) console.info(`[Herosaver] no ${type} decal targets were present`)
  if (matching.length && !result.matched) console.warn(`[Herosaver] no ${type} decal targets matched atlas rectangles`)
  return result
}

// export character as GLB split into one material per HeroForge paint (named
// after the paint, e.g. "Autumn Spirit"), each with the shared color atlas and
// the paint's own metallic/roughness values. Parts without paint entries fall
// back to their surface family or the baked physical atlas.
window.saveGlbByFamily = async (subdivisions, offsetStrength = 0.1) => {
  const base = getFileBase()
  await refreshAtlases()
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
    const sheen = avg(def.sheen)
    // Alpha: the runtime shader carries an [low, mid, high] array, while the
    // raw catalog (options.json) uses alpha_low/mid/high. 1 = opaque; gems,
    // glass and flames are the paints that come out translucent.
    const alphaValues = Array.isArray(def.alpha)
      ? def.alpha
      : [def.alpha_low, def.alpha_mid, def.alpha_high].filter(v => typeof v === 'number')
    const alpha = alphaValues.length ? alphaValues.reduce((s, v) => s + v, 0) / alphaValues.length : null

    const stops = (def.gradientHSV || [])
      .filter(stop => Array.isArray(stop) && stop.length >= 3)
      .map(([h, s, v]) => hsvToRgb(h, s, v))

    // Emissive glow. HeroForge only uses the stored emissive stops for
    // "complex" emissive paints; simple paints glow with their own paint color
    // scaled by simpleEmissive (that is why glowing paints read green in the
    // app even when their stored emissive stops are pale). `emissive` stops are
    // 0..255, `emissiveHSV` stops are 0..1; white stops are "no glow" markers.
    const isWhite = s => s[0] > 242 && s[1] > 242 && s[2] > 242
    const emissive = (() => {
      const simple = typeof def.simpleEmissive === 'number' ? def.simpleEmissive : null
      if (!def.complexEmissive && simple !== null) {
        if (simple <= 0.02 || !stops.length) return null
        const mid = stops[Math.min(1, stops.length - 1)]
        const rgb = mid.map(c => c * simple)
        return Math.max(...rgb) > 0.25 ? rgb : null
      }
      let raw = null
      if (Array.isArray(def.emissive)) {
        raw = def.emissive.filter(s => Array.isArray(s) && s.length >= 3 && !isWhite(s))
        if (raw.length) {
          const sum = raw.reduce((acc, s) => [acc[0] + s[0], acc[1] + s[1], acc[2] + s[2]], [0, 0, 0])
          const rgb = sum.map(x => x / raw.length / 255)
          return Math.max(...rgb) > 0.25 ? rgb : null
        }
      }
      if (Array.isArray(def.emissiveHSV)) {
        raw = def.emissiveHSV
          .filter(s => Array.isArray(s) && s.length >= 3)
          .map(([h, s, v]) => hsvToRgb(h, s, v))
          .filter(s => !isWhite(s))
        if (raw.length) {
          const sum = raw.reduce((acc, s) => [acc[0] + s[0], acc[1] + s[1], acc[2] + s[2]], [0, 0, 0])
          const rgb = sum.map(x => x / raw.length)
          return Math.max(...rgb) > 0.25 ? rgb : null
        }
      }
      return null
    })()
    // Metal/gem/glass are forced to at least their family metallic value with
    // the family roughness as a ceiling: HeroForge's paint averages come out
    // satin otherwise, which reads as cloth instead of metal.
    return {
      name,
      isMetal: surface === 'metal',
      surface,
      metallic: metal === null ? fallback.metallic : metal,
      roughness: rough === null ? fallback.roughness : rough,
      clearcoat: fallback.clearcoat,
      sheen: sheen === null ? 0 : sheen,
      alpha: alpha !== null && alpha < 0.999 && (TRANSPARENT_SURFACES.has(surface) || (def && def.translucent)) ? alpha : 1,
      emissive,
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

      let best = null
      let bestDistance = Infinity
      for (const entry of entries) {
        for (const stop of entry.stops) {
          const d = colorDistance(color, stop)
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

  // Decal overlay on the color atlas (tattoos, patterns, ...).
  const atlasLayout = getAtlasLayout()
  const colorDecals = compositePartDecals('color', canvas, atlasLayout)
  console.log(`[Herosaver] composited color decals for ${colorDecals.parts} part(s)`)

  const colorImage = canvas.toDataURL('image/png')

  // Emissive glow mask (same atlas layout). It is often empty (cleared white),
  // so it is only used when it actually contains non-uniform data - and
  // near-white texels are treated as "no glow" in that case.
  let emissiveImage = null
  let emissiveBaseCanvas = null
  {
    const bake = getColorBake()
    const emissiveTarget = bake && bake.targetsRGBA && bake.targetsRGBA.emissive
    if (emissiveTarget && emissiveTarget.texture) {
      try {
        const emissive = readTargetToCanvas(emissiveTarget)
        const emissiveCtx = emissive.getContext('2d')
        const image = emissiveCtx.getImageData(0, 0, emissive.width, emissive.height)
        const data = image.data
        let white = 0
        let samples = 0
        let min = 255
        let max = 0
        // Every pixel: a small decal glow must not be missed by sampling.
        for (let i = 0; i < data.length; i += 4) {
          const l = Math.max(data[i], data[i + 1], data[i + 2])
          if (l < min) min = l
          if (l > max) max = l
          if (data[i] > 250 && data[i + 1] > 250 && data[i + 2] > 250) white++
          samples++
        }
        // White is HeroForge's empty emissive background. Preserve all other
        // atlas pixels so decal addition cannot erase baked emissive details.
        if (white / samples >= 0.3) {
          for (let i = 0; i < data.length; i += 4) {
            if (data[i] > 250 && data[i + 1] > 250 && data[i + 2] > 250) { data[i] = 0; data[i + 1] = 0; data[i + 2] = 0 }
          }
          emissiveCtx.putImageData(image, 0, 0)
        }
        emissiveBaseCanvas = emissive
        if (max - min > 16) emissiveImage = emissive.toDataURL('image/png')
      } catch (err) {
        console.warn('[Herosaver] emissive atlas not readable:', err)
      }
    }

    // Decal glow (the corruption overlay): the per-part emissive decal
    // targets carry it, not the atlas.
    const decalEmissive = document.createElement('canvas')
    decalEmissive.width = canvas.width
    decalEmissive.height = canvas.height
    const decalCtx = decalEmissive.getContext('2d')
    decalCtx.fillStyle = 'black'
    decalCtx.fillRect(0, 0, decalEmissive.width, decalEmissive.height)
    if (emissiveBaseCanvas) decalCtx.drawImage(emissiveBaseCanvas, 0, 0)
    const emissiveDecals = compositePartDecals('emissive', decalEmissive, atlasLayout, true)
    console.log(`[Herosaver] composited emissive decals for ${emissiveDecals.parts} part(s)`)
    if (emissiveDecals.changedPixels || emissiveBaseCanvas) {
      emissiveImage = decalEmissive.toDataURL('image/png')
    }
  }

  // Ambient-occlusion atlas: HeroForge's AO pass renders in the same atlas UV
  // space as the color atlas, so it ships as glTF's occlusionTexture. The
  // target packs R = ambient AO, G = sun occlusion, B/A = point-light shadow
  // data; glTF only reads R, so of R/G the channel with more contrast is moved
  // into R (if the packing ever changes, the useful one still wins).
  let occlusionImage = null
  {
    const bake = getColorBake()
    const display = bake && (bake.display || (bake.atlasBaker && bake.atlasBaker.display))
    const target = display && display.occlusion && display.occlusion.finalTarget
    if (target && target.texture && target.width) {
      try {
        const canvas = readTargetToCanvas(target)
        const ctx = canvas.getContext('2d')
        const image = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const data = image.data
        const range = [0, 1].map(ch => {
          let min = 255
          let max = 0
          for (let i = ch; i < data.length; i += 4 * 97) {
            const v = data[i]
            if (v < min) min = v
            if (v > max) max = v
          }
          return max - min
        })
        const channel = range[1] > range[0] ? 1 : 0
        if (range[channel] > 16) {
          for (let i = 0; i < data.length; i += 4) {
            data[i] = data[i + channel]
            data[i + 1] = 255
            data[i + 2] = 255
            data[i + 3] = 255
          }
          ctx.putImageData(image, 0, 0)
          occlusionImage = canvas.toDataURL('image/png')
        }
      } catch (e) {
        console.warn('[Herosaver] occlusion atlas not readable:', e)
      }
    }
  }

  // Mean baked metalness per material: the physical atlas is the ground truth
  // for whether a paint really came out metal, so the metal response is only
  // pushed where it agrees. Without this, satin paints turn into chrome and
  // the whole model looks shiny.
  const materialStats = new Map()
  if (physicalPixels) {
    for (const t of triangles) {
      if (!t.uvs) continue
      const u = (t.uvs[0][0] + t.uvs[1][0] + t.uvs[2][0]) / 3
      const v = (t.uvs[0][1] + t.uvs[1][1] + t.uvs[2][1]) / 3
      const x = Math.min(pw - 1, Math.max(0, Math.floor(u * pw)))
      const y = Math.min(ph - 1, Math.max(0, Math.floor(v * ph)))
      const o = (y * pw + x) * 4
      let s = materialStats.get(t.material)
      if (!s) { s = { metal: 0, n: 0 }; materialStats.set(t.material, s) }
      s.metal += physicalPixels[o + 1]
      s.n++
    }
  }

  const materials = [...materialsMeta.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([name, pbr]) => {
      const s = materialStats.get(name)
      const meanMetal = s && s.n ? s.metal / s.n / 255 : 0
      const isMetalResponse = meanMetal >= 0.4
      return {
        name,
        image: colorImage,
        metallic: isMetalResponse ? Math.max(pbr.metallic, 0.8) : Math.min(pbr.metallic, 0.2),
        roughness: isMetalResponse ? Math.min(pbr.roughness, 0.35) : Math.max(pbr.roughness, 0.5),
        clearcoat: pbr.clearcoat,
        sheenFactor: pbr.sheen,
        alpha: pbr.alpha,
        occlusion: occlusionImage || undefined,
        // Consumed by the Blender add-on (glTF extras become material custom
        // properties on import): surface family, alpha and glow strength.
        extras: {
          hfSurface: pbr.surface || undefined,
          hfAlpha: pbr.alpha !== undefined && pbr.alpha < 0.999 ? +pbr.alpha.toFixed(3) : undefined,
          hfEmissiveStrength: emissiveImage || pbr.emissive ? 2.5 : undefined
        },
        // The glow mask is white where a part glows, so it must be tinted by
        // the paint's emissive color - HeroForge multiplies mask by range too.
        emissive: emissiveImage ? (pbr.emissive && pbr.emissive.some(value => value > 0.001) ? pbr.emissive : [1, 1, 1]) : pbr.emissive,
        emissiveMap: emissiveImage,
        // Single glow boost, applied here (KHR emissive strength). The
        // Blender add-on multiplies on top of this, so 4 here x 4 there
        // used to stack to a 16x blowout; 2.5 here x ~1.25 there is enough
        // to pass the bloom threshold without washing out the part.
        emissiveStrength: emissiveImage || pbr.emissive ? 2.5 : undefined
      }
    })
  console.log(`[Herosaver] materials: ${materials.map(m => m.name).join(', ')}`)

  saveAs(new Blob([exportGLBFromTriangles(triangles, { materials, name: 'herosaver' })], { type: 'model/gltf-binary' }), `${base}_families.glb`)
}

// pulls the colorBake atlases from the webgl renderer
// Each atlas is drawn to a canvas and saved as a PNG.
window.saveTextures = async () => {
  await refreshAtlases()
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
  saveTarget(
    'emissiveAtlas',
    bake.targetsRGBA.emissive
  )

  // AO pass target (R = ambient AO, G = sun occlusion) - inspect it when the
  // exported occlusion texture looks wrong.
  const display = bake.display || (bake.atlasBaker && bake.atlasBaker.display)
  const occlusionTarget = display && display.occlusion && display.occlusion.finalTarget
  if (occlusionTarget && occlusionTarget.texture && occlusionTarget.width) {
    saveTarget('occlusionAtlas', occlusionTarget)
  }
}
