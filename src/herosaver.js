/* global Blob */

import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js'
import { saveAs } from 'file-saver'
import { character, getName, process, bakeDirectGeometry, refreshCharacter } from './utils'
import { removeCubeFromSTL } from './cube-remover'
import { exportDirectGLB } from './glb-exporter'
import { bakeEyesIntoAtlas } from './eye-baker'
import { parseAtlasLayout, compositeDecalPixels } from './decal-compositor'

// Marker so the console can tell which bundle is actually running
// (GitHub's raw cache can serve a stale bundle for a few minutes).
window.HEROSAVER_BUILD = 'direct-1'

// Export the character to a binary STL ArrayBuffer (the common starting point
// for the STL/OBJ exports and the cube removal that both share).
const exportSTLBuffer = subdivisions => {
  refreshCharacter()
  if (!character) throw new Error('[Herosaver] CK.character not ready yet - open the character editor and retry')
  const group = process(character, subdivisions, !!character.data.mirroredPose)
  const view = new STLExporter().parse(group, { binary: true })
  // STLExporter binary mode returns a DataView; normalize to a plain ArrayBuffer.
  return view.buffer
    ? view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength)
    : view
}

// export full scene as JSON (for debugging)
window.saveJson = () => { refreshCharacter(); return saveAs(new Blob([JSON.stringify(window.CK.data.getJson())], { type: 'application/json;charset=utf-8' }), `${getName()}.json`) }

// Debug: validate the corrected bakeSkinnedVertex formula against the live shader.
// Call debugSkin() in DevTools after loading herosaver.js to verify skinning output.
window.debugSkin = () => {
  refreshCharacter()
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
  refreshCharacter()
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

// Like readTargetToCanvas but forces alpha opaque BEFORE putImageData.
// Canvas2D backing stores are premultiplied: texels with alpha~0 (the
// emissive/physical bake targets have alpha=0 on most of the atlas) lose
// their RGB entirely on a canvas round-trip — verified via bridge probe
// (emissive via canvas reads back all-zero). Forcing alpha=255 preserves
// the data channels exactly. Use for physical/emissive/occlusion targets.
const readTargetToCanvasOpaque = target => {
  const renderer = window.CK.renderManager.renderer
  const w = target.width
  const h = target.height

  const pixels = new Uint8Array(w * h * 4)
  renderer.readRenderTargetPixels(target, 0, 0, w, h, pixels)
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255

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
const decalTargetOf = v => {
  if (!v) return null
  if (v.texture && v.width && v.height) return v
  if (v.target && v.target.texture) return v.target
  return null
}

const normalizeDecalContainer = (container, type, out = [], prefixPart = null) => {
  const entries = container instanceof Map
    ? [...container.entries()]
    : (Array.isArray(container) || container instanceof Set)
      ? [...container].map((t, idx) => [t && (t.key || t.name || t.part) || String(idx), t])
      : (container && typeof container === 'object' ? Object.entries(container) : [])
  const esc = type.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  for (const [rawKey, value] of entries) {
    if (value && typeof value === 'object' && !value.texture && !value.width) {
      const hit = value[type] || value[type + 'Target']
      if (hit) {
        const t = decalTargetOf(hit)
        if (t) out.push({ key: `${rawKey}_${type}`, target: t })
        continue
      }
      normalizeDecalContainer(value, type, out, rawKey)
      continue
    }
    const k = String(rawKey)
    let part = null
    const suf = new RegExp(`^(.*?)${esc}$`, 'i').exec(k)
    if (suf) part = /[_\-.:/]$/.test(suf[1]) ? suf[1].slice(0, -1) : suf[1]
    if (!part) {
      const pre = new RegExp(`^${esc}[_\-.:/](.*)$`, 'i').exec(k)
      if (pre) part = pre[1]
    }
    if (!part) part = prefixPart || rawKey
    for (const v of (Array.isArray(value) ? value : [value])) {
      const t = decalTargetOf(v)
      if (t) out.push({ key: `${part}_${type}`, target: t })
    }
  }
  return out
}

// HeroForge's live decal targets are not at a documented path (the single
// assumed bake.liveTextures.partDecalTargets logs discovered=0 on the
// current build). Probe every plausible container, log what each holds,
// and normalize whatever is found into canonical '<part>_<type>' entries.
const findPartDecalTargets = type => {
  const bake = getColorBake()
  const display = bake && (bake.display || (bake.atlasBaker && bake.atlasBaker.display))
  const holder = window.CK && window.CK.scene && window.CK.scene.children[0] &&
    window.CK.scene.children[0].children[3] &&
    window.CK.scene.children[0].children[3]._partLightGroup &&
    window.CK.scene.children[0].children[3]._partLightGroup.parent
  const candidates = [
    ['bake.liveTextures.partDecalTargets', bake && bake.liveTextures && bake.liveTextures.partDecalTargets],
    ['bake.display.liveTextures.partDecalTargets', display && display.liveTextures && display.liveTextures.partDecalTargets],
    ['bake.atlasBaker.display.liveTextures.partDecalTargets', bake && bake.atlasBaker && bake.atlasBaker.display && bake.atlasBaker.display.liveTextures && bake.atlasBaker.display.liveTextures.partDecalTargets],
    ['bake.atlasBaker.liveTextures.partDecalTargets', bake && bake.atlasBaker && bake.atlasBaker.liveTextures && bake.atlasBaker.liveTextures.partDecalTargets],
    ['bake.display.partDecalTargets', display && display.partDecalTargets],
    ['bake.partDecalTargets', bake && bake.partDecalTargets],
    ['bake.decalTargets', bake && bake.decalTargets],
    ['holder.liveTextures.partDecalTargets', holder && holder.liveTextures && holder.liveTextures.partDecalTargets],
    ['bake.liveTextures.decalTargets', bake && bake.liveTextures && bake.liveTextures.decalTargets],
    ['CK.renderManager.liveTextures.partDecalTargets', window.CK && window.CK.renderManager && window.CK.renderManager.liveTextures && window.CK.renderManager.liveTextures.partDecalTargets]
  ]
  let found = []
  for (const [label, container] of candidates) {
    if (container === undefined || container === null) continue
    const size = container instanceof Map || container instanceof Set ? container.size
      : Array.isArray(container) ? container.length
      : (typeof container === 'object' ? Object.keys(container).length : 0)
    const hits = normalizeDecalContainer(container, type)
    const sampleKeys = container instanceof Map ? [...container.keys()].slice(0, 8).map(String)
      : Array.isArray(container) || container instanceof Set ? [...container].slice(0, 8).map(t => String(t && (t.key || t.name || t.part) || '?'))
      : Object.keys(container).slice(0, 8)
    console.log(`[Herosaver] decal probe ${type}: ${label} present size=${size} keys=[${sampleKeys.join(', ')}] matched=${hits.length}`)
    if (hits.length && !found.length) found = hits
  }
  return found
}

// Capture live decal target pixels (probe + poll + readback). Called
// BEFORE refreshAtlases() in prepareAtlases: the forced rebake may clear
// or recreate the live-target container, so pixels are banked first and
// composited afterwards. Polls up to ~20 frames for lazy population.
const collectDecalCapture = async type => {
  const renderer = window.CK.renderManager && window.CK.renderManager.renderer
  let found = findPartDecalTargets(type)
  for (let attempt = 0; attempt < 20 && !found.length; attempt++) {
    await new Promise(r => requestAnimationFrame(r))
    found = findPartDecalTargets(type)
  }
  if (!found.length) {
    console.warn(`[Herosaver] no ${type} decal targets found after probing (see decal probe lines above)`)
    return []
  }
  if (!renderer) {
    console.warn(`[Herosaver] ${type} decal targets found, but the WebGL renderer is unavailable`)
    return []
  }
  const readable = []
  for (const { key, target } of found) {
    const width = target.width
    const height = target.height
    if (!width || !height) continue
    const pixels = new Uint8Array(width * height * 4)
    try {
      renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels)
      readable.push({ key, width, height, pixels })
    } catch (err) {
      console.warn(`[Herosaver] ${type} decal target not readable:`, key, err)
    }
  }
  return readable
}

const compositePartDecals = async (type, canvas, layout, additive = false, preRead = null) => {
  const readable = preRead && preRead.length ? preRead : await collectDecalCapture(type)
  const ctx = canvas.getContext('2d')
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const result = compositeDecalPixels({ data: image.data, width: canvas.width, height: canvas.height, targets: readable, rects: layout.rects, additive })
  if (result.changedPixels) ctx.putImageData(image, 0, 0)
  console.log(`[Herosaver] ${type} decal targets: discovered=${result.discovered}, matched=${result.matched}, unmatched=${result.unmatched.length}, decals drawn=${result.drawn}, canvas=${canvas.width}x${canvas.height}, changed pixels=${result.changedPixels}`)
  if (result.unmatched.length) console.warn(`[Herosaver] unmatched ${type} decal targets:`, result.unmatched)
  if (result.invalid.length) console.warn(`[Herosaver] invalid atlas fields are ignored instead of producing usable rectangles (invalid: ${result.invalid.join(', ')})`)
  if (!readable.length) console.warn(`[Herosaver] no ${type} decal targets were present (see decal probe lines above)`)
  if (readable.length && !result.matched) console.warn(`[Herosaver] no ${type} decal targets matched atlas rectangles`)
  return result
}

// A usable atlas rect is finite, positive-sized and inside [0,1]^2. A
  // stale/default uniform (e.g. [0,0,1,1]) or an out-of-range rect must not
  // silently crop the wrong atlas region, so it is treated as missing.
  const validRect = r => {
    if (!r || r.length < 4) return null
    const [ox, oy, sx, sy] = r
    if (![ox, oy, sx, sy].every(Number.isFinite)) return null
    if (!(sx > 0) || !(sy > 0)) return null
    if (ox < -1e-4 || oy < -1e-4 || ox + sx > 1 + 1e-3 || oy + sy > 1 + 1e-3) return null
    // [0,0,1,1] is the default/stale uniform for meshes that are not in
    // the atlas at all — sampling it would squeeze the whole atlas.
    if (sx > 0.999 && sy > 0.999) return null
    return [ox, oy, sx, sy]
  }

// Drop HeroForge's wrapping cube at shell level. The cube triangles live
// INSIDE a legit mesh (bodyUpper carries the cage in the same geometry),
// so mesh-level dropping deletes the whole torso/neck shell — shells are
// the connected components within each mesh (via welded vertex sharing).
// A shell is dropped only when it sits above the largest volume gap AND
// encloses the union bbox of everything kept.
const dropCubeShells = directMeshes => {
  const shells = []
  for (const dm of directMeshes) {
    const { positions, indices } = dm.baked
    const triCount = Math.floor(indices.length / 3)
    if (!triCount) continue
    // Connectivity by quantized POSITION only (like cube-remover): shells
    // whose corners carry different normals/UVs (e.g. the cube's faces)
    // must still connect into one shell.
    const posKeyOf = vi => {
      const pp = vi * 3
      return Math.round(positions[pp] * 10000) + ',' + Math.round(positions[pp + 1] * 10000) + ',' + Math.round(positions[pp + 2] * 10000)
    }
    const posTris = new Map()
    for (let t = 0; t < triCount; t++) {
      for (let c = 0; c < 3; c++) {
        const k = posKeyOf(indices[t * 3 + c])
        let arr = posTris.get(k)
        if (!arr) { arr = []; posTris.set(k, arr) }
        arr.push(t)
      }
    }
    const visited = new Uint8Array(triCount)
    for (let s = 0; s < triCount; s++) {
      if (visited[s]) continue
      const stack = [s]
      visited[s] = 1
      const tris = []
      const min = [Infinity, Infinity, Infinity]
      const max = [-Infinity, -Infinity, -Infinity]
      while (stack.length) {
        const t = stack.pop()
        tris.push(t)
        for (let c = 0; c < 3; c++) {
          const vi = indices[t * 3 + c]
          const pp = vi * 3
          for (let k = 0; k < 3; k++) {
            if (positions[pp + k] < min[k]) min[k] = positions[pp + k]
            if (positions[pp + k] > max[k]) max[k] = positions[pp + k]
          }
          for (const nb of posTris.get(posKeyOf(vi))) {
            if (!visited[nb]) { visited[nb] = 1; stack.push(nb) }
          }
        }
      }
      shells.push({ dm, tris, min, max, volume: (max[0] - min[0]) * (max[1] - min[1]) * (max[2] - min[2]) })
    }
  }

  console.log(`[Herosaver] ${directMeshes.length} mesh(es), ${shells.length} shell(s)`)

  // A cube shell encloses the union bbox of everything else and dwarfs it
  // in volume. Legit shells never enclose the whole figure, so this rule
  // cannot delete body parts the way a bare volume-gap cut could.
  const dropped = new Set()
  for (const cand of shells) {
    const restMin = [Infinity, Infinity, Infinity]
    const restMax = [-Infinity, -Infinity, -Infinity]
    for (const s of shells) {
      if (s === cand) continue
      for (let k = 0; k < 3; k++) {
        if (s.min[k] < restMin[k]) restMin[k] = s.min[k]
        if (s.max[k] > restMax[k]) restMax[k] = s.max[k]
      }
    }
    if (!Number.isFinite(restMin[0])) continue
    const restVol = (restMax[0] - restMin[0]) * (restMax[1] - restMin[1]) * (restMax[2] - restMin[2])
    const diag = Math.hypot(restMax[0] - restMin[0], restMax[1] - restMin[1], restMax[2] - restMin[2])
    const eps = Math.max(1e-6, diag * 1e-6)
    const encloses = cand.min[0] <= restMin[0] + eps && cand.min[1] <= restMin[1] + eps && cand.min[2] <= restMin[2] + eps &&
      cand.max[0] >= restMax[0] - eps && cand.max[1] >= restMax[1] - eps && cand.max[2] >= restMax[2] - eps
    if (encloses && cand.volume > 1000 * Math.max(restVol, 1e-12)) {
      dropped.add(cand)
      console.log(`[Herosaver] dropped cube shell in mesh "${cand.dm.name}" (${cand.tris.length} tris, volume ${cand.volume.toExponential(1)} vs rest ${restVol.toExponential(1)})`)
    }
  }
  if (!dropped.size) {
    console.warn('[Herosaver] no enclosing cube shell found - nothing dropped as the cube')
  } else {
    const keptIdx = new Map()
    for (const s of shells) {
      if (dropped.has(s)) continue
      let arr = keptIdx.get(s.dm)
      if (!arr) { arr = []; keptIdx.set(s.dm, arr) }
      const idx = s.dm.baked.indices
      for (const t of s.tris) arr.push(idx[t * 3], idx[t * 3 + 1], idx[t * 3 + 2])
    }
    for (const dm of directMeshes) dm.baked.indices = new Uint32Array(keptIdx.get(dm) || [])
  }
}

// Atlas crop helpers (top level: shared by both exporters). Crops are
// cached per source canvas (WeakMap) + rect + label: many parts share
// rects, and the GLB builder also dedupes identical data URIs.
const cropCache = new WeakMap()
const cropCanvas = (src, rect, label, repackPhysical = false, normalizeEmissive = false) => {
  if (!src || !rect) return null
  let perSrc = cropCache.get(src)
  if (!perSrc) { perSrc = new Map(); cropCache.set(src, perSrc) }
  const key = label + '|' + rect.join(',') + '|' + (repackPhysical ? 'repack' : '') + (normalizeEmissive ? '|norm' : '')
  if (perSrc.has(key)) return perSrc.get(key)
  const [ox, oy, sx, sy] = rect
  // Canvas rows run v=0 at the top for read-back atlases (see
  // readTargetToCanvas), so the rect's canvas y is simply oy * H.
  // Span rounding (floor/ceil) matches decal compositing spans.
  const x0 = Math.max(0, Math.min(src.width - 1, Math.floor(ox * src.width)))
  const y0 = Math.max(0, Math.min(src.height - 1, Math.floor(oy * src.height)))
  const x1 = Math.max(x0 + 1, Math.min(src.width, Math.ceil((ox + sx) * src.width)))
  const y1 = Math.max(y0 + 1, Math.min(src.height, Math.ceil((oy + sy) * src.height)))
  const out = document.createElement('canvas')
  out.width = x1 - x0
  out.height = y1 - y0
  out.getContext('2d').drawImage(src, x0, y0, out.width, out.height, 0, 0, out.width, out.height)
  if (repackPhysical) {
    // HeroForge physical packing: R = roughness, G = metalness.
    // glTF metallicRoughnessTexture wants G = roughness, B = metalness.
    // Background texels (rough=metal=0) become fully rough, not mirror.
    const ctx = out.getContext('2d')
    const image = ctx.getImageData(0, 0, out.width, out.height)
    const data = image.data
    for (let k = 0; k < data.length; k += 4) {
      const rough = data[k]
      const metal = data[k + 1]
      data[k] = 255
      data[k + 1] = rough === 0 && metal === 0 ? 255 : rough
      data[k + 2] = metal
      data[k + 3] = 255
    }
    ctx.putImageData(image, 0, 0)
  }
  if (normalizeEmissive) {
    // Emissive bake texels are dim masks (veins ~8-30/255): normalize the
    // crop's p99 to full range (capped) so glow overlays actually show.
    applyGain(out, emissiveGainFor(out, 16))
  }
  perSrc.set(key, out)
  return out
}

const cropUrlCache = new WeakMap()
const cropUrl = (src, rect, label, repackPhysical = false, normalizeEmissive = false) => {
  const el = cropCanvas(src, rect, label, repackPhysical, normalizeEmissive)
  if (!el) return null
  let perSrc = cropUrlCache.get(src)
  if (!perSrc) { perSrc = new Map(); cropUrlCache.set(src, perSrc) }
  const key = label + '|' + (rect ? rect.join(',') : 'full') + '|' + (repackPhysical ? 'repack' : '') + (normalizeEmissive ? '|norm' : '')
  if (!perSrc.has(key)) perSrc.set(key, el.toDataURL('image/png'))
  return perSrc.get(key)
}

const canvasIsBlack = el => {
  if (!el) return true
  const data = el.getContext('2d').getImageData(0, 0, el.width, el.height).data
  for (let k = 0; k < data.length; k += 4) {
    if (data[k] > 8 || data[k + 1] > 8 || data[k + 2] > 8) return false
  }
  return true
}

// Gain that lifts an emissive canvas's p99 (max-channel) to full range,
// capped. Emissive bake texels are dim masks (veins p90 ~30/255).
const emissiveGainFor = (el, cap) => {
  if (!el) return 1
  const data = el.getContext('2d').getImageData(0, 0, el.width, el.height).data
  const vals = []
  for (let k = 0; k < data.length; k += 16) vals.push(Math.max(data[k], data[k + 1], data[k + 2]))
  if (!vals.length) return 1
  vals.sort((a, b) => a - b)
  const p99 = vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.99))] || 0
  return p99 > 0 ? Math.min(cap, 255 / p99) : 1
}

const applyGain = (el, gain) => {
  if (!el || gain <= 1) return
  const ctx = el.getContext('2d')
  const image = ctx.getImageData(0, 0, el.width, el.height)
  const data = image.data
  for (let k = 0; k < data.length; k += 4) {
    data[k] = Math.min(255, data[k] * gain)
    data[k + 1] = Math.min(255, data[k + 1] * gain)
    data[k + 2] = Math.min(255, data[k + 2] * gain)
  }
  ctx.putImageData(image, 0, 0)
}

// Decode an all-black-RGB crop whose design lives in the alpha channel
// (the base disc: grey top + black Greek-key strokes encoded as alpha
// islands on transparent ground). Rebuilds it as opaque grey x alpha —
// dark disc with black pattern, matching the preview construction.
// Returns a PNG data URL, or null when alpha has no meaningful pattern.
const decodeAlphaPatternCrop = el => {
  if (!el) return null
  const ctx = el.getContext('2d')
  const image = ctx.getImageData(0, 0, el.width, el.height)
  const data = image.data
  let alphaMin = 255
  let alphaMax = 0
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < alphaMin) alphaMin = data[i]
    if (data[i] > alphaMax) alphaMax = data[i]
  }
  if (alphaMax - alphaMin < 16) return null
  const out = document.createElement('canvas')
  out.width = el.width
  out.height = el.height
  const octx = out.getContext('2d')
  const oimg = octx.createImageData(el.width, el.height)
  const od = oimg.data
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3] / 255
    od[i] = Math.round(56 * a)
    od[i + 1] = Math.round(56 * a)
    od[i + 2] = Math.round(62 * a)
    od[i + 3] = 255
  }
  octx.putImageData(oimg, 0, 0)
  return out.toDataURL('image/png')
}

// An emissive crop is usable when it contains actual glow texels: not
// all-black, and not >80% near-white (an empty/cleared emissive rect reads
// as background white — attaching it would glow the whole part white).
// Legit glow MASKS are near-white lines on black, which pass this test.
const emissiveCropUsable = el => {
  if (!el) return false
  const data = el.getContext('2d').getImageData(0, 0, el.width, el.height).data
  let white = 0
  let glow = 0
  let n = 0
  for (let k = 0; k < data.length; k += 4) {
    n++
    if (data[k] > 250 && data[k + 1] > 250 && data[k + 2] > 250) white++
    else if (data[k] > 8 || data[k + 1] > 8 || data[k + 2] > 8) glow++
  }
  return glow > 0 && (n === 0 || white / n <= 0.8)
}

// Per-mesh preview-shader texture uniforms beyond the baked atlases
  // (e.g. a dedicated stage/pattern texture for the base, whose colour-atlas
  // rect is all black). Returns a PNG data URL for the first non-atlas,
  // non-eye texture uniform, or null. Called only when the atlas crop is
  // missing/all-black, and logs what the shader actually samples.
  const altTextureDataUrl = mesh => {
    const uniforms = mesh?.material?.uniforms
    if (!uniforms) return null
    // Lazy (not at bundle load): CK/bake may not exist when the bundle evals.
    const bakeForUuids = getColorBake()
    const atlasTexUuids = new Set([bakeForUuids?.targetsRGBA?.color?.texture?.uuid, bakeForUuids?.targetsRGBA?.physical?.texture?.uuid, bakeForUuids?.targetsRGBA?.emissive?.texture?.uuid].filter(Boolean))
    const found = []
    const candidates = []
    for (const [uname, entry] of Object.entries(uniforms)) {
      const tex = entry && entry.value
      if (!tex || !tex.isTexture) continue
      const img = tex.image
      found.push(`${uname}(${img ? img.width + 'x' + img.height : 'no-image'})`)
      // Never a colour map: eye textures (baked into the atlas already),
      // normal/occlusion/roughness-style maps (using a normal map as albedo
      // is how the base disc turned lavender-blue), and the bake atlases.
      if (/iris|sclera|normal|occlusion|rough|metal|\bao\b|specular|height|displacement|atlas/i.test(uname)) continue
      if (atlasTexUuids.has(tex.uuid)) continue
      candidates.push({ uname, tex })
    }
    // Colour-ish names first; a CLUT (colour lookup table, e.g. the base
    // disc's index->colour table) is only a last resort before generic maps.
    const preferred = candidates.find(c => /color|colour|diffuse|albedo|stage|pattern|base/i.test(c.uname) && !/clut/i.test(c.uname))
      || candidates.find(c => /clut/i.test(c.uname))
      || candidates.find(c => /map/i.test(c.uname))
      || candidates[0]
    const fallback = preferred?.tex
    if (!fallback) {
      if (found.length) console.log(`[Herosaver] mesh "${mesh.name}" texture uniforms: ${found.join(', ')} — no colour-map candidate`)
      return null
    }
    console.log(`[Herosaver] mesh "${mesh.name}" texture uniforms: ${found.join(', ')} — using "${preferred.uname}" as base texture`)
    try {
      // Render-target-backed uniforms have no drawable image: read the
      // pixels through the owning target instead.
      const bakeNow = getColorBake()
      if (bakeNow && bakeNow.targetsRGBA) {
        for (const t of Object.values(bakeNow.targetsRGBA)) {
          if (t && t.texture === fallback) return readTargetToCanvasOpaque(t).toDataURL('image/png')
        }
      }
      const imageData = textureToImageData(fallback)
      if (!imageData) return null
      const c = document.createElement('canvas')
      c.width = imageData.width
      c.height = imageData.height
      c.getContext('2d').putImageData(imageData, 0, 0)
      return c.toDataURL('image/png')
    } catch (e) {
      console.warn(`[Herosaver] could not read alt texture for mesh "${mesh.name}":`, e)
      return null
    }
  }

// Per-mesh normalMap uniform (a real per-part image texture, unlike the
// atlas samplers) as a PNG data URL, cached by texture UUID. Returns null
// for render-target-backed or missing maps (e.g. bodyUpper's normalMap is
// a target; its image map lives in normalMap2 with a blend factor we do
// not reproduce).
const normalMapUrlCache = new Map()
const normalMapDataUrl = mesh => {
  const tex = mesh?.material?.uniforms?.normalMap?.value
  if (!tex || !tex.isTexture) return null
  if (normalMapUrlCache.has(tex.uuid)) return normalMapUrlCache.get(tex.uuid)
  let url = null
  try {
    const imageData = textureToImageData(tex)
    if (imageData) {
      const c = document.createElement('canvas')
      c.width = imageData.width
      c.height = imageData.height
      c.getContext('2d').putImageData(imageData, 0, 0)
      url = c.toDataURL('image/png')
    }
  } catch (e) {
    console.warn(`[Herosaver] could not read normalMap for mesh "${mesh.name}":`, e)
  }
  normalMapUrlCache.set(tex.uuid, url)
  return url
}

// Shared atlas preparation for the GLB exporters: colour atlas with
// decals + procedural eyes composited, physical, emissive (+decals)
// and occlusion canvases. Returns null when no colour atlas exists.
const prepareAtlases = async () => {
  // Bank live decal pixels BEFORE the forced rebake (which may clear or
  // recreate the live-target container), then composite after reading.
  const preColorDecals = await collectDecalCapture('color')
  const preEmissiveDecals = await collectDecalCapture('emissive')
  await refreshAtlases()
  const colorTarget = getColorAtlasTarget()
  if (!colorTarget || !colorTarget.texture) {
    console.warn('[Herosaver] no color atlas available')
    return null
  }
  const atlasLayout = getAtlasLayout()
  // --- Atlas canvases -----------------------------------------------------
  // Colour atlas with decal overlays and the procedural eye look composited
  // in (same preparation the soup exporter used).
  const canvas = readTargetToCanvas(colorTarget)
  bakeEyes(canvas)
  const colorDecals = await compositePartDecals('color', canvas, atlasLayout, false, preColorDecals)
  console.log(`[Herosaver] composited color decals for ${colorDecals.parts} part(s)`)

  const bake = getColorBake()
  const physicalTarget = bake && bake.targetsRGBA && bake.targetsRGBA.physical
  let physicalCanvas = null
  let physicalPixels = null
  let pw = 0
  let ph = 0
  if (physicalTarget && physicalTarget.texture) {
    physicalCanvas = readTargetToCanvasOpaque(physicalTarget)
    pw = physicalCanvas.width
    ph = physicalCanvas.height
    physicalPixels = physicalCanvas.getContext('2d').getImageData(0, 0, pw, ph).data
  }

  // Emissive atlas + emissive decal overlay (the corruption glow). Near-white
  // texels are HeroForge's empty background and are cleared to black.
  let emissiveCanvas = null
  {
    let emissiveBaseCanvas = null
    const emissiveTarget = bake && bake.targetsRGBA && bake.targetsRGBA.emissive
    if (emissiveTarget && emissiveTarget.texture) {
      try {
        const emissive = readTargetToCanvasOpaque(emissiveTarget)
        const emissiveCtx = emissive.getContext('2d')
        const image = emissiveCtx.getImageData(0, 0, emissive.width, emissive.height)
        const data = image.data
        // Near-white texels are mostly HeroForge's empty emissive
        // background — but legit glow masks are also near-white, so only
        // clear when the atlas is almost entirely white (stale/empty bake).
        // Per-mesh white-majority rects are rejected at material build time.
        let whiteCount = 0
        let texelCount = 0
        for (let i = 0; i < data.length; i += 4) {
          texelCount++
          if (data[i] > 250 && data[i + 1] > 250 && data[i + 2] > 250) whiteCount++
        }
        if (texelCount && whiteCount / texelCount >= 0.8) {
          for (let i = 0; i < data.length; i += 4) {
            if (data[i] > 250 && data[i + 1] > 250 && data[i + 2] > 250) { data[i] = 0; data[i + 1] = 0; data[i + 2] = 0 }
          }
          emissiveCtx.putImageData(image, 0, 0)
        }
        emissiveBaseCanvas = emissive
      } catch (err) {
        console.warn('[Herosaver] emissive atlas not readable:', err)
      }
    }

    const decalEmissive = document.createElement('canvas')
    decalEmissive.width = canvas.width
    decalEmissive.height = canvas.height
    const decalCtx = decalEmissive.getContext('2d')
    decalCtx.fillStyle = 'black'
    decalCtx.fillRect(0, 0, decalEmissive.width, decalEmissive.height)
    if (emissiveBaseCanvas) decalCtx.drawImage(emissiveBaseCanvas, 0, 0, decalEmissive.width, decalEmissive.height)
    const emissiveDecals = await compositePartDecals('emissive', decalEmissive, atlasLayout, true, preEmissiveDecals)
    console.log(`[Herosaver] composited emissive decals for ${emissiveDecals.parts} part(s)`)
    if (emissiveDecals.changedPixels || emissiveBaseCanvas) {
      emissiveCanvas = decalEmissive
    }
  }

  // Ambient-occlusion atlas. Packing: R = ambient AO, G = sun occlusion.
  // glTF reads only R, so ship R as-is (the old contrast heuristic moved
  // directional sun occlusion into R, which darkens wrongly as AO).
  let occlusionCanvas = null
  {
    const display = bake && (bake.display || (bake.atlasBaker && bake.atlasBaker.display))
    const target = display && display.occlusion && display.occlusion.finalTarget
    if (target && target.texture && target.width) {
      try {
        const occ = readTargetToCanvasOpaque(target)
        const ctx = occ.getContext('2d')
        const image = ctx.getImageData(0, 0, occ.width, occ.height)
        const data = image.data
        let min = 255
        let max = 0
        for (let i = 0; i < data.length; i += 4 * 97) {
          const v = data[i]
          if (v < min) min = v
          if (v > max) max = v
        }
        if (max - min > 2) {
          for (let i = 0; i < data.length; i += 4) {
            data[i + 1] = 255
            data[i + 2] = 255
            data[i + 3] = 255
          }
          ctx.putImageData(image, 0, 0)
          occlusionCanvas = occ
        }
      } catch (e) {
        console.warn('[Herosaver] occlusion atlas not readable:', e)
      }
    }
  }

  return { canvas, physicalCanvas, physicalPixels, pw, ph, emissiveCanvas, occlusionCanvas, atlasLayout }
}

// Paint definition helpers shared by the GLB exporters.
const makePaintHelpers = () => {
  // --- Paint definitions --------------------------------------------------
  // The character carries its own shader table (CK.character.data.shaders),
  // the preset catalog lives in CK.Options.shaders and surface types in
  // CK.Options.surfaces. Used for per-part scalar PBR/emissive values; the
  // per-texel variation comes from the physical atlas crop.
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

  const paintEntry = id => {
    const def = paintDef(id) || {}
    const name = def.name || ('paint_' + id)
    const avg = arr => Array.isArray(arr) && arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : null
    const surface = surfaceNameOf(id)
    const fallback = familyPbr(surface || 'generic')
    const rough = avg(def.rough)
    const metal = avg(def.metal)
    const sheen = avg(def.sheen)
    const alphaValues = Array.isArray(def.alpha)
      ? def.alpha
      : [def.alpha_low, def.alpha_mid, def.alpha_high].filter(v => typeof v === 'number')
    const alpha = alphaValues.length ? alphaValues.reduce((s, v) => s + v, 0) / alphaValues.length : null

    const stops = (def.gradientHSV || [])
      .filter(stop => Array.isArray(stop) && stop.length >= 3)
      .map(([h, s, v]) => hsvToRgb(h, s, v))

    // Emissive glow (same derivation as the soup exporter): simple paints
    // glow with their own colour scaled by simpleEmissive; complex paints
    // use their emissive stops. White stops are "no glow" markers.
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
    return {
      name,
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

  return { paintDef, surfaceNameOf, meshPaintIds, paintEntry }
}

// Export the character as a direct GLB: one primitive per HeroForge mesh
// with its original index buffer, skinned/morphed positions and authored
// normals baked by bakeDirectGeometry(), original UVs, and a per-part
// material whose textures are cropped from the baked atlases by the mesh's
// own rect (uvPosScl uniform). This replaces the old triangle-soup export
// (subdivision + soup expansion + UV rect remapping + per-triangle paint
// colour matching + part offsetting), which lost topology, authored
// normals and sharp features, and mis-assigned paints/rects on some parts.
// The `subdivisions`/`offsetStrength` parameters are accepted for caller
// compatibility and ignored: direct export is original-resolution and
// faithful to the preview geometry.
window.saveGlbByFamily = async (subdivisions, offsetStrength) => {
  refreshCharacter()
  if (!character) {
    console.warn('[Herosaver] CK.character not ready yet - open the character editor and retry')
    return
  }
  if (subdivisions) console.warn('[Herosaver] direct GLB export ignores subdivisions (original-resolution meshes)')
  const base = getFileBase()
  const mirroredPose = !!character.data.mirroredPose
  const atlases = await prepareAtlases()
  if (!atlases) return
  const { canvas, pw, ph, emissiveCanvas, occlusionCanvas, atlasLayout } = atlases
  let { physicalCanvas, physicalPixels } = atlases
  const rects = atlasLayout.rects || {}

  const { paintDef, surfaceNameOf, meshPaintIds, paintEntry } = makePaintHelpers()

  // --- Direct geometry collection -----------------------------------------
  character.updateMatrixWorld(true)
  const directMeshes = []
  character.traverse(mesh => {
    const geometry = mesh.geometry
    if (!geometry || !(geometry.attributes && geometry.attributes.position)) return
    let baked
    try {
      baked = bakeDirectGeometry(mesh, mirroredPose)
    } catch (err) {
      console.warn(`[Herosaver] direct bake failed for mesh "${mesh.name}", skipping:`, err)
      return
    }
    if (!baked.indices.length) return
    const pos = baked.positions
    const min = [Infinity, Infinity, Infinity]
    const max = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i < pos.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        if (pos[i + k] < min[k]) min[k] = pos[i + k]
        if (pos[i + k] > max[k]) max[k] = pos[i + k]
      }
    }
    directMeshes.push({
      name: mesh.name || ('mesh_' + directMeshes.length),
      mesh,
      baked,
      rect: validRect(getMeshRect(mesh, rects)),
      min,
      max,
      volume: (max[0] - min[0]) * (max[1] - min[1]) * (max[2] - min[2])
    })
  })

  // Anti-clipping mesh offset (the old soup exporter's offsetParts,
  // adapted to indexed meshes): overlapping HeroForge shells (kit layers,
  // eyes, teeth, decal overlays) z-fight and clip through each other in
  // Blender without it. Each mesh nudges along its authored normals,
  // largest least, smallest most. Exact export stays verbatim (no offset).
  const offsetVal = offsetStrength === undefined ? 0.04 : offsetStrength
  if (offsetVal) {
    const ranked = [...directMeshes].sort((a, b) => b.baked.indices.length - a.baked.indices.length)
    ranked.forEach((dm, rank) => {
      // Small face parts (eyes/teeth/tongue/brows) sit inside the face
      // shell by design: offsetting them inflates them ~15% and pushes
      // teeth through the lips. Leave them at source position.
      if (/eye|teeth|tongue|brow/i.test(dm.name)) return
      const off = offsetVal * (0.1 + 0.9 * (ranked.length > 1 ? (ranked.length - 1 - rank) / (ranked.length - 1) : 1))
      const { positions, normals } = dm.baked
      for (let i = 0; i < positions.length; i += 3) {
        positions[i] += normals[i] * off
        positions[i + 1] += normals[i + 1] * off
        positions[i + 2] += normals[i + 2] * off
      }
    })
    console.log(`[Herosaver] applied rank-scaled mesh offset ${offsetVal} (anti-clipping)`)
  }

  dropCubeShells(directMeshes)

  // Mean metalness/roughness over a mesh's triangles, sampled from the raw
  // physical atlas at the triangles' atlas UVs (ground truth for whether a
  // part really came out metal, as in the soup exporter).
  const meshStats = dm => {
    if (!physicalPixels || !dm.baked.uvs || !dm.rect) return null
    const { uvs, indices } = dm.baked
    const rect = dm.rect
    let metal = 0
    let rough = 0
    let n = 0
    for (let i = 0; i + 2 < indices.length; i += 3) {
      let u = 0
      let v = 0
      for (let c = 0; c < 3; c++) {
        const vi = indices[i + c] * 2
        u += uvs[vi]; v += uvs[vi + 1]
      }
      u /= 3; v /= 3
      if (rect) { u = rect[0] + u * rect[2]; v = rect[1] + v * rect[3] }
      const x = Math.min(pw - 1, Math.max(0, Math.floor(u * pw)))
      const y = Math.min(ph - 1, Math.max(0, Math.floor(v * ph)))
      const o = (y * pw + x) * 4
      rough += physicalPixels[o]
      metal += physicalPixels[o + 1]
      n++
    }
    return n ? { meanMetal: metal / n / 255, meanRough: rough / n / 255 } : null
  }

  // Face-sampled degenerate-physical check (whole-atlas means are diluted
  // by padding): if every mesh samples rough~1/metal~0, the physical
  // target is not a usable metal/rough map in this packing — drop it and
  // let paint scalars drive PBR instead of a constant matte wash.
  if (physicalPixels) {
    let checked = 0
    let degenerate = 0
    for (const dm of directMeshes) {
      const s = meshStats(dm)
      if (!s) continue
      checked++
      if (s.meanRough > 0.97 && s.meanMetal < 0.03) degenerate++
    }
    if (checked && degenerate === checked) {
      console.warn(`[Herosaver] physical atlas is degenerate at face UVs (${checked}/${checked} meshes rough~1/metal~0) - falling back to paint scalar PBR`)
      physicalCanvas = null
      physicalPixels = null
    }
  }

  // --- Per-mesh materials + assembly ----------------------------------------
  // Mean atlas colour per mesh, used to pick the dominant paint for scalar
  // PBR values (entries[0] is arbitrary object-key order, and multi-paint
  // meshes exist). Brightness-normalised comparison, as paint matching
  // always did: the atlas carries baked shading, proportions are the signal.
  const colorData = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
  const dominantPaint = (dm, entries) => {
    if (!dm.baked.uvs || !dm.rect || !entries.length) return null
    const { uvs, indices } = dm.baked
    const rect = dm.rect
    const W = canvas.width
    const H = canvas.height
    let sr = 0; let sg = 0; let sb = 0; let n = 0
    const step = Math.max(3, Math.floor(indices.length / 9000) * 3)
    for (let i = 0; i + 2 < indices.length; i += step) {
      let u = 0; let v = 0
      for (let c = 0; c < 3; c++) {
        const vi = indices[i + c] * 2
        u += uvs[vi]; v += uvs[vi + 1]
      }
      const au = rect[0] + (u / 3) * rect[2]
      const av = rect[1] + (v / 3) * rect[3]
      const x = Math.min(W - 1, Math.max(0, Math.floor(au * W)))
      const y = Math.min(H - 1, Math.max(0, Math.floor(av * H)))
      const o = (y * W + x) * 4
      sr += colorData[o]; sg += colorData[o + 1]; sb += colorData[o + 2]; n++
    }
    if (!n) return null
    const norm = c => {
      const m = Math.max(c[0], c[1], c[2], 1e-6)
      return [c[0] / m, c[1] / m, c[2] / m]
    }
    const meanN = norm([sr / n / 255, sg / n / 255, sb / n / 255])
    let best = null
    let bestD = Infinity
    for (const e of entries) {
      if (!e.stops || !e.stops.length) continue
      for (const stop of e.stops) {
        const sn = norm(stop)
        const d = Math.hypot(meanN[0] - sn[0], meanN[1] - sn[1], meanN[2] - sn[2])
        if (d < bestD) { bestD = d; best = e }
      }
    }
    return best
  }

  const familyEntry = family => {
    const fp = familyPbr(family)
    return { name: family, surface: family, metallic: fp.metallic, roughness: fp.roughness, clearcoat: fp.clearcoat, sheen: 0, alpha: 1, emissive: null, stops: [] }
  }

  // Split a mesh's triangles by dominant paint (colour-matched per
  // triangle against paint stops, as the old soup exporter did). HeroForge
  // meshes span multiple paints (e.g. the hammer head is glass pane + metal
  // frame in one mesh): one material for the whole mesh forces a single
  // alpha/emissive/sheen choice and breaks the pane. Returns null when
  // there is only one paint region or no usable stops.
  const splitByPaint = (dm, entries, fallbackEntry) => {
    if (!dm.baked.uvs || !dm.rect || !entries.some(e => e.stops && e.stops.length)) return null
    const { uvs, indices } = dm.baked
    const rect = dm.rect
    const W = canvas.width
    const H = canvas.height
    const norm = c => {
      const m = Math.max(c[0], c[1], c[2], 1e-6)
      return [c[0] / m, c[1] / m, c[2] / m]
    }
    const stopsN = entries.map(e => (e.stops || []).map(norm))
    const byEntry = new Map()
    for (let i = 0; i + 2 < indices.length; i += 3) {
      let u = 0; let v = 0
      for (let c = 0; c < 3; c++) {
        const vi = indices[i + c] * 2
        u += uvs[vi]; v += uvs[vi + 1]
      }
      const au = rect[0] + (u / 3) * rect[2]
      const av = rect[1] + (v / 3) * rect[3]
      const x = Math.min(W - 1, Math.max(0, Math.floor(au * W)))
      const y = Math.min(H - 1, Math.max(0, Math.floor(av * H)))
      const o = (y * W + x) * 4
      const colN = norm([colorData[o] / 255, colorData[o + 1] / 255, colorData[o + 2] / 255])
      let best = null
      let bestD = Infinity
      entries.forEach((e, ei) => {
        for (const sn of stopsN[ei]) {
          const d = Math.hypot(colN[0] - sn[0], colN[1] - sn[1], colN[2] - sn[2])
          if (d < bestD) { bestD = d; best = e }
        }
      })
      // Unmatched texels (padding, shaded/decal areas) take the dominant
      // paint instead of whichever stop happens to be nearest.
      const entry = bestD <= 0.35 ? best : (fallbackEntry || entries[0])
      let arr = byEntry.get(entry)
      if (!arr) { arr = []; byEntry.set(entry, arr) }
      arr.push(indices[i], indices[i + 1], indices[i + 2])
    }
    if (byEntry.size <= 1) return null
    return [...byEntry.entries()].map(([entry, idx]) => ({ entry, indices: new Uint32Array(idx) }))
  }

  const meshDatas = []
  for (const dm of directMeshes) {
    if (!dm.baked.indices.length) continue
    const stats = meshStats(dm)
    const meanMetal = stats ? stats.meanMetal : 0
    const isMetalResponse = meanMetal >= 0.4

    // Eyeballs only (eyeL/eyeR/eye names) — /^eye/ also caught eyebrows,
    // which are hair, not eyes. Surface name is 'eye' (the plugin's key).
    const isEye = dm.name === 'eyeL' || dm.name === 'eyeR' || /^eyes?$/i.test(dm.name)
    const isTeeth = /teeth/i.test(dm.name)
    const eyeEntry = () => {
      const fp = familyPbr('eyes')
      return { name: 'eyes', surface: 'eye', metallic: fp.metallic, roughness: fp.roughness, clearcoat: fp.clearcoat, sheen: 0, alpha: 1, emissive: null, stops: [] }
    }

    const hasUv = !!dm.baked.uvs
    if (hasUv && !dm.rect) {
      console.warn(`[Herosaver] no atlas rect for mesh "${dm.name}" - using flat paint colour fallback`)
    }
    const colorEl = hasUv ? cropCanvas(canvas, dm.rect, 'color') : null
    let colorUrl = colorEl ? cropUrl(canvas, dm.rect, 'color') : null
    // All-black atlas crop (e.g. the base disc): the preview shader must be
    // sampling something else for this mesh — try its texture uniforms,
    // then the flat paint colour below.
    if (colorEl && canvasIsBlack(colorEl)) {
      const decoded = decodeAlphaPatternCrop(colorEl)
      if (decoded) {
        console.warn(`[Herosaver] mesh "${dm.name}" colour crop is black with alpha pattern - decoding as grey x alpha`)
        colorUrl = decoded
      } else {
        console.warn(`[Herosaver] mesh "${dm.name}" colour crop is all black - trying shader texture uniforms / flat colour`)
        colorUrl = altTextureDataUrl(dm.mesh)
      }
    } else if (!colorEl) {
      colorUrl = altTextureDataUrl(dm.mesh)
    }
    const baseUrl = colorUrl
    const physicalUrl = hasUv ? cropUrl(physicalCanvas, dm.rect, 'physical', true) : null
    const emissiveEl = hasUv ? cropCanvas(emissiveCanvas, dm.rect, 'emissive', false, true) : null
    const emissiveMap = emissiveEl && emissiveCropUsable(emissiveEl) ? cropUrl(emissiveCanvas, dm.rect, 'emissive', false, true) : null
    const occlusionUrl = hasUv ? cropUrl(occlusionCanvas, dm.rect, 'occlusion') : null
    const normalUrl = normalMapDataUrl(dm.mesh)

    // Half-texel UV inset + clamp for cropped textures: HeroForge UVs can
    // overshoot 0..1 slightly, and mip filtering at the crop edge would
    // otherwise fringe (the standalone crops have no neighbours to bleed
    // from, but edge texels still smear). Only when a crop exists.
    let exportUvs = dm.baked.uvs
    if (exportUvs && colorEl && !canvasIsBlack(colorEl)) {
      exportUvs = new Float32Array(dm.baked.uvs)
      const insetU = colorEl.width > 1 ? 0.5 / colorEl.width : 0
      const insetV = colorEl.height > 1 ? 0.5 / colorEl.height : 0
      for (let i = 0; i < exportUvs.length; i += 2) {
        const u = Math.min(1, Math.max(0, exportUvs[i]))
        const v = Math.min(1, Math.max(0, exportUvs[i + 1]))
        exportUvs[i] = insetU + u * (1 - 2 * insetU)
        exportUvs[i + 1] = insetV + v * (1 - 2 * insetV)
      }
    }

    // Paint regions: eyes/teeth are single-material; other meshes split by
    // colour-matched paint when they span multiple paints.
    let regions = null
    let entries = []
    if (!isEye && !isTeeth) {
      entries = meshPaintIds(dm.name).map(paintEntry)
      if (entries.length > 1) regions = splitByPaint(dm, entries, dominantPaint(dm, entries) || entries[0])
    }
    if (!regions) {
      let primary = null
      if (isEye) primary = eyeEntry()
      else if (isTeeth) primary = familyEntry('teeth')
      else primary = (entries.length > 1 ? dominantPaint(dm, entries) : null) || entries[0] || null
      if (!primary) {
        const family = meanMetal >= 0.6 ? 'metal' : (stats && stats.meanRough >= 0.75 ? 'cloth' : 'plastic')
        primary = familyEntry(family)
      }
      regions = [{ entry: primary, indices: dm.baked.indices }]
    }

    for (const region of regions) {
      const pbr = region.entry
      const hasEmissive = !!(emissiveMap || pbr.emissive)
      // Emissive map texels already carry colour/intensity: keep the KHR
      // strength low there (2.5 blew pale masks to white slabs). Scalar-only
      // emissive keeps the stronger boost. hfEmissiveStrength mirrors the
      // actual KHR value so the plugin's normalization stays correct.
      const emissiveStrengthVal = emissiveMap ? 3.0 : (hasEmissive ? 1.0 : undefined)

      // Fallback flat colour (linearised paint stop) when there is no
      // usable colour texture.
      let flatColor = null
      if (!baseUrl && pbr.stops && pbr.stops.length) {
        const mid = pbr.stops[Math.min(1, pbr.stops.length - 1)]
        const srgbToLinear = c => {
          c = Math.min(1, Math.max(0, c))
          return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
        }
        flatColor = mid.map(srgbToLinear)
      }

      meshDatas.push({
        name: dm.name || pbr.name || 'part',
        positions: dm.baked.positions,
        normals: dm.baked.normals,
        tangents: dm.baked.tangents,
        uvs: exportUvs,
        indices: region.indices,
        material: {
          name: dm.name || pbr.name || 'part',
          image: baseUrl || undefined,
          color: flatColor || undefined,
          metallicRoughness: physicalUrl || undefined,
          metallic: physicalUrl ? 1 : (stats ? (isMetalResponse ? Math.max(pbr.metallic, 0.8) : Math.min(pbr.metallic, 0.2)) : pbr.metallic),
          roughness: physicalUrl ? 1 : (stats ? (isMetalResponse ? Math.min(pbr.roughness, 0.35) : Math.max(pbr.roughness, 0.5)) : pbr.roughness),
          clearcoat: pbr.clearcoat,
          sheenFactor: pbr.sheen,
          alphaMode: pbr.alpha < 0.5 ? 'BLEND' : undefined,
          occlusion: occlusionUrl || undefined,
          normalMap: normalUrl || undefined,
          // Carried for external tools (glTF extras become material
          // custom properties on import): surface family, alpha, glow
          // strength, source mesh name, paint name and atlas rect.
          extras: {
            hfSurface: pbr.surface || undefined,
            hfAlpha: pbr.alpha !== undefined && pbr.alpha < 0.999 ? +pbr.alpha.toFixed(3) : undefined,
            hfEmissiveStrength: emissiveStrengthVal,
            hfMeshName: dm.name || undefined,
            hfPaintName: pbr.name || undefined,
            hfRect: dm.rect ? dm.rect.map(v => +v.toFixed(5)) : undefined
          },
          // The emissive atlas may be a white glow mask, tinted by the paint's
          // emissive colour - HeroForge multiplies mask by range too.
          emissive: emissiveMap ? (pbr.emissive && pbr.emissive.some(value => value > 0.001) ? pbr.emissive : [1, 1, 1]) : pbr.emissive,
          emissiveMap: emissiveMap || undefined,
          emissiveStrength: emissiveStrengthVal
        }
      })
    }
  }

  console.log(`[Herosaver] direct GLB: ${meshDatas.length} mesh(es): ${meshDatas.map(m => m.name).join(', ')}`)
  saveAs(new Blob([exportDirectGLB(meshDatas, { name: 'herosaver' })], { type: 'model/gltf-binary' }), `${base}_direct.glb`)
}

// Export the character exactly as the preview scene holds it: one primitive
// per mesh with verbatim attributes (skinning/morphs baked for pose only —
// no process transform, no subdivision, no UV remapping/inset, no crops,
// no paint splitting), and one material per mesh sampling the shared baked
// atlases through the mesh's own uvPosScl rect via KHR_texture_transform —
// the same sampling HeroForge's shader performs. The only remaining
// conversions are the ones glTF itself requires: world-space bake (node
// transforms flattened), Z-up to Y-up, and physical-atlas channel repack.
window.saveGlbExact = async () => {
  refreshCharacter()
  if (!character) {
    console.warn('[Herosaver] CK.character not ready yet - open the character editor and retry')
    return
  }
  const base = getFileBase()
  const mirroredPose = !!character.data.mirroredPose
  const atlases = await prepareAtlases()
  if (!atlases) return
  const { canvas, physicalCanvas, physicalPixels, pw, ph, emissiveCanvas, occlusionCanvas, atlasLayout } = atlases
  const rects = atlasLayout.rects || {}
  const { meshPaintIds, paintEntry } = makePaintHelpers()

  const wholeCanvasIsBlack = el => {
    if (!el) return true
    const data = el.getContext('2d').getImageData(0, 0, el.width, el.height).data
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 8 || data[i + 1] > 8 || data[i + 2] > 8) return false
    }
    return true
  }

  // Shared atlas textures (whole canvases). Physical is repacked once for
  // glTF channel conventions (HF: R=roughness, G=metalness).
  const colorUrl = canvas.toDataURL('image/png')
  let physicalUrl = null
  if (physicalCanvas) {
    const pc = document.createElement('canvas')
    pc.width = physicalCanvas.width
    pc.height = physicalCanvas.height
    const pctx = pc.getContext('2d')
    pctx.drawImage(physicalCanvas, 0, 0)
    const image = pctx.getImageData(0, 0, pc.width, pc.height)
    const data = image.data
    for (let i = 0; i < data.length; i += 4) {
      const rough = data[i]
      const metal = data[i + 1]
      data[i] = 255
      data[i + 1] = rough === 0 && metal === 0 ? 255 : rough
      data[i + 2] = metal
      data[i + 3] = 255
    }
    pctx.putImageData(image, 0, 0)
    physicalUrl = pc.toDataURL('image/png')
  }
  const emissiveUrl = emissiveCanvas && !wholeCanvasIsBlack(emissiveCanvas) ? emissiveCanvas.toDataURL('image/png') : null
  const occlusionUrl = occlusionCanvas ? occlusionCanvas.toDataURL('image/png') : null

  // Collect meshes exactly as they are in the scene (index/UVs verbatim).
  character.updateMatrixWorld(true)
  const directMeshes = []
  character.traverse(mesh => {
    const geometry = mesh.geometry
    if (!geometry || !(geometry.attributes && geometry.attributes.position)) return
    let baked
    try {
      baked = bakeDirectGeometry(mesh, mirroredPose, { processTransform: false })
    } catch (err) {
      console.warn(`[Herosaver] exact bake failed for mesh "${mesh.name}", skipping:`, err)
      return
    }
    if (!baked.indices.length) return
    const pos = baked.positions
    const min = [Infinity, Infinity, Infinity]
    const max = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i < pos.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        if (pos[i + k] < min[k]) min[k] = pos[i + k]
        if (pos[i + k] > max[k]) max[k] = pos[i + k]
      }
    }
    directMeshes.push({
      name: mesh.name || ('mesh_' + directMeshes.length),
      mesh,
      baked,
      rect: validRect(getMeshRect(mesh, rects)),
      min,
      max,
      volume: (max[0] - min[0]) * (max[1] - min[1]) * (max[2] - min[2])
    })
  })

  dropCubeShells(directMeshes)

  // Face-sampled degenerate-physical check (see direct exporter): if the
  // physical atlas is constant rough~1/metal~0 at actual face UVs, drop
  // the texture and let paint scalars drive PBR.
  if (physicalPixels && physicalUrl) {
    let sr = 0; let sg = 0; let sn = 0
    for (const dm of directMeshes) {
      if (!dm.baked.uvs || !dm.rect) continue
      const { uvs, indices } = dm.baked
      const rect = dm.rect
      const step = Math.max(3, Math.floor(indices.length / 600) * 3)
      for (let i = 0; i + 2 < indices.length && sn < 200000; i += step) {
        let u = 0; let v = 0
        for (let c = 0; c < 3; c++) { const vi = indices[i + c] * 2; u += uvs[vi]; v += uvs[vi + 1] }
        const au = rect[0] + (u / 3) * rect[2]
        const av = rect[1] + (v / 3) * rect[3]
        const x = Math.min(pw - 1, Math.max(0, Math.floor(au * pw)))
        const y = Math.min(ph - 1, Math.max(0, Math.floor(av * ph)))
        const o = (y * pw + x) * 4
        sr += physicalPixels[o]; sg += physicalPixels[o + 1]; sn++
      }
    }
    if (sn && sr / sn > 248 && sg / sn < 8) {
      console.warn(`[Herosaver exact] physical atlas is degenerate at face UVs (mean R=${(sr / sn).toFixed(1)}, G=${(sg / sn).toFixed(1)}) - using paint scalar PBR`)
      physicalUrl = null
    }
  }

  const meshDatas = []
  for (const dm of directMeshes) {
    if (!dm.baked.indices.length) continue
    const entries = meshPaintIds(dm.name).map(paintEntry)
    const pbr = entries[0] || null
    if (dm.baked.uvs && !dm.rect) {
      console.warn(`[Herosaver exact] no atlas rect for mesh "${dm.name}" - sampling the whole atlas untransformed`)
    }
    const primaryAlpha = pbr ? pbr.alpha : 1
    const transform = dm.rect || undefined
    // Per-mesh emissive test: only attach the shared emissive atlas when
    // this mesh's rect actually contains glow; otherwise scalar emissive
    // (paint colour) applies, matching how the preview shader treats it.
    const emissiveEl = dm.rect ? cropCanvas(emissiveCanvas, dm.rect, 'emissive') : null
    const emissiveMapUrl = emissiveCropUsable(emissiveEl) ? emissiveUrl : null
    // Strongest paint emissive among this mesh's paints tints the mask
    // (HeroForge multiplies mask by paint emissive range in the shader).
    let emissiveFactor = [1, 1, 1]
    let bestLum = -1
    for (const e of entries) {
      if (!e.emissive) continue
      const lum = Math.max(...e.emissive)
      if (lum > bestLum) { bestLum = lum; emissiveFactor = e.emissive }
    }
    // No scalar fallback: a whole-mesh scalar emissive would glow paints
    // that are only emissive in zones. Map-only, with per-mesh strength
    // derived from the rect's emissive p99 (byte gain^2.2 = linear-space
    // equivalent of the direct exporter's per-crop normalization).
    const emissiveStrengthVal = emissiveMapUrl ? Math.min(64, Math.pow(emissiveGainFor(emissiveEl, 16), 2.2)) : undefined
    // Base image: shared atlas via transform when a rect exists; a black
    // rect falls back to a shader texture uniform, then flat paint colour.
    let baseImage = dm.rect ? colorUrl : null
    let baseTransform = transform
    if (dm.rect) {
      const rectEl = cropCanvas(canvas, dm.rect, 'color')
      if (rectEl && canvasIsBlack(rectEl)) {
        const decoded = decodeAlphaPatternCrop(rectEl)
        if (decoded) {
          baseImage = decoded
          baseTransform = undefined
        } else {
          const alt = altTextureDataUrl(dm.mesh)
          if (alt) { baseImage = alt; baseTransform = undefined } else { baseImage = null }
        }
      }
    }
    let flatColor = null
    if (!baseImage && pbr?.stops?.length) {
      const mid = pbr.stops[Math.min(1, pbr.stops.length - 1)]
      const srgbToLinear = c => {
        c = Math.min(1, Math.max(0, c))
        return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
      }
      flatColor = mid.map(srgbToLinear)
    }

    meshDatas.push({
      name: dm.name,
      positions: dm.baked.positions,
      normals: dm.baked.normals,
      tangents: dm.baked.tangents,
      uvs: dm.baked.uvs,
      indices: dm.baked.indices,
      material: {
        name: dm.name,
        image: baseImage || undefined,
        imageTransform: baseTransform,
        color: flatColor || undefined,
        metallicRoughness: physicalUrl || undefined,
        metallicRoughnessTransform: transform,
        metallic: physicalUrl ? 1 : (pbr ? pbr.metallic : 0),
        roughness: physicalUrl ? 1 : (pbr ? pbr.roughness : 0.6),
        clearcoat: pbr?.clearcoat,
        sheenFactor: pbr?.sheen,
        alphaMode: primaryAlpha < 0.5 ? 'BLEND' : undefined,
        occlusion: occlusionUrl || undefined,
        occlusionTransform: transform,
        normalMap: normalMapDataUrl(dm.mesh) || undefined,
        extras: {
          hfSurface: pbr?.surface || undefined,
          hfAlpha: primaryAlpha < 0.999 ? +primaryAlpha.toFixed(3) : undefined,
          hfEmissiveStrength: emissiveStrengthVal,
          hfMeshName: dm.name,
          hfPaintName: pbr?.name || undefined,
          hfRect: dm.rect ? dm.rect.map(v => +v.toFixed(5)) : undefined
        },
        emissive: emissiveMapUrl ? emissiveFactor : undefined,
        emissiveMap: emissiveMapUrl || undefined,
        emissiveTransform: transform,
        emissiveStrength: emissiveStrengthVal
      }
    })
  }

  console.log(`[Herosaver exact] ${meshDatas.length} mesh(es): ${meshDatas.map(m => m.name).join(', ')}`)
  saveAs(new Blob([exportDirectGLB(meshDatas, { name: 'herosaver', rawYUp: true })], { type: 'model/gltf-binary' }), `${base}_exact.glb`)
}

// pulls the colorBake atlases from the webgl renderer
// Each atlas is drawn to a canvas and saved as a PNG.
window.saveTextures = async () => {
  refreshCharacter()
  await refreshAtlases()
  const seen = new Set()

  const saveTarget = (name, target, opaque = false) => {
    if (!target || !target.texture || seen.has(target.texture.uuid)) return
    seen.add(target.texture.uuid)
    const canvas = opaque ? readTargetToCanvasOpaque(target) : readTargetToCanvas(target)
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
    bake.targetsRGBA.emissive,
    true
  )
  // Physical atlas (R = roughness, G = metalness in HeroForge packing) —
  // dumped so the repack assumption can be verified against known parts.
  saveTarget(
    'physicalAtlas',
    bake.targetsRGBA.physical,
    true
  )

  // AO pass target (R = ambient AO, G = sun occlusion) - inspect it when the
  // exported occlusion texture looks wrong.
  const display = bake.display || (bake.atlasBaker && bake.atlasBaker.display)
  const occlusionTarget = display && display.occlusion && display.occlusion.finalTarget
  if (occlusionTarget && occlusionTarget.texture && occlusionTarget.width) {
    saveTarget('occlusionAtlas', occlusionTarget, true)
  }
}
