/* global Blob */

import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js'
import { saveAs } from 'file-saver'
import { character, getName, process, bakeDirectGeometry, refreshCharacter } from './utils'
import { removeCubeFromSTL } from './cube-remover'
import { exportDirectGLB } from './glb-exporter'
import { bakeEyesIntoAtlas } from './eye-baker'
import { parseAtlasLayout, compositeDecalPixels } from './decal-compositor'
import { skeletonKeyOf, planMerge, isWrongIsland, dedupePaintCandidates, physicalScalarOverride } from './double-model'

// Marker so the console can tell which bundle is actually running
// (GitHub's raw cache can serve a stale bundle for a few minutes).
window.HEROSAVER_BUILD = 'direct-1'

// Completion signal for the userscript panel status line (iter47):
// dispatched after each export's download starts, so the panel can
// report done without any external bridge/console monitoring.
const hsNotify = msg => { try { document.dispatchEvent(new CustomEvent('herosaver-done', { detail: msg })) } catch (e) {} }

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
window.saveJson = () => { refreshCharacter(); const name = `${getName()}.json`; saveAs(new Blob([JSON.stringify(window.CK.data.getJson())], { type: 'application/json;charset=utf-8' }), name); hsNotify('JSON saved: ' + name) }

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
  hsNotify('STL saved: ' + getName() + '_clean.stl')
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
// Eye meshes are the exception (see bakeEyes): their uvPosScl rects can lie
// inside another part's layout rect, so bakeEyes may record a layout-rect
// override here that collect/crop must honour instead.
const eyeRectOverrides = new WeakMap()
const eyeCanvasOverrides = new WeakMap()
let _altAtlasCache = null
const getMeshRect = (mesh, rects) => {
  const override = mesh && eyeRectOverrides.get(mesh)
  if (override) return override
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

// Read a standalone texture's pixels via a temporary framebuffer. Merged
// double-model characters carry a second model's meshes whose
// colorAtlasMap/physicalAtlasMap/emissiveAtlasMap textures belong to an
// orphaned render target (no bake object in the scene graph -- verified
// in-tab: B meshes sample texture FD73... while the only scene bake
// owns 50DA...), so readRenderTargetPixels on the main bake target can
// never see their paint. Attaching the texture's WebGLTexture to an FBO
// and readPixels-ing it works (WebGL1, complete status verified), with
// the same bottom-up row order as readRenderTargetPixels, so the rect
// conventions downstream are unchanged. Returns {width,height,pixels}
// with raw (true-alpha) bytes, or null when unreadable.
const readTexturePixels = tex => {
  if (!tex || !tex.isTexture) return null
  const renderer = window.CK && window.CK.renderManager && window.CK.renderManager.renderer
  if (!renderer) return null
  const gl = renderer.getContext()
  const w = tex._width || tex.width || (tex.image && tex.image.width) || 0
  const h = tex._height || tex.height || (tex.image && tex.image.height) || 0
  if (!w || !h) return null
  try {
    const props = renderer.properties.get(tex)
    const glTex = props && props.__webglTexture
    if (glTex) {
      const fbo = gl.createFramebuffer()
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, glTex, 0)
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
        const pixels = new Uint8Array(w * h * 4)
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        gl.deleteFramebuffer(fbo)
        return { width: w, height: h, pixels }
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.deleteFramebuffer(fbo)
    }
  } catch (e) { /* fall through to image-backed read */ }
  try {
    const img = tex.image
    if (img && img.data && img.data.length >= w * h * 4) {
      return { width: w, height: h, pixels: Uint8Array.from(img.data.slice(0, w * h * 4)) }
    }
  } catch (e) {}
  return null
}

const canvasFromPixels = (pixels, w, h, forceOpaque) => {
  const px = forceOpaque ? Uint8Array.from(pixels) : pixels
  if (forceOpaque) for (let i = 3; i < px.length; i += 4) px[i] = 255
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const ctx = c.getContext('2d')
  const data = ctx.createImageData(w, h)
  data.data.set(px)
  ctx.putImageData(data, 0, 0)
  return c
}

// Alt-atlas collection for merged double-model characters: every
// distinct color/physical/emissive atlas texture referenced by mesh
// uniforms that is NOT the main bake target gets its own canvas (and
// raw pixel sets for physical). Single-skeleton characters reference
// only the main targets, so this returns empty maps and both exporters
// behave exactly as before.
const collectAltAtlases = mainUuids => {
  const out = { colorByUuid: new Map(), physicalByUuid: new Map(), emissiveByUuid: new Map() }
  if (!character) return out
  const kinds = [
    ['colorAtlasMap', 'colorByUuid', false],
    ['physicalAtlasMap', 'physicalByUuid', true],
    ['emissiveAtlasMap', 'emissiveByUuid', false]
  ]
  const found = { colorAtlasMap: new Map(), physicalAtlasMap: new Map(), emissiveAtlasMap: new Map() }
  character.traverse(mesh => {
    const uniforms = mesh.material && mesh.material.uniforms
    if (!uniforms) return
    for (const [uname] of kinds) {
      const tex = uniforms[uname] && uniforms[uname].value
      if (!tex || !tex.isTexture || !tex.uuid) continue
      if (mainUuids[uname] && tex.uuid === mainUuids[uname]) continue
      // 1x1 placeholder textures (tongue/teeth flat-colour slots) are not
      // bake atlases: keep those meshes on the main-atlas path exactly as
      // before, so single-skeleton exports are bit-for-bit unchanged.
      const tw = tex._width || tex.width || 0
      if (tw && tw < 16) continue
      if (!found[uname].has(tex.uuid)) found[uname].set(tex.uuid, tex)
    }
  })
  for (const [uname, mapName, isPhysical] of kinds) {
    for (const [uuid, tex] of found[uname]) {
      const read = readTexturePixels(tex)
      if (!read) {
        console.warn(`[Herosaver] alt ${uname} atlas ${uuid.slice(0, 8)} not readable - meshes using it fall back to the main atlas / paint colour`)
        continue
      }
      if (isPhysical) {
        const physCanvas = canvasFromPixels(read.pixels, read.width, read.height, true)
        out[mapName].set(uuid, {
          canvas: physCanvas,
          pixels: physCanvas.getContext('2d').getImageData(0, 0, read.width, read.height).data,
          rawPixels: read.pixels,
          width: read.width,
          height: read.height
        })
      } else if (uname === 'emissiveAtlasMap') {
        out[mapName].set(uuid, canvasFromPixels(read.pixels, read.width, read.height, true))
      } else {
        out[mapName].set(uuid, canvasFromPixels(read.pixels, read.width, read.height, false))
      }
      console.log(`[Herosaver] alt ${uname} atlas ${uuid.slice(0, 8)} read via framebuffer (${read.width}x${read.height})`)
    }
  }
  return out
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
    let rect = getMeshRect(mesh, rects)
    if (!rect) {
      console.warn('[Herosaver] eye mesh has no atlas rect:', mesh.name)
      return
    }
    // Per-instance rects are authoritative (iter30): merged models'
    // eyes carry distinct uvPosScl rects in their OWN atlases. The
    // iter29 layout-rect override forced every eye onto the primary
    // model's layout slot, swapping irises between models. Collisions
    // with other parts sharing a slot in the MAIN canvas are handled
    // by per-instance clones below (alt-atlas eyes never paint into
    // the main canvas at all).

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
      mesh,
      rect,
      colorTexUuid: uniforms.colorAtlasMap && uniforms.colorAtlasMap.value ? uniforms.colorAtlasMap.value.uuid : null,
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
  // Partition by atlas ownership (iter30): eyes sampling the MAIN colour
  // target paint into the shared canvas as before (single-skeleton
  // Eloise path unchanged). Eyes sampling a per-model alt atlas paint
  // ONLY into a per-instance clone of their own canvas at their own
  // uvPosScl rect -- never into the main canvas (their rects are in
  // alt-atlas coordinates and would overwrite unrelated main parts),
  // and never at a layout rect (that swapped irises between models).
  const mainColorUuid = (() => {
    try {
      const t = getColorAtlasTarget()
      return t && t.texture ? t.texture.uuid : null
    } catch (e) { return null }
  })()
  const altCanvasForEye = e => {
    if (!e.colorTexUuid || e.colorTexUuid === mainColorUuid) return null
    if (!_altAtlasCache) {
      const bake0 = getColorBake()
      const mainUuids = {
        colorAtlasMap: mainColorUuid,
        physicalAtlasMap: bake0 && bake0.targetsRGBA && bake0.targetsRGBA.physical && bake0.targetsRGBA.physical.texture ? bake0.targetsRGBA.physical.texture.uuid : null,
        emissiveAtlasMap: bake0 && bake0.targetsRGBA && bake0.targetsRGBA.emissive && bake0.targetsRGBA.emissive.texture ? bake0.targetsRGBA.emissive.texture.uuid : null
      }
      _altAtlasCache = collectAltAtlases(mainUuids)
    }
    return _altAtlasCache.colorByUuid.get(e.colorTexUuid) || null
  }
  const mainEyes = []
  const altEyes = []
  for (const e of eyes) (altCanvasForEye(e) ? altEyes : mainEyes).push(e)
  if (mainEyes.length) bakeEyesIntoAtlas(atlasCanvas.getContext('2d'), width, height, mainEyes)
  for (const e of altEyes) {
    const srcC = altCanvasForEye(e)
    const clone = document.createElement('canvas')
    clone.width = srcC.width; clone.height = srcC.height
    clone.getContext('2d').drawImage(srcC, 0, 0)
    bakeEyesIntoAtlas(clone.getContext('2d'), clone.width, clone.height, [e])
    eyeCanvasOverrides.set(e.mesh, clone)
  }
  if (altEyes.length) console.log(`[Herosaver] ${altEyes.length} alt-atlas eye mesh(es) baked per-instance at uvPosScl rects`)
  // Per-instance eye islands for shared-rect main-canvas eyes (iter29r1,
  // retained): merged characters can carry several eye instances whose
  // rects collide in the shared canvas; sequential painting lets the
  // last overwrite the others. Clone per instance only on collision.
  if (mainEyes.length > 1) {
    const rectKey = r => r.map(v => Math.round(v * 4096)).join(',')
    const byRect = new Map()
    for (const e of mainEyes) { const k = rectKey(e.rect); if (!byRect.has(k)) byRect.set(k, []); byRect.get(k).push(e) }
    for (const group of byRect.values()) {
      if (group.length < 2) continue
      for (const e of group) {
        const clone = document.createElement('canvas')
        clone.width = atlasCanvas.width; clone.height = atlasCanvas.height
        clone.getContext('2d').drawImage(atlasCanvas, 0, 0)
        bakeEyesIntoAtlas(clone.getContext('2d'), width, height, [e])
        eyeCanvasOverrides.set(e.mesh, clone)
      }
      console.log(`[Herosaver] ${group.length} eye meshes share one atlas rect - baked per-instance eye canvases`)
    }
  }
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


// Dielectric specular (F0) per surface, as KHR_materials_specular factors.
// Calibrated from the removed Blender plugin's per-surface specular table
// (its values were Blender Specular IOR Levels; glTF factor = level x 2).
// Phase-0 toggles proved default F0 (factor 1.0) washes leather straps
// beige-grey and veins armour folds in env lighting; HF matte families
// have near-zero env specular. Metal/plastic/glass/eye keep full gloss.
const SPECULAR_FACTOR = {
  skin: 0.08, fur: 0, hair: 0.2, cloth: 0, leather: 0.2, metal: 0.6,
  bone: 0.2, eye: 1, teeth: 1, gem: 1, glass: 1, flame: 0, paint: 0.2,
  wood: 0.2, stone: 0.2, plastic: 1, paper: 0, rubber: 0.2, water: 1,
  plant: 0.2, food: 0.2, wax: 0.2, special: 0.2, misc: 0.2, generic: 0.2,
  unpainted: 0.2
}
const specularFactorFor = surface => (surface && SPECULAR_FACTOR[surface] !== undefined) ? SPECULAR_FACTOR[surface] : 0.2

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

// All per-model bakes on this character (iter32): the main bake plus
// each merged child's display bake (holder.displayChildren.*.colorBake).
// Their liveTextures managers hold the per-model decal targets; the
// main-bake-only probes above never see alt models' decals.
const getDecalBakes = () => {
  const out = []
  try {
    const main = getColorBake()
    if (main) out.push({ label: 'main', bake: main })
    const holder = window.CK && window.CK.scene && window.CK.scene.children[0] &&
      window.CK.scene.children[0].children[3] &&
      window.CK.scene.children[0].children[3]._partLightGroup &&
      window.CK.scene.children[0].children[3]._partLightGroup.parent
    const dc = (holder && holder.displayChildren) || {}
    for (const k of Object.keys(dc)) {
      const b = dc[k] && dc[k].colorBake
      if (b && b !== main) out.push({ label: 'child:' + k, bake: b })
    }
  } catch (e) {}
  return out
}

// Force-render one bake's per-part decal materials (including projected
// decals, which HF's own bakePartDecals skips) into part-UV targets via
// HF's exact bake sequence, and read the pixels back. Renderer state is
// restored in a finally block per part (material, bake render mode,
// render target, autoClear, temp RT disposal).
const captureForcedDecalsForBake = (bake, type) => {
  const out = []
  if (!bake || typeof bake.getBakeMeshes !== 'function') return out
  const renderer = window.CK && window.CK.renderManager && window.CK.renderManager.renderer
  if (!renderer) return out
  const gl = renderer.getContext()
  let meshes = null
  try { meshes = bake.getBakeMeshes(type) } catch (e) { return out }
  if (!meshes) return out
  const modded = bake.display && bake.display.modded
  const srcRT = bake.atlasBaker && bake.atlasBaker.targetsRGBA &&
    (bake.atlasBaker.targetsRGBA[type] || bake.atlasBaker.targetsRGBA.color)
  if (!srcRT) return out
  const oldTarget = renderer.getRenderTarget ? renderer.getRenderTarget() : null
  const oldAutoClear = renderer.autoClear
  for (const part of Object.keys(meshes)) {
    const d = meshes[part]
    const decalsObj = d && d.bakeMaterials && d.bakeMaterials[type + 'Decals']
    if (!decalsObj || !Object.keys(decalsObj).length) continue
    let size = 256
    try { size = Math.min(1024, Math.max(16, modded.getLiveTextureSize(part) || 256)) } catch (e) {}
    let rt = null
    const origMat = d.material
    try {
      rt = srcRT.clone()
      rt.setSize(size, size)
      renderer.setRenderTarget(rt)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      bake.prepareBakeCamera()
      renderer.autoClear = false
      bake.enterBakeRender(d, d.material)
      for (const idx of Object.keys(decalsObj).sort((a, b) => Number(a) - Number(b))) {
        const g = decalsObj[idx]
        if (!g) continue
        d.material = g
        renderer.render(window.CK.scene, bake.camera, rt, false)
      }
      bake.exitBakeRender(d)
      d.material = origMat
      const pixels = new Uint8Array(size * size * 4)
      renderer.readRenderTargetPixels(rt, 0, 0, size, size, pixels)
      let anyAlpha = false
      for (let i = 3; i < pixels.length; i += 4) { if (pixels[i] > 10) { anyAlpha = true; break } }
      if (anyAlpha) out.push({ key: part + '_' + type, width: size, height: size, pixels })
    } catch (err) {
      console.warn(`[Herosaver] forced ${type} decal capture failed for part "${part}":`, err)
      try { d.material = origMat } catch (e) {}
      try { bake.exitBakeRender(d) } catch (e) {}
    } finally {
      try { renderer.setRenderTarget(oldTarget) } catch (e) {}
      try { renderer.autoClear = oldAutoClear } catch (e) {}
      try { if (rt) { rt.dispose(); if (rt.texture) rt.texture.dispose() } } catch (e) {}
    }
  }
  return out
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
  if (!renderer) {
    console.warn(`[Herosaver] ${type} decal targets found, but the WebGL renderer is unavailable`)
    return []
  }
  if (!found.length) {
    // No live decal targets on this build (hybrid slots empty; projected
    // decals are excluded from HF's own bake targets by design). Force
    // HF's bake sequence per part with ALL decal materials (incl.
    // projected) and read back — iter32 probe proved this renders the
    // decal art (e.g. wineGlassUniversal on k_0) into a part-UV target.
    console.warn(`[Herosaver] no ${type} decal targets found after probing - forcing per-part decal bake render`)
    try {
      return captureForcedDecalsForBake(getColorBake(), type)
    } catch (err) {
      console.warn(`[Herosaver] forced ${type} decal capture failed:`, err)
      return []
    }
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
  const readableAll = preRead && preRead.length ? preRead : await collectDecalCapture(type)
  // Face decals excluded from forced compositing (iter40): HF's colour
  // bake already contains the face makeup decals (verified live for
  // Masked blue faces); re-compositing the 512px forced capture over
  // them only added smeared/garbled duplicate artwork in island
  // corners. Projected-only decals elsewhere (wine glass) unaffected.
  const readable = readableAll.filter(t => !/^face(Upper)?_/.test(t.key || ''))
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
// Double-model merge (N>=2 skeletons, generalised via ../double-model
// planMerge): characters built from merged models carry one skeleton per
// model with duplicate-name bodies (bodyUpper/bodyLower/face/legs/feet).
// Later models' copies bake collapsed -- iter26 in-tab probes proved no
// three.js matrix path recovers them (skeleton.boneTexture is exactly
// transpose(bone.matrixWorld * boneInverse), FK from bone locals equals
// matrixWorld, and the collapsed bodies' bind positions themselves hold
// only ~1/3 distinct points) -- and z-fight the primary surfaces. Keep
// the primary model's duplicate-name bodies (largest pre-bake face wins
// primary), drop later models' duplicate-name non-kit meshes and any
// collapsed non-primary meshes, keep static/k_/healthy-unique clothing
// from all models. Single-skeleton characters are untouched.
const dropDoubleModelDuplicates = directMeshes => {
  // Assign every mesh to a model group: own skeleton bone0 uuid, else the
  // group of the nearest ancestor bone (static accessories parented to a
  // model's bones belong to that model -- keeping them as 'static' left
  // dropped models' eyes/fingers floating in merged exports).
  const boneGroup = new Map()
  const groupRoot = new Map()
  for (const dm of directMeshes) {
    const sk = dm.mesh && dm.mesh.skeleton
    if (!sk || !sk.bones || !sk.bones[0]) continue
    const key = 'skel:' + sk.bones[0].uuid
    if (!groupRoot.has(key) && sk.bones[0].matrixWorld) {
      const e = sk.bones[0].matrixWorld.elements
      groupRoot.set(key, [e[12], e[14]])
    }
    for (const b of sk.bones) if (b && b.uuid && !boneGroup.has(b.uuid)) boneGroup.set(b.uuid, key)
  }
  const groupOf = dm => {
    const own = skeletonKeyOf(dm)
    if (own !== 'static') return own
    let cur = dm.mesh && dm.mesh.parent
    while (cur) {
      if (cur.uuid && boneGroup.has(cur.uuid)) return boneGroup.get(cur.uuid)
      cur = cur.parent
    }
    return 'static'
  }
  const records = directMeshes.map(dm => ({
    name: dm.name,
    skeletonKey: groupOf(dm),
    srcTris: dm.baked.srcTriCount,
    keptTris: dm.baked.keptTriCount,
    distinctRatio: dm.baked.distinctRatio,
    cenX: dm.min && dm.max ? (dm.min[0] + dm.max[0]) / 2 : undefined,
    cenZ: dm.min && dm.max ? (dm.min[2] + dm.max[2]) / 2 : undefined
  }))
  const plan = planMerge(records)
  // Wrong-island guard gate (iter29r1): only multi-BODY-skeleton
  // characters (a group carrying bodyUpper+face) may ever fill islands.
  // Singleton kit skeletons alone do not count, and single-skeleton
  // exports (Eloise) are therefore constructively unable to fire it.
  const bodyGroups = new Set(records.filter(r => r.name === 'bodyUpper' || r.name === 'face').map(r => r.skeletonKey))
  const multiBodySkeleton = bodyGroups.size >= 2
  for (const dm of directMeshes) dm._multiBodySkeleton = multiBodySkeleton
  const dropSet = new Set(plan.drop.map(d => d.index))
  for (const line of plan.reasons) console.log(`[Herosaver] ${line}`)
  if (plan.groups.filter(k => k !== 'static').length >= 2) {
    const collapsed = plan.drop.filter(d => /collapsed/.test(d.reason))
    if (collapsed.length) {
      console.log('[Herosaver] double-model collapse fallback: dropped collapsed non-primary mesh(es): ' +
        collapsed.map(d => `${d.name || '(unnamed)'} (distinctRatio ${records[d.index].distinctRatio !== undefined ? records[d.index].distinctRatio.toFixed(2) : '?'})`).join(', '))
    }
  }
  for (let i = directMeshes.length - 1; i >= 0; i--) {
    if (dropSet.has(i)) directMeshes.splice(i, 1)
  }
  // No root compensation (iter27 reverted): offset models keep their HF
  // side-by-side positions as a faithful union (planMerge keeps offset
  // duplicates); coincident duplicates were merged above.
}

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
  // The figure bbox must exclude ALL cube-like shells first: some models
  // carry the cage duplicated in two meshes (Luci bust: bodyUpper +
  // torsoBridge) — judging each twin against a "rest" that still contains
  // the other twin makes the volume ratio ~1 and neither is dropped,
  // leaving 12 giant triangles slicing across the model.
  const vols = shells.map(s => s.volume).sort((a, b) => a - b)
  const medianVol = vols.length ? vols[Math.floor(vols.length / 2)] : 0
  const cubeLike = new Set(shells.filter(s => s.volume > 1000 * Math.max(medianVol, 1e-12)))
  const restMin = [Infinity, Infinity, Infinity]
  const restMax = [-Infinity, -Infinity, -Infinity]
  for (const s of shells) {
    if (cubeLike.has(s)) continue
    for (let k = 0; k < 3; k++) {
      if (s.min[k] < restMin[k]) restMin[k] = s.min[k]
      if (s.max[k] > restMax[k]) restMax[k] = s.max[k]
    }
  }
  const dropped = new Set()
  if (Number.isFinite(restMin[0])) {
    const restVol = (restMax[0] - restMin[0]) * (restMax[1] - restMin[1]) * (restMax[2] - restMin[2])
    const diag = Math.hypot(restMax[0] - restMin[0], restMax[1] - restMin[1], restMax[2] - restMin[2])
    const eps = Math.max(1e-6, diag * 1e-6)
    for (const cand of shells) {
      const encloses = cand.min[0] <= restMin[0] + eps && cand.min[1] <= restMin[1] + eps && cand.min[2] <= restMin[2] + eps &&
        cand.max[0] >= restMax[0] - eps && cand.max[1] >= restMax[1] - eps && cand.max[2] >= restMax[2] - eps
      if (encloses && cand.volume > 1000 * Math.max(restVol, 1e-12)) {
        dropped.add(cand)
        console.log(`[Herosaver] dropped cube shell in mesh "${cand.dm.name}" (${cand.tris.length} tris, volume ${cand.volume.toExponential(1)} vs rest ${restVol.toExponential(1)})`)
      }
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
  // Drop zero-area triangles: HeroForge meshes carry collapsed hidden
  // shells (thousands of verts coincident at anchor points on the torso —
  // bodyUpper/mesh_14 in the Luci bust, same clusters exist in official
  // exports). Those triangles render nothing but bloat the file and leave
  // anchor verts for the compaction below to clean up.
  {
    let droppedDegen = 0
    for (const dm of directMeshes) {
      const b = dm.baked
      if (!b.indices.length || !b.positions) continue
      const kept = []
      for (let t = 0; t < b.indices.length; t += 3) {
        const pa = b.indices[t] * 3
        const pb = b.indices[t + 1] * 3
        const pc = b.indices[t + 2] * 3
        const d2 = (i, j) => {
          const dx = b.positions[i] - b.positions[j]
          const dy = b.positions[i + 1] - b.positions[j + 1]
          const dz = b.positions[i + 2] - b.positions[j + 2]
          return dx * dx + dy * dy + dz * dz
        }
        if (d2(pa, pb) < 1e-12 || d2(pb, pc) < 1e-12 || d2(pc, pa) < 1e-12) { droppedDegen++; continue }
        kept.push(b.indices[t], b.indices[t + 1], b.indices[t + 2])
      }
      if (kept.length !== b.indices.length) b.indices = new Uint32Array(kept)
    }
    if (droppedDegen) console.log(`[Herosaver] dropped ${droppedDegen} degenerate (zero-area) triangles`)
  }
  // Compact away vertices no kept triangle references (the dropped cube's
  // corners): left in place they poison the GLB accessor bounds (span
  // ~12000 around a ~5-unit figure) even though no triangle renders.
  for (const dm of directMeshes) {
    const b = dm.baked
    if (!b.indices.length || !b.positions) continue
    const vertCount = Math.floor(b.positions.length / 3)
    const remap = new Int32Array(vertCount).fill(-1)
    const order = []
    for (const vi of b.indices) {
      if (remap[vi] < 0) { remap[vi] = order.length; order.push(vi) }
    }
    if (order.length === vertCount) continue
    const slice = (arr, size) => {
      if (!arr) return arr
      const out = new arr.constructor(order.length * size)
      for (let n = 0; n < order.length; n++) {
        const o = order[n] * size
        for (let k = 0; k < size; k++) out[n * size + k] = arr[o + k]
      }
      return out
    }
    b.positions = slice(b.positions, 3)
    b.normals = slice(b.normals, 3)
    b.uvs = slice(b.uvs, 2)
    b.tangents = slice(b.tangents, 4)
    b.indices = Uint32Array.from(b.indices, vi => remap[vi])
  }
}

// Atlas crop helpers (top level: shared by both exporters). Crops are
// cached per source canvas (WeakMap) + rect + label: many parts share
// rects, and the GLB builder also dedupes identical data URIs.
const cropCache = new WeakMap()
const cropCanvas = (src, rect, label, repackPhysical = false, normalizeEmissive = false, roughFloor = 112, metalScale = 1, roughSet = 0) => {
  if (!src || !rect) return null
  let perSrc = cropCache.get(src)
  if (!perSrc) { perSrc = new Map(); cropCache.set(src, perSrc) }
  const key = label + '|' + rect.join(',') + '|' + (repackPhysical ? 'repack' + roughFloor + 'm' + metalScale + 's' + roughSet : '') + (normalizeEmissive ? '|norm' : '')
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
    // Roughness floor (112/255 ≈ 0.44): HF roughness texels are stylised
    // lows that mirror-sharpen in Blender's GGX — white glints crawling
    // over hair strands and facet bumps on armour/pauldron segments
    // where HF shows smooth painted surfaces. The floor softens
    // highlights to broad epoxy sheen without flattening the variation.
    const ctx = out.getContext('2d')
    const image = ctx.getImageData(0, 0, out.width, out.height)
    const data = image.data
    for (let k = 0; k < data.length; k += 4) {
      const rough = data[k]
      const metal = data[k + 1]
      data[k] = 255
      data[k + 1] = rough === 0 && metal === 0 ? 255 : (roughSet > 0 ? roughSet : Math.max(rough, roughFloor))
      data[k + 2] = Math.round(metal * metalScale)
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

// Per-texel sheen crops from the physical atlas alpha channel (HF packs
// sheenFactor in physical A — shaderkit physicalResponse.a). The opaque
// physical canvas forces A=255, so this reads the raw pixel array.
// Cached per source pixel array + rect (many meshes share rects).
const sheenCropCache = new WeakMap()
const sheenCropUrl = (pixels, pw, ph, rect) => {
  if (!pixels || !rect || !pw || !ph) return null
  let perSrc = sheenCropCache.get(pixels)
  if (!perSrc) { perSrc = new Map(); sheenCropCache.set(pixels, perSrc) }
  const key = rect.join(',')
  if (perSrc.has(key)) return perSrc.get(key)
  const [ox, oy, sx, sy] = rect
  const x0 = Math.max(0, Math.min(pw - 1, Math.floor(ox * pw)))
  const y0 = Math.max(0, Math.min(ph - 1, Math.floor(oy * ph)))
  const x1 = Math.max(x0 + 1, Math.min(pw, Math.ceil((ox + sx) * pw)))
  const y1 = Math.max(y0 + 1, Math.min(ph, Math.ceil((oy + sy) * ph)))
  const out = document.createElement('canvas')
  out.width = x1 - x0
  out.height = y1 - y0
  const ctx = out.getContext('2d')
  const image = ctx.createImageData(out.width, out.height)
  const data = image.data
  for (let yy = 0; yy < out.height; yy++) {
    for (let xx = 0; xx < out.width; xx++) {
      const a = pixels[((y0 + yy) * pw + (x0 + xx)) * 4 + 3]
      const o = (yy * out.width + xx) * 4
      data[o] = a; data[o + 1] = a; data[o + 2] = a; data[o + 3] = 255
    }
  }
  ctx.putImageData(image, 0, 0)
  const url = out.toDataURL('image/png')
  perSrc.set(key, url)
  return url
}

const cropUrlCache = new WeakMap()
const cropUrl = (src, rect, label, repackPhysical = false, normalizeEmissive = false, roughFloor = 112, metalScale = 1, roughSet = 0) => {
  const el = cropCanvas(src, rect, label, repackPhysical, normalizeEmissive, roughFloor, metalScale, roughSet)
  if (!el) return null
  let perSrc = cropUrlCache.get(src)
  if (!perSrc) { perSrc = new Map(); cropUrlCache.set(src, perSrc) }
  const key = label + '|' + (rect ? rect.join(',') : 'full') + '|' + (repackPhysical ? 'repack' + roughFloor + 'm' + metalScale + 's' + roughSet : '') + (normalizeEmissive ? '|norm' : '')
  if (!perSrc.has(key)) perSrc.set(key, el.toDataURL('image/png'))
  return perSrc.get(key)
}

// Glass projected-decal texel fix (iter38): glassware atlas rects carry
// the projected wine decal as saturated-red texels with alpha~0 (HF
// composites it in-shader; the bake stores RGB + ~no alpha), and the
// transparent gaps between UV shapes are near-black. Under a BLEND
// material the wine texels vanish and gap interpolation holes show the
// bowl's backface triangulation as diamond-shard facets. Fix in place:
// red-dominant texels become opaque (the decal), near-black transparent
// texels fill with the mean opaque colour (gap dilation). Coloured
// transparent texels (true glass translucency) are left untouched.
const fixGlassDecalTexels = imageData => {
  const data = imageData.data
  let sr = 0, sg = 0, sb = 0, n = 0
  for (let k = 0; k < data.length; k += 4) {
    if (data[k + 3] >= 200) { sr += data[k]; sg += data[k + 1]; sb += data[k + 2]; n++ }
  }
  if (!n) return
  const mr = Math.round(sr / n), mg = Math.round(sg / n), mb = Math.round(sb / n)
  for (let k = 0; k < data.length; k += 4) {
    const r = data[k], g = data[k + 1], b = data[k + 2], a = data[k + 3]
    if (r > 150 && g < 110 && b < 110 && r - g > 70) { data[k + 3] = 255; continue }
    if (a < 128 && Math.max(r, g, b) < 24) { data[k] = mr; data[k + 1] = mg; data[k + 2] = mb; data[k + 3] = 255 }
  }
}

// Glass alpha shaping (iter41/43/44/45/46): single-region glassware
// (wine glass) renders as HeroForge frosty glass — outer shell
// frosty translucent (texel alpha ~0.8, roughness 0.35, clearcoat,
// single-sided), inner shell opaque single-sided (shell split in
// splitGlassShellRegions): inner triangles then depth-sort behind
// the outer wall instead of painting over it at the lip (teeth), and
// no backface diamonds through the bowl. Wine texels opaque red on
// the outer surface only (inner wall texels are blank). Applied
// after fixGlassDecalTexels.
const shapeGlassAlpha = imageData => {
  const data = imageData.data
  for (let k = 0; k < data.length; k += 4) {
    const r = data[k], g = data[k + 1], b = data[k + 2]
    const isWine = r > 150 && g < 110 && b < 110 && r - g > 70
    data[k + 3] = isWine ? 255 : 204
  }
}

// Glass decal band merge (iter39): a glass mesh's projected decal
// (wine) tris are colour-assigned to a misc paint and shipped as a
// separate prim whose boundary follows triangle edges — a sawtooth
// ribbon. Merge misc (+ stray <1%) regions into the glass region so
// the decal renders from texels (island wine texels, made opaque by
// fixGlassDecalTexels) with a texture-smooth boundary; major regions
// (hammer metal frame) stay split. Preserves regions.triEntry.
const mergeGlassDecalRegions = regions => {
  if (!regions || regions.length < 2) return regions
  const glassReg = regions.find(r => r.entry && r.entry.surface === 'glass')
  if (!glassReg) return regions
  const total = regions.reduce((s, r) => s + r.indices.length, 0)
  if (!total) return regions
  const mergeable = regions.filter(r => r !== glassReg && ((r.entry && r.entry.surface === 'misc') || r.indices.length < total * 0.01))
  if (!mergeable.length) return regions
  const merged = new Uint32Array(glassReg.indices.length + mergeable.reduce((s, r) => s + r.indices.length, 0))
  let o = 0
  merged.set(glassReg.indices, o); o += glassReg.indices.length
  for (const r of mergeable) { merged.set(r.indices, o); o += r.indices.length }
  glassReg.indices = merged
  const out = regions.filter(r => r === glassReg || !mergeable.includes(r))
  out.triEntry = regions.triEntry
  return out
}

// Glass shell split (iter46): split a merged glass region into outer
// shell (face normals point away from the mesh centroid) and inner
// shell (face normals point toward it). Outer renders frosty
// transparent single-sided; inner renders opaque single-sided, so
// inner-wall triangles depth-sort correctly behind the outer wall
// instead of painting over it at the lip (transparent-pass teeth).
// Regions keep the glass entry; region.glassInner marks the inner
// shell for material selection. Preserves regions.triEntry.
const splitGlassShellRegions = (regions, dm) => {
  if (!regions || regions.length < 1 || !dm || !dm.baked || !dm.baked.positions) return regions
  const gi = regions.findIndex(r => r.entry && r.entry.surface === 'glass')
  if (gi < 0) return regions
  const pa = dm.baked.positions
  let cx = 0, cy = 0, cz = 0
  const nv = Math.floor(pa.length / 3)
  for (let i = 0; i < nv; i++) { cx += pa[i * 3]; cy += pa[i * 3 + 1]; cz += pa[i * 3 + 2] }
  if (nv) { cx /= nv; cy /= nv; cz /= nv }
  const glassReg = regions[gi]
  const ia = glassReg.indices
  const outerIdx = []
  const innerIdx = []
  for (let t = 0; t + 2 < ia.length; t += 3) {
    const a = ia[t] * 3, b = ia[t + 1] * 3, c = ia[t + 2] * 3
    const ux = pa[b] - pa[a], uy = pa[b + 1] - pa[a + 1], uz = pa[b + 2] - pa[a + 2]
    const vx = pa[c] - pa[a], vy = pa[c + 1] - pa[a + 1], vz = pa[c + 2] - pa[a + 2]
    const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx
    const tx = (pa[a] + pa[b] + pa[c]) / 3 - cx, ty = (pa[a + 1] + pa[b + 1] + pa[c + 1]) / 3 - cy, tz = (pa[a + 2] + pa[b + 2] + pa[c + 2]) / 3 - cz
    const dot = fx * tx + fy * ty + fz * tz
    ;(dot >= 0 ? outerIdx : innerIdx).push(ia[t], ia[t + 1], ia[t + 2])
  }
  if (!outerIdx.length || !innerIdx.length) return regions
  const outerReg = { ...glassReg, indices: new Uint32Array(outerIdx), glassInner: false }
  const innerReg = { ...glassReg, indices: new Uint32Array(innerIdx), glassInner: true }
  const out = [...regions.slice(0, gi), outerReg, innerReg, ...regions.slice(gi + 1)]
  out.triEntry = regions.triEntry
  return out
}

const canvasIsBlack = el => {
  if (!el) return true
  const data = el.getContext('2d').getImageData(0, 0, el.width, el.height).data
  for (let k = 0; k < data.length; k += 4) {
    if (data[k] > 8 || data[k + 1] > 8 || data[k + 2] > 8) return false
  }
  return true
}

// Face-sampled mean RGB for a mesh: sample triangle-centroid UVs (mapped
// through rect when given, else the element is already the crop) instead
// of judging the whole rect, whose padding/background texels can read
// black (or paint-coloured) while the actual surface texels differ --
// the double-model chestOuter case: its rect is black in the primary
// model's atlas but tan/green in its own. Returns {r,g,b,max} or null
// when there is nothing to sample.
const faceSampledMeanRGB = (data, W, H, dm, rect) => {
  if (!data || !dm || !dm.baked || !dm.baked.uvs || !dm.baked.indices || !dm.baked.indices.length) return null
  const { uvs, indices } = dm.baked
  const step = Math.max(3, Math.floor(indices.length / 3000) * 3)
  let sr = 0; let sg = 0; let sb = 0; let n = 0
  for (let i = 0; i + 2 < indices.length; i += step) {
    let u = 0; let v = 0
    for (let c = 0; c < 3; c++) {
      const vi = indices[i + c] * 2
      u += uvs[vi]; v += uvs[vi + 1]
    }
    u /= 3; v /= 3
    const au = rect ? rect[0] + u * rect[2] : u
    const av = rect ? rect[1] + v * rect[3] : v
    const x = Math.min(W - 1, Math.max(0, Math.floor(au * W)))
    const y = Math.min(H - 1, Math.max(0, Math.floor(av * H)))
    const o = (y * W + x) * 4
    sr += data[o]; sg += data[o + 1]; sb += data[o + 2]; n++
  }
  if (!n) return null
  const r = sr / n; const g = sg / n; const b = sb / n
  return { r, g, b, max: Math.max(r, g, b) }
}

// Wrong-island guard lives in ../double-model (pure islandDistanceToStops /
// isWrongIsland, unit-tested): face texels far from every paint stop mean
// the rect sampled a foreign island -- treat like a black island.

// Black-crop decision for a cropped colour canvas: face-sampled first
// (surface texels only), whole-crop scan as fallback when the mesh has
// no sampleable UVs/indices. Also fires on wrong islands (iter29r1):
// face texels far from every paint stop in a MULTI-body-skeleton
// character mean the rect sampled a foreign island, so the caller falls
// back to alt texture / flat paint colour instead of baking the foreign
// texels. Single-skeleton exports can never fire (isWrongIsland gate),
// and anatomy/eyes are excluded by name. Needs paint entries, so callers
// pass them via dm._paintEntries when available.
const cropLooksBlack = (el, dm, ents) => {
  if (!el) return true
  const data = el.getContext('2d').getImageData(0, 0, el.width, el.height).data
  const sampled = faceSampledMeanRGB(data, el.width, el.height, dm, null)
  if (sampled) {
    if (sampled.max <= 8) return true
    const paintEnts = ents || dm._paintEntries
    if (paintEnts && isWrongIsland(sampled, paintEnts, { name: dm.name, multiBodySkeleton: dm._multiBodySkeleton })) return true
    return false
  }
  return canvasIsBlack(el)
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
      if (/iris|sclera|normal|occlusion|rough|metal|\bao\b|specular|height|displacement|atlas|clut/i.test(uname)) continue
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
  let physicalRawPixels = null
  let pw = 0
  let ph = 0
  if (physicalTarget && physicalTarget.texture) {
    physicalCanvas = readTargetToCanvasOpaque(physicalTarget)
    pw = physicalCanvas.width
    ph = physicalCanvas.height
    physicalPixels = physicalCanvas.getContext('2d').getImageData(0, 0, pw, ph).data
    // Raw pixels with true alpha (sheen lives in physical A; the opaque
    // canvas above forces A=255 and would destroy it).
    try {
      const renderer = window.CK.renderManager.renderer
      physicalRawPixels = new Uint8Array(pw * ph * 4)
      renderer.readRenderTargetPixels(physicalTarget, 0, 0, pw, ph, physicalRawPixels)
    } catch (e) { physicalRawPixels = null }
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

  // Merged double-model characters: later models sample their own
  // (orphaned) bake targets, not the main ones above. Collect those
  // atlases by framebuffer readback so their meshes crop/score from
  // their own paint instead of black/foreign rects in the main atlas.
  const mainUuids = {
    colorAtlasMap: colorTarget.texture ? colorTarget.texture.uuid : null,
    physicalAtlasMap: physicalTarget && physicalTarget.texture ? physicalTarget.texture.uuid : null,
    emissiveAtlasMap: bake && bake.targetsRGBA && bake.targetsRGBA.emissive && bake.targetsRGBA.emissive.texture ? bake.targetsRGBA.emissive.texture.uuid : null
  }
  const altAtlases = collectAltAtlases(mainUuids)

  // Per-model decal compositing into alt canvases (iter32): alt-model
  // parts (wine glass etc.) never received decals because compositing
  // only targets the main canvas at main-layout rects. Force-render
  // each alt bake's decal materials and composite them at the rects
  // of meshes sampling that canvas.
  try {
    const bakeByColorUuid = new Map()
    for (const { bake } of getDecalBakes()) {
      const bt = bake && bake.atlasBaker && bake.atlasBaker.targetsRGBA && bake.atlasBaker.targetsRGBA.color && bake.atlasBaker.targetsRGBA.color.texture
      if (bt && bt.uuid) bakeByColorUuid.set(bt.uuid, bake)
    }
    for (const [uuid, altCanvas] of altAtlases.colorByUuid.entries()) {
      const bake = bakeByColorUuid.get(uuid)
      if (!bake) continue
      const targets = captureForcedDecalsForBake(bake, 'color').filter(t => !/^face(Upper)?_/.test(t.key || ''))
      if (!targets.length) continue
      const rects = {}
      character.traverse(m => {
        if (!m.name || rects[m.name]) return
        const mat = Array.isArray(m.material) ? m.material[0] : m.material
        const u = mat && mat.uniforms
        const t = u && u.colorAtlasMap && u.colorAtlasMap.value
        if (!t || t.uuid !== uuid) return
        const rv = u.uvPosScl && u.uvPosScl.value
        const arr = rv && rv.toArray ? rv.toArray() : rv
        if (arr && arr.length >= 4) rects[m.name] = [arr[0], arr[1], arr[2], arr[3]]
      })
      const actx2 = altCanvas.getContext('2d')
      const image = actx2.getImageData(0, 0, altCanvas.width, altCanvas.height)
      const result = compositeDecalPixels({ data: image.data, width: altCanvas.width, height: altCanvas.height, targets, rects, additive: false })
      if (result.changedPixels) actx2.putImageData(image, 0, 0)
      console.log(`[Herosaver] alt-atlas decals (${uuid.slice(0, 8)}): drawn=${result.drawn}, changed pixels=${result.changedPixels}`)
    }
  } catch (e) {
    console.warn('[Herosaver] alt-atlas decal compositing failed:', e)
  }

  return { canvas, physicalCanvas, physicalPixels, physicalRawPixels, pw, ph, emissiveCanvas, occlusionCanvas, atlasLayout, altAtlases }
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

  // Paint def lookup with optional source-character data (merged
  // double/triple-model characters carry one paint table per source
  // model in character.data.allChildren; the same paint id means a
  // different paint in each child, so per-instance resolution must look
  // in that child's shader table first).
  const paintDef = (id, sourceData) => {
    const src = sourceData && sourceData.shaders ? sourceData.shaders[id] : null
    return src || localShaders[id] || catalog[id] || userPaints[id] || null
  }

  const surfaceNameOf = (id, sourceData) => {
    const def = paintDef(id, sourceData)
    const surface = def && def.surfaceID !== undefined && surfaces[def.surfaceID]
    return (surface && surface.name) || (def && typeof def.surface === 'string' && def.surface) || null
  }

  const idsFromData = (data, meshName) => {
    const ids = []
    if (!data) return ids
    const paints = (data.paints && data.paints[meshName]) || {}
    for (const k in paints) if (typeof paints[k] === 'number' && paints[k] >= 0) ids.push(paints[k])
    const byIntent = (data.paintByIntent && data.paintByIntent[meshName]) || {}
    for (const k in byIntent) {
      const v = byIntent[k]
      if (Array.isArray(v) && v[0] >= 0) ids.push(v[0])
    }
    return ids
  }

  const meshPaintIds = meshName => idsFromData(character.data, meshName)

  // Per-instance paint candidates (iter30): root paints plus every
  // merged child's paints for this mesh name, resolved against that
  // child's own shader table. Dominant/split scoring then picks each
  // mesh instance's own paints (e.g. Ocean Black Cloak on the first
  // model's chestOuter) instead of another model's union paints
  // (Blackhorn on everything). Single-skeleton characters have one
  // child (themselves) in allChildren, deduped to the previous list.
  const meshPaintEntries = dm => {
    const datas = [character.data]
    const all = (character.data && character.data.allChildren) || {}
    for (const k in all) {
      const c = all[k]
      if (c && c !== character.data && c.paints) datas.push(c)
    }
    const out = []
    for (const data of datas) {
      for (const id of idsFromData(data, dm.name)) out.push(paintEntry(id, data))
    }
    return dedupePaintCandidates(out)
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

  const paintEntry = (id, sourceData) => {
    const def = paintDef(id, sourceData) || {}
    const name = def.name || ('paint_' + id)
    const avg = arr => Array.isArray(arr) && arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : null
    const surface = surfaceNameOf(id, sourceData)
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
      // Gradient-stop physical arrays (def.rough/def.metal per stop):
      // bake texels interpolate these per gradient position, so zone
      // scoring must use distance to the stop set, not the average --
      // averaging penalizes gradient paints (Bodysuit rough
      // [0.48,0.76,0.34]) against flat paints (Rune Trim 0.4) and
      // misassigns their zones to shiny metal.
      roughArr: Array.isArray(def.rough) ? def.rough.filter(v => typeof v === 'number') : [],
      metalArr: Array.isArray(def.metal) ? def.metal.filter(v => typeof v === 'number') : [],
      metallic: metal === null ? fallback.metallic : metal,
      roughness: rough === null ? fallback.roughness : rough,
      clearcoat: fallback.clearcoat,
      sheen: sheen === null ? 0 : sheen,
      alpha: alpha !== null && alpha < 0.999 && (TRANSPARENT_SURFACES.has(surface) || (def && def.translucent)) ? alpha : 1,
      emissive,
      stops
    }
  }

  return { paintDef, surfaceNameOf, meshPaintIds, paintEntry, meshPaintEntries }
}

// Export the character (v1 exact, restored from 93e593b pre-families build): with exact geometry and direct-exporter materials:
// verbatim attributes per mesh (skinning/morphs baked for pose only —
// no process transform, no subdivision, no part offset), one primitive
// per paint region for multi-paint meshes (direct's split: hammer glass
// pane and metal frame in one mesh need different alpha/PBR), and
// per-mesh textures cropped from the baked atlases by the mesh's own
// uvPosScl rect (decals/paint detail read far better cropped in Blender
// than sampled from the shared atlas at minification).
// The other glTF-required conversions remain: world-space bake (node
// transforms flattened), Z-up to Y-up, and physical-atlas channel repack.
window.saveGlbExactV1 = async () => {
  refreshCharacter()
  if (!character) {
    console.warn('[Herosaver] CK.character not ready yet - open the character editor and retry')
    return
  }
  const base = getFileBase()
  const mirroredPose = !!character.data.mirroredPose
  const atlases = await prepareAtlases()
  if (!atlases) return
  const { canvas, pw, ph, emissiveCanvas, occlusionCanvas, atlasLayout } = atlases
  let { physicalCanvas, physicalPixels, physicalRawPixels } = atlases
  // Per-mesh atlas selection for merged double-model characters: later
  // models sample their own bake targets (see collectAltAtlases), so
  // colour/physical/emissive sampling must switch source canvas per
  // mesh. Empty alt maps (single-skeleton) make every pick the main set.
  const altAtlases = atlases.altAtlases || null
  const meshTexUuid = (dm, uname) => {
    try {
      const t = dm.mesh && dm.mesh.material && dm.mesh.material.uniforms && dm.mesh.material.uniforms[uname] && dm.mesh.material.uniforms[uname].value
      return t && t.uuid
    } catch (e) { return null }
  }
  const colorCanvasFor = dm => eyeCanvasOverrides.get(dm.mesh) || (altAtlases && altAtlases.colorByUuid.get(meshTexUuid(dm, 'colorAtlasMap'))) || canvas
  const physSetFor = dm => (altAtlases && altAtlases.physicalByUuid.get(meshTexUuid(dm, 'physicalAtlasMap'))) || { canvas: physicalCanvas, pixels: physicalPixels, rawPixels: physicalRawPixels, width: pw, height: ph }
  const emissiveCanvasFor = dm => (altAtlases && altAtlases.emissiveByUuid.get(meshTexUuid(dm, 'emissiveAtlasMap'))) || emissiveCanvas
  const rects = atlasLayout.rects || {}
  const { meshPaintIds, paintEntry, meshPaintEntries } = makePaintHelpers()

  // Let render frames run so HF skeleton pose matrices are current after
  // the atlas rebake (double-model characters carry two skeletons; baking
  // against stale bone matrices collapsed one body's vertices into
  // degenerate drops and lost its side-by-side offset entirely), then
  // force a scene-wide matrix update before collecting meshes.
  await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)))
  try { CK.scene.updateMatrixWorld(true) } catch (e) {}
  // Collect meshes exactly as they are in the scene (index/UVs verbatim).
  character.updateMatrixWorld(true)
  const directMeshes = []
  character.traverse(mesh => {
    const geometry = mesh.geometry
    if (!geometry || !(geometry.attributes && geometry.attributes.position)) return
    let baked
    try {
      baked = bakeDirectGeometry(mesh, mirroredPose)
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

  dropDoubleModelDuplicates(directMeshes)
  dropCubeShells(directMeshes)

  // Mean metalness/roughness over a mesh's triangles, sampled from the raw
  // physical atlas at the triangles' atlas UVs.
  const meshStats = dm => {
    const ps = physSetFor(dm)
    if (!ps.pixels || !dm.baked.uvs || !dm.rect) return null
    const { uvs, indices } = dm.baked
    const rect = dm.rect
    const pw2 = ps.width; const ph2 = ps.height; const physPx = ps.pixels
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
      const x = Math.min(pw2 - 1, Math.max(0, Math.floor(u * pw2)))
      const y = Math.min(ph2 - 1, Math.max(0, Math.floor(v * ph2)))
      const o = (y * pw2 + x) * 4
      rough += physPx[o]
      metal += physPx[o + 1]
      n++
    }
    return n ? { meanMetal: metal / n / 255, meanRough: rough / n / 255 } : null
  }

  // Face-sampled degenerate-physical check: if every checked mesh samples
  // rough~1/metal~0, the physical target is not a usable map in this
  // packing — drop it and let paint scalars drive PBR.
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
      console.warn(`[Herosaver exact v1] physical atlas is degenerate at face UVs (${checked}/${checked} meshes rough~1/metal~0) - falling back to paint scalar PBR`)
      physicalCanvas = null
      physicalPixels = null
      physicalRawPixels = null
    }
  }

  // Dominant paint per mesh (mean atlas colour, brightness-normalised):
  // entries[0] is arbitrary object-key order, and multi-paint meshes need
  // the paint that actually covers most of the surface for alpha/PBR.
  const colorDataCache = new Map()
  const colorSetFor = dm => {
    const c = colorCanvasFor(dm)
    let s = colorDataCache.get(c)
    if (!s) {
      s = { data: c.getContext('2d').getImageData(0, 0, c.width, c.height).data, W: c.width, H: c.height }
      colorDataCache.set(c, s)
    }
    return s
  }
  const dominantPaint = (dm, entries) => {
    if (!dm.baked.uvs || !dm.rect || !entries.length) return null
    const { uvs, indices } = dm.baked
    const rect = dm.rect
    const cs = colorSetFor(dm)
    const colorData = cs.data
    const W = cs.W
    const H = cs.H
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

  // Split a mesh's triangles by dominant paint (colour-matched per
  // triangle against paint stops, as the direct exporter did). HeroForge
  // meshes span multiple paints (e.g. the hammer head is glass pane +
  // metal frame in one mesh): one material for the whole mesh forces a
  // single alpha/emissive/sheen choice and breaks the pane. Returns null
  // when there is only one paint region or no usable stops. Geometry is
  // untouched — regions only partition the index buffer.
  const splitByPaint = (dm, entries, fallbackEntry) => {
    if (!dm.baked.uvs || !dm.rect || !entries.some(e => e.stops && e.stops.length)) return null
    const { uvs, indices } = dm.baked
    const rect = dm.rect
    const cs = colorSetFor(dm)
    const colorData = cs.data
    const W = cs.W
    const H = cs.H
    const norm = c => {
      const m = Math.max(c[0], c[1], c[2], 1e-6)
      return [c[0] / m, c[1] / m, c[2] / m]
    }
    const stopsN = entries.map(e => (e.stops || []).map(norm))
    const byEntry = new Map()
    const triEntryAll = []
    // Coherence gate: count shared edges whose two triangles landed in
    // different regions. Patterned cloth (shirt panels) colour-matches
    // essentially randomly per triangle (60% transitions measured on
    // chest) and renders as a faceted patchwork; coherent splits
    // (hammer glass vs metal: <1%) pass easily.
    const edgeOwner = new Map()
    let sharedEdges = 0
    let transitions = 0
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
      triEntryAll.push(entry)
      let arr = byEntry.get(entry)
      if (!arr) { arr = []; byEntry.set(entry, arr) }
      arr.push(indices[i], indices[i + 1], indices[i + 2])
      for (let c = 0; c < 3; c++) {
        const a = indices[i + c]
        const b = indices[i + ((c + 1) % 3)]
        const key = a < b ? a + '_' + b : b + '_' + a
        const owner = edgeOwner.get(key)
        if (owner === undefined) edgeOwner.set(key, entry)
        else {
          sharedEdges++
          if (owner !== entry) transitions++
        }
      }
    }
    if (byEntry.size <= 1) return null
    // Alpha-mixed meshes (transparent glass + opaque frame in one mesh)
    // must split even when region boundaries speckle: a single material
    // cannot be both transparent and opaque, so the gate never rejects
    // them (Eloise transparent arm at 8.5% collapsed to opaque bronze).
    const alphas = entries.map(e => (e.alpha === undefined || e.alpha === null) ? 1 : e.alpha)
    const mixedAlpha = alphas.some(a => a < 0.5) && alphas.some(a => a >= 0.5)
    if (!mixedAlpha && sharedEdges && transitions / sharedEdges > 0.05) {
      console.log(`[Herosaver exact v1] paint split rejected for "${dm.name}" (${byEntry.size} regions, ${(100 * transitions / sharedEdges).toFixed(1)}% region-edge transitions - speckle, using single material)`)
      return null
    }
    const regs = [...byEntry.entries()].map(([entry, idx]) => ({ entry, indices: new Uint32Array(idx) }))
    regs.triEntry = triEntryAll
    return regs
  }

  const meshDatas = []
  const droppedUnpainted = []
  for (const dm of directMeshes) {
    if (!dm.baked.indices.length) continue
    const entries = meshPaintEntries(dm)
    // Drop unnamed, unpainted shells: HF secondary body shells with no
    // entry in character.data.paints/paintByIntent (exporter-synthesised
    // mesh_* names). They duplicate skin/clothing surfaces underneath —
    // deleting them leaves the model complete (verified in Blender) —
    // but sample atlas texels meant for internal islands, which read as
    // black bands/shards on the neck in Blender (user-verified: the
    // preview character has no such markings). Named parts with no
    // paints (e.g. the base label) are kept.
    if (!dm.mesh.name && entries.length === 0) { droppedUnpainted.push(dm.name); continue }
    const stats = meshStats(dm)
    const meanMetal = stats ? stats.meanMetal : 0
    const isMetalResponse = meanMetal >= 0.4
    // Eyeballs only (eyeL/eyeR/eye names) — /^eye/ also caught eyebrows.
    const isEye = dm.name === 'eyeL' || dm.name === 'eyeR' || /^eyes?$/i.test(dm.name)
    const isTeeth = /teeth/i.test(dm.name)
    let pbr = null
    if (isEye) {
      const fp = familyPbr('eyes')
      pbr = { name: 'eyes', surface: 'eye', metallic: fp.metallic, roughness: fp.roughness, clearcoat: fp.clearcoat, sheen: 0, alpha: 1, emissive: null, stops: [] }
    } else if (isTeeth) {
      const fp = familyPbr('teeth')
      pbr = { name: 'teeth', surface: 'teeth', metallic: fp.metallic, roughness: fp.roughness, clearcoat: fp.clearcoat, sheen: 0, alpha: 1, emissive: null, stops: [] }
    } else {
      pbr = (entries.length > 1 ? dominantPaint(dm, entries) : null) || entries[0] || null
    }
    if (!pbr) {
      const family = meanMetal >= 0.6 ? 'metal' : (stats && stats.meanRough >= 0.75 ? 'cloth' : 'plastic')
      const fp = familyPbr(family)
      pbr = { name: family, surface: family, metallic: fp.metallic, roughness: fp.roughness, clearcoat: fp.clearcoat, sheen: 0, alpha: 1, emissive: null, stops: [] }
    }
    const hasUv = !!dm.baked.uvs
    if (hasUv && !dm.rect) {
      console.warn(`[Herosaver exact v1] no atlas rect for mesh "${dm.name}" - using flat paint colour fallback`)
    }

    // --- Textures: per-mesh crops from the baked atlases (direct exporter's
    // material treatment — decals/paint detail survive Blender's mip
    // filtering far better cropped than sampled from the shared atlas,
    // where neighbouring rects bleed into each part at minification).
    const dmColorCanvas = colorCanvasFor(dm)
    const colorEl = hasUv ? cropCanvas(dmColorCanvas, dm.rect, 'color') : null
    // Glass decal texel fix (iter38, see fixGlassDecalTexels): wine-red
    // projected decal texels opaque + black gap fill, before any URL
    // caching/sampling below. Idempotent on the shared cached crop.
    // Alpha shaping (iter41) only for single-region glass meshes.
    if (colorEl && entries.some(e => e.surface === 'glass')) {
      const gctx = colorEl.getContext('2d')
      const gimg = gctx.getImageData(0, 0, colorEl.width, colorEl.height)
      fixGlassDecalTexels(gimg)
      let singleGlass = entries.length === 1 && entries[0].surface === 'glass'
      if (!singleGlass && entries.length > 1 && dm.name !== 'face' && dm.name !== 'faceUpper') {
        try {
          const regs0 = splitByPaint(dm, entries, dominantPaint(dm, entries) || entries[0])
          const regs = regs0 ? mergeGlassDecalRegions(regs0) : null
          singleGlass = !!(regs && regs.length === 1 && regs[0].entry && regs[0].entry.surface === 'glass')
        } catch (e) {}
      }
      if (singleGlass) shapeGlassAlpha(gimg)
      gctx.putImageData(gimg, 0, 0)
    }
    let baseImage = null
    let croppedBase = false
    dm._paintEntries = entries
    if (colorEl && !cropLooksBlack(colorEl, dm)) {
      baseImage = cropUrl(dmColorCanvas, dm.rect, 'color')
      croppedBase = true
    } else if (colorEl) {
      // Face-sampled all-black colour crop (e.g. the base disc): design
      // lives in alpha, else fall back to a shader texture uniform, then
      // flat paint colour. Alpha-pattern decode is gated off meshes
      // carrying paint stops (painted clothing is never an alpha disc);
      // altTextureDataUrl excludes CLUT maps explicitly.
      const decoded = (pbr.stops && pbr.stops.length) ? null : decodeAlphaPatternCrop(colorEl)
      baseImage = decoded || altTextureDataUrl(dm.mesh)
    } else if (hasUv) {
      baseImage = altTextureDataUrl(dm.mesh)
    }
    // Roughness floor: raw HF texels generally (floors flattened texel
    // variation into iffy/plastic textures — user-verified), except hair
    // meshes where strand glints need softening (0.78 floor, hair only).
    const roughFloor = pbr.surface === 'hair' ? 200 : 0
    // Body meshes carry metal paint zones in their physical texels
    // (breast plates mirror the env silver while the opposite plate
    // stays diffuse-dark — user-visible left/right colour mismatch).
    // Scale metalness texels down on body meshes only, preserving ratios.
    const metalScale = (dm.name === 'bodyUpper' || dm.name === 'bodyLower' || dm.name === 'chest' || dm.name === 'torsoBridge') ? 0.35 : 1
    const physSet = physSetFor(dm)
    const physicalUrl = hasUv ? cropUrl(physSet.canvas, dm.rect, 'physical', true, false, roughFloor, metalScale) : null
    // Per-texel sheen from physical atlas A (HF shader packs sheenFactor
    // there; our repack drops A into the metallicRoughness texture).
    const sheenUrl = hasUv ? sheenCropUrl(physSet.rawPixels, physSet.width, physSet.height, dm.rect) : null
    const occlusionUrl = hasUv ? cropUrl(occlusionCanvas, dm.rect, 'occlusion') : null
    const normalUrl = normalMapDataUrl(dm.mesh)
    // Mean alpha of the colour crop: if mostly opaque, transparent
    // regions need an explicit alpha factor (below); if the texels
    // already carry low alpha, the texture provides transparency.
    let cropAlphaMean = 255
    if (croppedBase && colorEl) {
      const ad = colorEl.getContext('2d').getImageData(0, 0, colorEl.width, colorEl.height).data
      let sum = 0; let n = 0
      for (let k = 3; k < ad.length; k += 64) { sum += ad[k]; n++ }
      cropAlphaMean = n ? sum / n : 255
    }
    // Face-sampled colour alpha: HF translucency is driven by colour-atlas
    // alpha (diffuseAlpha in shaderkit), which can be low on actual surface
    // texels (arm glass) even when paint alpha is 1. Sample tri UVs (crop
    // space) rather than whole-crop mean (padding alpha pollutes that).
    let sampledAlphaMean = 255
    if (croppedBase && colorEl && dm.baked.uvs && dm.baked.indices.length) {
      const ad2 = colorEl.getContext('2d').getImageData(0, 0, colorEl.width, colorEl.height).data
      const { uvs, indices } = dm.baked
      const step = Math.max(3, Math.floor(indices.length / 3000) * 3)
      let sum = 0; let n = 0
      for (let i = 0; i + 2 < indices.length; i += step) {
        let u = 0; let v = 0
        for (let c = 0; c < 3; c++) { const vi = indices[i + c] * 2; u += uvs[vi]; v += uvs[vi + 1] }
        u /= 3; v /= 3
        const x = Math.min(colorEl.width - 1, Math.max(0, Math.floor(u * colorEl.width)))
        const y = Math.min(colorEl.height - 1, Math.max(0, Math.floor(v * colorEl.height)))
        sum += ad2[(y * colorEl.width + x) * 4 + 3]; n++
      }
      sampledAlphaMean = n ? sum / n : 255
    }
    const meshAlphaLow = sampledAlphaMean < 200

    // Half-texel UV inset for cropped base textures: authored UVs can
    // overshoot 0..1 slightly, and mip filtering at the crop edge would
    // otherwise fringe. Only when the base is an atlas crop.
    let exportUvs = dm.baked.uvs
    if (exportUvs && croppedBase) {
      exportUvs = new Float32Array(dm.baked.uvs)
      const insetU = colorEl.width > 1 ? 0.5 / colorEl.width : 0
      const insetV = colorEl.height > 1 ? 0.5 / colorEl.height : 0
      for (let k = 0; k < exportUvs.length; k += 2) {
        const u = Math.min(1, Math.max(0, exportUvs[k]))
        const v = Math.min(1, Math.max(0, exportUvs[k + 1]))
        exportUvs[k] = insetU + u * (1 - 2 * insetU)
        exportUvs[k + 1] = insetV + v * (1 - 2 * insetV)
      }
    }

    // Emissive: raw rect crop, texels already carry colour (white factor),
    // strength 0.4 at the material (below). Per-crop normalization was
    // tried and rejected: rect coverage is diluted by unused padding
    // texels, so even broad dim washes (cape, sleeves, boot trim, face
    // rect) took the "sparse" branch and blew out to mint slabs.
    // Eyes/teeth/tongue never glow: their emissive-bake zones are the
    // procedural iris/sclera feature textures (white sclera blob = white-
    // hot eyeballs), not glow paint.
    const noEmissive = isEye || isTeeth || /tongue/i.test(dm.name)
    const dmEmissiveCanvas = emissiveCanvasFor(dm)
    const emissiveEl = hasUv && !noEmissive ? cropCanvas(dmEmissiveCanvas, dm.rect, 'emissive') : null
    const emissiveMapUrl = emissiveEl && emissiveCropUsable(emissiveEl) ? cropUrl(dmEmissiveCanvas, dm.rect, 'emissive') : null

    // Paint regions: eyes/teeth are single-material; other meshes split by
    // colour-matched paint when they span multiple paints (hammer glass
    // pane + metal frame, clothing layers, …). Regions share the mesh's
    // vertex buffers and cropped textures; only scalars/alpha/emissive
    // differ per region.
    let regions = null
    // Never split the face mesh: its paints (skin tones, lips, gums,
    // beard/hair zones, makeup) are zones of one skin surface encoded in
    // the atlas texels — HF shades it with a single material. Splitting
    // it only introduces clearcoat/sheen discontinuities that read as
    // cracked plates along the jaw/beard (Eloise face: 9 regions).
    const isFace = dm.name === 'face' || dm.name === 'faceUpper'
    if (!isEye && !isTeeth && !isFace && entries.length > 1) {
      regions = splitByPaint(dm, entries, dominantPaint(dm, entries) || entries[0])
    }
    if (!regions) regions = [{ entry: pbr, indices: dm.baked.indices }]
    regions = mergeGlassDecalRegions(regions)
    regions = splitGlassShellRegions(regions, dm)
    // Per-mesh coincident-vertex normal weld (iter34 port from v2,
    // <=45deg gate, leather exclusion): v1 previously shipped authored
    // seam normals verbatim, giving heavy facet teeth on kit/armour
    // seams (Masked k_6: 73% coincident pairs >30deg vs v2's 17%).
    // Groups touching leather-assigned tris keep authored normals.
    {
      const baked2 = dm.baked
      if (baked2 && baked2.normals && baked2.positions && baked2.indices && baked2.indices.length) {
        const posA2 = baked2.positions, nrmA2 = baked2.normals, idxA2 = baked2.indices
        const isLeatherEntry = e => !!e && (/leather/i.test(e.name || '') || /leather/i.test(e.surface || ''))
        const meshTriEntry = regions.triEntry || null
        const triIsLeather = t => meshTriEntry ? isLeatherEntry(meshTriEntry[t]) : isLeatherEntry(pbr)
        const vertTris = new Map()
        const triCount2 = Math.floor(idxA2.length / 3)
        for (let t = 0; t < triCount2; t++) {
          for (let c = 0; c < 3; c++) {
            const vi = idxA2[t * 3 + c]
            let arr = vertTris.get(vi)
            if (!arr) { arr = []; vertTris.set(vi, arr) }
            arr.push(t)
          }
        }
        const groups2 = new Map()
        for (let vi = 0; vi < posA2.length / 3; vi++) {
          const k = posA2[vi * 3].toFixed(3) + ',' + posA2[vi * 3 + 1].toFixed(3) + ',' + posA2[vi * 3 + 2].toFixed(3)
          let g = groups2.get(k); if (!g) { g = []; groups2.set(k, g) } g.push(vi)
        }
        const groupNormal = vi => {
          const l = Math.hypot(nrmA2[vi * 3], nrmA2[vi * 3 + 1], nrmA2[vi * 3 + 2]) || 1
          return [nrmA2[vi * 3] / l, nrmA2[vi * 3 + 1] / l, nrmA2[vi * 3 + 2] / l]
        }
        for (const g of groups2.values()) {
          if (g.length < 2) continue
          let leatherTouch = false
          for (const vi of g) {
            const tl = vertTris.get(vi) || []
            for (const t of tl) if (triIsLeather(t)) { leatherTouch = true; break }
            if (leatherTouch) break
          }
          if (leatherTouch) continue
          // Mean-gate weld (iter36 revert of iter35 chaining, which
          // regressed seam audits): weld the whole group to its mean
          // normal only when every copy agrees within 45deg of it.
          let mx = 0, my = 0, mz = 0
          for (const vi of g) { const nn2 = groupNormal(vi); mx += nn2[0]; my += nn2[1]; mz += nn2[2] }
          const ml = Math.hypot(mx, my, mz); if (!ml) continue
          mx /= ml; my /= ml; mz /= ml
          let ok = true
          for (const vi of g) { const nn2 = groupNormal(vi); if (nn2[0] * mx + nn2[1] * my + nn2[2] * mz < 0.7071) { ok = false; break } }
          if (!ok) continue
          for (const vi of g) { nrmA2[vi * 3] = mx; nrmA2[vi * 3 + 1] = my; nrmA2[vi * 3 + 2] = mz }
        }
      }
    }

    // Glass smooth normals (iter36/45): transparent cup surfaces render
    // authored split normals as hard facets (face angles to ~96deg at
    // the rim); recompute area-weighted smooth normals for
    // glass-surface regions only. Cluster-aware (iter45): each vertex
    // averages only faces within 60deg of its authored normal, so the
    // lip fold (outer wall / rim top / inner wall) keeps sharp shell
    // boundaries instead of cross-fold averaged normals shading as
    // teeth on the lip interior.
    for (const region of regions) {
      if (!region.entry || region.entry.surface !== 'glass') continue
      const pa = dm.baked.positions, na = dm.baked.normals, ia = region.indices
      if (!pa || !na || !ia) continue
      const acc = new Float32Array(na.length)
      const onorm = new Float32Array(na.length)
      for (let vi = 0; vi < na.length; vi += 3) {
        const l = Math.hypot(na[vi], na[vi + 1], na[vi + 2]) || 1
        onorm[vi] = na[vi] / l; onorm[vi + 1] = na[vi + 1] / l; onorm[vi + 2] = na[vi + 2] / l
      }
      for (let t = 0; t + 2 < ia.length; t += 3) {
        const a = ia[t] * 3, b = ia[t + 1] * 3, c = ia[t + 2] * 3
        const ux = pa[b] - pa[a], uy = pa[b + 1] - pa[a + 1], uz = pa[b + 2] - pa[a + 2]
        const vx = pa[c] - pa[a], vy = pa[c + 1] - pa[a + 1], vz = pa[c + 2] - pa[a + 2]
        const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx
        const fl = Math.hypot(fx, fy, fz); if (!fl) continue
        const nx = fx / fl, ny = fy / fl, nz = fz / fl
        for (const vi of [ia[t], ia[t + 1], ia[t + 2]]) {
          const o = vi * 3
          if (onorm[o] * nx + onorm[o + 1] * ny + onorm[o + 2] * nz < 0.5) continue
          acc[o] += fx; acc[o + 1] += fy; acc[o + 2] += fz
        }
      }
      for (let vi = 0; vi < na.length; vi += 3) {
        const l = Math.hypot(acc[vi], acc[vi + 1], acc[vi + 2]); if (!l) continue
        na[vi] = acc[vi] / l; na[vi + 1] = acc[vi + 1] / l; na[vi + 2] = acc[vi + 2] / l
      }
    }

    for (const region of regions) {
      const rpbr = region.entry
      const rAlpha = rpbr.alpha !== undefined ? rpbr.alpha : 1
      // Emissive map texels already carry colour/intensity (white factor);
      // scalar-only regions glow with their own paint colour.
      const rEmissive = emissiveMapUrl ? [1, 1, 1] : rpbr.emissive
      // Map strength 0.4 (not verbatim 1.0): bake texels include broad dim
      // washes (skin red-brown gradient across face/ears/neck, clothing
      // glow gradients) that are negligible under HeroForge's bright
      // studio lighting but read as glowing red marks / mint slabs in a
      // dimly lit Blender scene. 0.4 keeps saturated tentacle/vein texels
      // visibly glowing while washes drop below notice. (Direct's original
      // recipe used 0.6; user feedback on the 1.0 hybrid was "overpowering".)
      const rEmissiveStrength = emissiveMapUrl ? 0.4 : (rpbr.emissive && !noEmissive ? 1.0 : undefined)

      let flatColor = null
      if (!baseImage && rpbr.stops && rpbr.stops.length) {
        const mid = rpbr.stops[Math.min(1, rpbr.stops.length - 1)]
        const srgbToLinear = c => {
          c = Math.min(1, Math.max(0, c))
          return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
        }
        flatColor = mid.map(srgbToLinear)
      }

      const surf = rpbr.surface || ''
      const isGlossySurf = surf === 'metal' || surf === 'plastic' || surf === 'glass' || surf === 'gem' || rAlpha < 0.5
      // Sheen tint: dominant paint colour (linearised), matching HF's
      // diffuse-tinted sheen instead of uniform grey.
      let sheenTint = [1, 1, 1]
      if (rpbr.stops && rpbr.stops.length) {
        const mid = rpbr.stops[Math.min(1, rpbr.stops.length - 1)]
        const toLin = c => { c = Math.min(1, Math.max(0, c)); return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4) }
        sheenTint = mid.map(toLin)
      }
      meshDatas.push({
        name: dm.name,
        positions: dm.baked.positions,
        normals: dm.baked.normals,
        tangents: dm.baked.tangents,
        uvs: exportUvs,
        indices: region.indices,
        material: {
          name: dm.name,
          image: baseImage || undefined,
          color: flatColor || undefined,
          metallicRoughness: surf === 'glass' ? undefined : (physicalUrl || undefined),
          // Material factors restored to the gated-build values
          // (882be11-era, user-verified better textures in HDRI preview):
          // raw metallic/roughness texels at factor 1.0, sharp clearcoat,
          // sheen on. The epoxy caps/floors/specular suppression added
          // since (d687075..f8a1e67) progressively flattened texel
          // variation and read as iffy/plastic textures — comparison of
          // the three exports' GLB JSON showed identical base texels, so
          // the difference was entirely these flattened factors.
          metallic: surf === 'glass' ? 0 : (physicalUrl ? 1 : (stats ? (isMetalResponse ? Math.max(rpbr.metallic, 0.8) : Math.min(rpbr.metallic, 0.2)) : rpbr.metallic)),
          roughness: surf === 'glass' ? 0.35 : (physicalUrl ? 1 : (stats ? (isMetalResponse ? Math.min(rpbr.roughness, 0.35) : Math.max(rpbr.roughness, 0.5)) : rpbr.roughness)),
          // Hair strands: no clearcoat + suppressed dielectric specular
          // (strand facets otherwise mirror the env as molten chrome;
          // HF shades hair matte with soft sheen only).
          clearcoat: surf === 'hair' ? 0 : (isGlossySurf ? Math.max(rpbr.clearcoat || 0, 0.6) : rpbr.clearcoat),
          specularFactor: specularFactorFor(surf),
          sheen: sheenUrl || undefined,
          sheenColorFactor: sheenUrl ? sheenTint : undefined,
          sheenFactor: sheenUrl ? undefined : rpbr.sheen,
          // Glass regions (iter46): outer shell frosty translucent
          // single-sided, inner shell opaque single-sided (shell split
          // in splitGlassShellRegions) — inner wall depth-sorts behind
          // the outer wall instead of teeth-sorting over the lip, and
          // no backface diamonds. Wine stays outer-surface only.
          // The crystal normal map stays dropped for glass.
          alphaMode: surf === 'glass' ? (region.glassInner ? undefined : 'BLEND') : ((rAlpha < 0.5 || meshAlphaLow) ? 'BLEND' : undefined),
          doubleSide: surf === 'glass' ? false : undefined,
          // Explicit alpha factor only when the texture doesn't already
          // carry the transparency (crop alpha mostly opaque, or no
          // texture): glTF multiplies factor × texel, so passing alpha
          // on top of already-transparent texels would double-fade.
          alpha: surf === 'glass' ? undefined : ((rAlpha < 0.5 && (!croppedBase || cropAlphaMean > 200)) ? rAlpha : undefined),
          occlusion: occlusionUrl || undefined,
          normalMap: surf === 'glass' ? undefined : (normalUrl || undefined),
          extras: {
            hfSurface: rpbr.surface || undefined,
            hfAlpha: rAlpha < 0.999 ? +rAlpha.toFixed(3) : undefined,
            hfEmissiveStrength: rEmissiveStrength,
            hfMeshName: dm.name,
            hfPaintName: rpbr.name || undefined,
            hfRect: dm.rect ? dm.rect.map(v => +v.toFixed(5)) : undefined
          },
          emissive: rEmissiveStrength ? rEmissive : undefined,
          emissiveMap: emissiveMapUrl || undefined,
          emissiveStrength: rEmissiveStrength
        }
      })
    }
  }

  if (droppedUnpainted.length) console.log(`[Herosaver exact v1] dropped ${droppedUnpainted.length} unnamed unpainted shell(s): ${droppedUnpainted.join(', ')}`)
  console.log(`[Herosaver exact v1] ${meshDatas.length} mesh(es): ${meshDatas.map(m => m.name).join(', ')}`)
  saveAs(new Blob([exportDirectGLB(meshDatas, { name: 'herosaver', rawYUp: true })], { type: 'model/gltf-binary' }), `${base}_v1_exact.glb`)
  hsNotify('GLB saved: ' + base + '_v1_exact.glb')
}


// Export the character with exact geometry and families-style materials:
// verbatim attributes per mesh (skinning/morphs baked for pose only —
// no process transform, no subdivision, no part offset), one primitive
// per paint region for multi-paint meshes (direct's split: hammer glass
// pane and metal frame in one mesh need different alpha/PBR), ONE shared
// colour atlas sampled via each mesh's uvPosScl rect (decals preserved),
// and scalar metallic/roughness/clearcoat per paint region from the
// paint defs — no per-mesh MR/normal/occlusion crops (their texel-driven
// specular variation read as streaks/molten chrome in Blender; the
// official families export uses exactly this scalar recipe and renders
// smooth in both HDRI preview and Eevee). Emissive crops and per-texel
// sheen from the physical atlas A channel are retained.
// The other glTF-required conversions remain: world-space bake (node
// transforms flattened) and Z-up to Y-up.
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
  const { canvas, pw, ph, emissiveCanvas, occlusionCanvas, atlasLayout } = atlases
  let { physicalCanvas, physicalPixels, physicalRawPixels } = atlases
  // Per-mesh atlas selection for merged double-model characters: later
  // models sample their own bake targets (see collectAltAtlases), so
  // colour/physical/emissive sampling must switch source canvas per
  // mesh. Empty alt maps (single-skeleton) make every pick the main set.
  const altAtlases = atlases.altAtlases || null
  const meshTexUuid = (dm, uname) => {
    try {
      const t = dm.mesh && dm.mesh.material && dm.mesh.material.uniforms && dm.mesh.material.uniforms[uname] && dm.mesh.material.uniforms[uname].value
      return t && t.uuid
    } catch (e) { return null }
  }
  const colorCanvasFor = dm => eyeCanvasOverrides.get(dm.mesh) || (altAtlases && altAtlases.colorByUuid.get(meshTexUuid(dm, 'colorAtlasMap'))) || canvas
  const physSetFor = dm => (altAtlases && altAtlases.physicalByUuid.get(meshTexUuid(dm, 'physicalAtlasMap'))) || { canvas: physicalCanvas, pixels: physicalPixels, rawPixels: physicalRawPixels, width: pw, height: ph }
  const emissiveCanvasFor = dm => (altAtlases && altAtlases.emissiveByUuid.get(meshTexUuid(dm, 'emissiveAtlasMap'))) || emissiveCanvas
  const rects = atlasLayout.rects || {}
  const { meshPaintIds, paintEntry, meshPaintEntries } = makePaintHelpers()

  // Let render frames run so HF skeleton pose matrices are current after
  // the atlas rebake (double-model characters carry two skeletons; baking
  // against stale bone matrices collapsed one body's vertices into
  // degenerate drops and lost its side-by-side offset entirely), then
  // force a scene-wide matrix update before collecting meshes.
  await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)))
  try { CK.scene.updateMatrixWorld(true) } catch (e) {}
  // Collect meshes exactly as they are in the scene (index/UVs verbatim).
  character.updateMatrixWorld(true)
  const directMeshes = []
  character.traverse(mesh => {
    const geometry = mesh.geometry
    if (!geometry || !(geometry.attributes && geometry.attributes.position)) return
    let baked
    try {
      baked = bakeDirectGeometry(mesh, mirroredPose)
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

  dropDoubleModelDuplicates(directMeshes)
  dropCubeShells(directMeshes)
  // Repacked shared atlas (best-of-both lesson): HF bake layout packs mesh
  // rects into power-of-two slots (tiny kits starved, edge-adjacent rects
  // mip-bleed). Repack islands area-proportionally into a padded
  // 8192x4096 atlas with edge-stretched dilation. dm.colorRect holds the
  // new island (fractions); dm.rect keeps the HF layout for the physical
  // and emissive canvases.
  let AW = 8192, AH = 4096
  const atlasCanvas = document.createElement('canvas')
  atlasCanvas.width = AW; atlasCanvas.height = AH
  {
    const actx = atlasCanvas.getContext('2d')
    const SW = canvas.width, SH = canvas.height
    const items = []
    for (const dm of directMeshes) {
      if (!dm.rect || !dm.baked || !dm.baked.indices || !dm.baked.indices.length) { dm.colorRect = dm.rect; continue }
      const posA = dm.baked.positions, idxA = dm.baked.indices
      let area = 0
      for (let i = 0; i + 2 < idxA.length; i += 3) {
        const a = idxA[i] * 3, b = idxA[i + 1] * 3, c = idxA[i + 2] * 3
        const ux = posA[b] - posA[a], uy = posA[b + 1] - posA[a + 1], uz = posA[b + 2] - posA[a + 2]
        const vx = posA[c] - posA[a], vy = posA[c + 1] - posA[a + 1], vz = posA[c + 2] - posA[a + 2]
        area += 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx)
      }
      const srcC = colorCanvasFor(dm)
      items.push({ dm, area, bw: Math.max(1e-6, dm.rect[2] * srcC.width), bh: Math.max(1e-6, dm.rect[3] * srcC.height) })
    }
    const totalArea = items.reduce((sm, it) => sm + it.area, 0) || 1
    const GUTTER = 48, MARGIN = 16
    const usable = (AW - 2 * MARGIN) * (AH - 2 * MARGIN) * 0.92
    let placed = null
    for (let scale = 1; scale > 0.3 && !placed; scale *= 0.92) {
      const sized = items.map(it => {
        const A = usable * (it.area / totalArea) * scale
        const aspect = it.bw / it.bh
        let w = Math.max(16, Math.sqrt(A * aspect)), h = Math.max(16, Math.sqrt(A / aspect))
        // Face detail floor (iter39): area-proportional islands downscale
        // the 512px face rect to ~310px, smearing beard/makeup texel
        // detail into a pale wash; never island a face below source size.
        if (it.dm.name === 'face' || it.dm.name === 'faceUpper') { w = Math.max(w, it.bw); h = Math.max(h, it.bh) }
        return { dm: it.dm, w, h }
      }).sort((a2, b2) => b2.h - a2.h)
      const tryPlaced = new Map()
      let x = MARGIN, y = MARGIN, rowH = 0, ok = true
      for (const s2 of sized) {
        if (x + s2.w > AW - MARGIN) { x = MARGIN; y += rowH + GUTTER; rowH = 0 }
        if (y + s2.h > AH - MARGIN) { ok = false; break }
        tryPlaced.set(s2.dm, { x, y, w: s2.w, h: s2.h })
        x += s2.w + GUTTER; rowH = Math.max(rowH, s2.h)
      }
      if (ok) placed = tryPlaced
    }
    if (placed) {
      const srcDataCache = new Map()
      for (const dm of directMeshes) {
        if (!dm.rect || !placed.has(dm)) { if (!dm.colorRect) dm.colorRect = dm.rect; continue }
        const p2 = placed.get(dm)
        const srcC = colorCanvasFor(dm)
        const SWd = srcC.width, SHd = srcC.height
        const sx = dm.rect[0] * SWd, sy = dm.rect[1] * SHd, sw = Math.max(1, dm.rect[2] * SWd), sh = Math.max(1, dm.rect[3] * SHd)
        // Face-sampled black island (surface texels all black in this
        // mesh's own atlas): never bake it as black -- fill with the
        // mesh's mid paint stop so the shared-atlas prim renders the
        // HF paint colour instead of a black canvas patch.
        let srcData = srcDataCache.get(srcC)
        if (!srcData) { srcData = srcC.getContext('2d').getImageData(0, 0, SWd, SHd).data; srcDataCache.set(srcC, srcData) }
        const sampled = faceSampledMeanRGB(srcData, SWd, SHd, dm, dm.rect)
        let filledBlack = false
        const ents = meshPaintEntries(dm)
        // Teeth carry no colour-atlas island (flat procedural colour):
        // their atlas texels are foreign by design, never fill them.
        const wrongIsland = sampled && isWrongIsland(sampled, ents, { name: dm.name, multiBodySkeleton: dm._multiBodySkeleton })
        if (sampled && (sampled.max <= 8 || wrongIsland)) {
          const withStops = ents.find(e => e.stops && e.stops.length)
          if (withStops) {
            const mid = withStops.stops[Math.min(1, withStops.stops.length - 1)]
            actx.fillStyle = `rgb(${Math.round(mid[0] * 255)},${Math.round(mid[1] * 255)},${Math.round(mid[2] * 255)})`
            actx.fillRect(Math.floor(p2.x), Math.floor(p2.y), Math.ceil(p2.w), Math.ceil(p2.h))
            console.log(wrongIsland && sampled.max > 8
              ? `[Herosaver exact] repack: wrong island for "${dm.name}" (texels far from paint ${withStops.name}) filled with paint colour`
              : `[Herosaver exact] repack: black island for "${dm.name}" filled with paint ${withStops.name} colour`)
            filledBlack = true
          }
        }
        if (!filledBlack) {
          if (ents.some(e => e.surface === 'glass')) {
            // Glass island via patched rect copy (iter38): drawing the
            // source rect straight into the scaled island loses the
            // alpha~1 wine-red decal texels to canvas premultiplication
            // (they wash to pink/white). Fixing a ~1:1 copy first (wine
            // opaque, black gaps filled) makes the island draw preserve
            // them; gap fill also replaces the margin dilation here.
            const tw = Math.max(1, Math.round(sw)), th = Math.max(1, Math.round(sh))
            const tmp = document.createElement('canvas'); tmp.width = tw; tmp.height = th
            const tctx = tmp.getContext('2d')
            tctx.drawImage(srcC, sx, sy, sw, sh, 0, 0, tw, th)
            const timg = tctx.getImageData(0, 0, tw, th)
            fixGlassDecalTexels(timg)
            tctx.putImageData(timg, 0, 0)
            actx.drawImage(tmp, p2.x, p2.y, p2.w, p2.h)
          } else {
            const mgn = 24
            const msrcX = Math.min(mgn, sw * 0.25), msrcY = Math.min(mgn, sh * 0.25)
            const mdx = msrcX * (p2.w / sw), mdy = msrcY * (p2.h / sh)
            actx.drawImage(srcC, sx + msrcX, sy + msrcY, sw - 2 * msrcX, sh - 2 * msrcY, p2.x - mdx, p2.y - mdy, p2.w + 2 * mdx, p2.h + 2 * mdy)
            actx.drawImage(srcC, sx, sy, sw, sh, p2.x, p2.y, p2.w, p2.h)
          }
        }
        dm.colorRect = [p2.x / AW, p2.y / AH, p2.w / AW, p2.h / AH]
      }
      console.log(`[Herosaver exact] repacked atlas: ${placed.size} islands into ${AW}x${AH}`)
    } else {
      AW = SW; AH = SH
      atlasCanvas.width = AW; atlasCanvas.height = AH
      actx.drawImage(canvas, 0, 0)
      for (const dm of directMeshes) dm.colorRect = dm.rect
      console.warn('[Herosaver exact] atlas repack failed, falling back to HF layout')
    }
  }
  // Glass island texel fix (iter38, see fixGlassDecalTexels): make the
  // projected wine decal opaque red and fill black UV gaps so bowl
  // interpolation holes cannot show backface shards (diamond etching).
  {
    const actx2 = atlasCanvas.getContext('2d')
    for (const dm of directMeshes) {
      if (!dm.colorRect || !dm.rect) continue
      let isGlassIsland = false
      try { isGlassIsland = meshPaintEntries(dm).some(e => e.surface === 'glass') } catch (e) {}
      if (!isGlassIsland) continue
      const ix = Math.max(0, Math.floor(dm.colorRect[0] * AW)), iy = Math.max(0, Math.floor(dm.colorRect[1] * AH))
      const iw = Math.max(1, Math.min(AW - ix, Math.ceil(dm.colorRect[2] * AW))), ih = Math.max(1, Math.min(AH - iy, Math.ceil(dm.colorRect[3] * AH)))
      const img = actx2.getImageData(ix, iy, iw, ih)
      fixGlassDecalTexels(img)
      actx2.putImageData(img, ix, iy)
    }
  }

  // Mean metalness/roughness over a mesh's triangles, sampled from the raw
  // physical atlas at the triangles' atlas UVs.
  const meshStats = dm => {
    const ps = physSetFor(dm)
    if (!ps.pixels || !dm.baked.uvs || !dm.rect) return null
    const { uvs, indices } = dm.baked
    const rect = dm.rect
    const pw2 = ps.width; const ph2 = ps.height; const physPx = ps.pixels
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
      const x = Math.min(pw2 - 1, Math.max(0, Math.floor(u * pw2)))
      const y = Math.min(ph2 - 1, Math.max(0, Math.floor(v * ph2)))
      const o = (y * pw2 + x) * 4
      rough += physPx[o]
      metal += physPx[o + 1]
      n++
    }
    return n ? { meanMetal: metal / n / 255, meanRough: rough / n / 255 } : null
  }

  // Face-sampled degenerate-physical check: if every checked mesh samples
  // rough~1/metal~0, the physical target is not a usable map in this
  // packing — drop it and let paint scalars drive PBR.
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
      console.warn(`[Herosaver exact] physical atlas is degenerate at face UVs (${checked}/${checked} meshes rough~1/metal~0) - falling back to paint scalar PBR`)
      physicalCanvas = null
      physicalPixels = null
      physicalRawPixels = null
    }
  }

  // Dominant paint per mesh (mean atlas colour, brightness-normalised):
  // entries[0] is arbitrary object-key order, and multi-paint meshes need
  // the paint that actually covers most of the surface for alpha/PBR.
  const colorData = atlasCanvas.getContext('2d').getImageData(0, 0, atlasCanvas.width, atlasCanvas.height).data
  const dominantPaint = (dm, entries) => {
    if (!dm.baked.uvs || !dm.colorRect || !entries.length) return null
    const { uvs, indices } = dm.baked
    const rect = dm.colorRect
    const W = AW
    const H = AH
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

  // Split a mesh's triangles by dominant paint (colour-matched per
  // triangle against paint stops, as the direct exporter did). HeroForge
  // meshes span multiple paints (e.g. the hammer head is glass pane +
  // metal frame in one mesh): one material for the whole mesh forces a
  // single alpha/emissive/sheen choice and breaks the pane. Returns null
  // when there is only one paint region or no usable stops. Geometry is
  // untouched — regions only partition the index buffer.
  const splitByPaint = (dm, entries, fallbackEntry) => {
    if (!dm.baked.uvs || !dm.colorRect || !entries.some(e => e.stops && e.stops.length)) return null
    const { uvs, indices } = dm.baked
    const rect = dm.colorRect
    const W = AW
    const H = AH
    // Brightness-aware matching (combined with families-style zones):
    // raw RGB distance to paint stops (already 0-1 sRGB). The previous
    // max-normalised chroma discarded brightness and could not separate
    // the dark paints (Gun Metal vs Nosferatu vs leather all ~same
    // chroma), misassigning metal zones en masse vs the official
    // families export. Geometry/face handling unchanged (v2 smooth +
    // unsplit face retained).
    const stopsN = entries.map(e => (e.stops || []))
    // Distance from a physical texel (rough, metal) to an entry's
    // gradient-stop set (paired by stop index, min over stops).
    const physDistTo = (e, tr, tm) => {
      const ra = e.roughArr && e.roughArr.length ? e.roughArr : [e.roughness !== undefined && e.roughness !== null ? e.roughness : 0.6]
      const ma = e.metalArr && e.metalArr.length ? e.metalArr : [e.metallic !== undefined && e.metallic !== null ? e.metallic : 0]
      let bd = Infinity
      const nn = Math.max(ra.length, ma.length)
      for (let k = 0; k < nn; k++) {
        const d = Math.hypot(tr - ra[Math.min(k, ra.length - 1)], tm - ma[Math.min(k, ma.length - 1)])
        if (d < bd) bd = d
      }
      return bd
    }
    // Coherence gate: count shared edges whose two triangles landed in
    // different regions. Patterned cloth (shirt panels) colour-matches
    // essentially randomly per triangle (60% transitions measured on
    // chest) and renders as a faceted patchwork; coherent splits
    // (hammer glass vs metal: <1%) pass easily.
    const triCount = Math.floor(indices.length / 3)
    const triEntry = new Array(triCount)
    const triColor = new Float32Array(triCount * 3)
    const triAlpha = new Float32Array(triCount)
    const triPhys = new Float32Array(triCount * 2)
    const triNeighbours = Array.from({ length: triCount }, () => [])
    const edgeOwner = new Map()
    const sharedEdgePairs = []
    for (let t = 0; t < triCount; t++) {
      const i = t * 3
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
      const colN = [colorData[o] / 255, colorData[o + 1] / 255, colorData[o + 2] / 255]
      const alphaTex = colorData[o + 3] / 255
      triAlpha[t] = alphaTex
      triColor[t * 3] = colN[0]; triColor[t * 3 + 1] = colN[1]; triColor[t * 3 + 2] = colN[2]
      // Physical texels at the same tri UV (HF layout rect): R=roughness,
      // G=metalness. HF bake zones carry each paint def's (rough, metal)
      // flat -- chest Gun Metal 0.8/1 vs Black Understeel 0.42/1 vs
      // Charcoal cloth 0.33/0 -- so the physical vector identifies the
      // paint zone authoritatively where darkened colour texels cannot
      // (iter12 audit: Gun plate texels [82,73,70] sit nearer Black
      // Understeel stops by colour alone and rendered near-black under
      // cloth assignment). Score = colour distance + 0.5 * physical
      // distance to the entry def; the physical term vanishes when no
      // physical atlas is available (colour-only fallback).
      let roughTex = -1, metalTex = -1
      const dmPhys = physSetFor(dm)
      if (dmPhys.pixels && dm.rect) {
        const pau = dm.rect[0] + (u / 3) * dm.rect[2]
        const pav = dm.rect[1] + (v / 3) * dm.rect[3]
        const px2 = Math.min(dmPhys.width - 1, Math.max(0, Math.floor(pau * dmPhys.width)))
        const py2 = Math.min(dmPhys.height - 1, Math.max(0, Math.floor(pav * dmPhys.height)))
        const po = (py2 * dmPhys.width + px2) * 4
        roughTex = dmPhys.pixels[po] / 255
        metalTex = dmPhys.pixels[po + 1] / 255
      }
      triPhys[t * 2] = roughTex; triPhys[t * 2 + 1] = metalTex
      let best = null
      let bestScore = Infinity
      let bestColourD = Infinity
      let bestPd = Infinity
      let secondPd = Infinity
      let pdEntry = null
      let pdColourD = Infinity
      entries.forEach((e, ei) => {
        let cDist = Infinity
        for (const sn of stopsN[ei]) {
          const d = Math.hypot(colN[0] - sn[0], colN[1] - sn[1], colN[2] - sn[2])
          if (d < cDist) cDist = d
        }
        let score = cDist
        if (roughTex >= 0 && metalTex >= 0) {
          const pd = physDistTo(e, roughTex, metalTex)
          // Translucent texels (iter48): colour is a gradient/decal
          // design spanning stops (glasses lenses red->tan), so the
          // physical vector identifies the zone; colour-dominant
          // scoring steals gradient ends for neighbouring paints
          // (right lens went to the frame paint, left stayed red).
          score = alphaTex < 0.8 ? pd * 2 + cDist * 0.25 : cDist + 0.5 * pd
          if (pd < bestPd) { secondPd = bestPd; bestPd = pd; pdEntry = e; pdColourD = cDist }
          else if (pd < secondPd) secondPd = pd
        }
        if (score < bestScore) { bestScore = score; bestColourD = cDist; best = e }
      })
      // Physical-exact zone match (iter48): HF bake zones carry the
      // paint def's (rough, metal) flat, so a near-zero physical
      // distance with margin over the runner-up identifies the zone
      // authoritatively even when gradient colour points elsewhere.
      const physicalExact = roughTex >= 0 && metalTex >= 0 && pdEntry && bestPd < 0.06 && (secondPd - bestPd) > 0.12
      if (physicalExact) { best = pdEntry; bestColourD = pdColourD }
      // Unmatched texels (padding, shaded/decal areas) take the dominant
      // paint instead of whichever stop happens to be nearest. Colour
      // distance gates this (physical terms are zone evidence, not
      // match quality), unless the physical-exact rule fired.
      triEntry[t] = (bestColourD <= 0.35 || physicalExact) ? best : (fallbackEntry || entries[0])
      for (let c = 0; c < 3; c++) {
        const a = indices[i + c]
        const b = indices[i + ((c + 1) % 3)]
        const key = a < b ? a + '_' + b : b + '_' + a
        const ownerTri = edgeOwner.get(key)
        if (ownerTri === undefined) edgeOwner.set(key, t)
        else {
          triNeighbours[t].push(ownerTri)
          triNeighbours[ownerTri].push(t)
          sharedEdgePairs.push([t, ownerTri])
        }
      }
    }
    // Adjacency majority smoothing (families-style zones): per-triangle
    // assignment speckles at paint boundaries (plates/clasps/chin facets).
    // 3 conservative passes: flip a tri only when >=3 neighbours share
    // another paint and that count exceeds own-paint neighbours by >2.
    for (let pass = 0; pass < 3; pass++) {
      const next = triEntry.slice()
      let flips = 0
      for (let t = 0; t < triCount; t++) {
        const nb = triNeighbours[t]
        if (nb.length < 3) continue
        const counts = new Map()
        for (const x of nb) counts.set(triEntry[x], (counts.get(triEntry[x]) || 0) + 1)
        const own = triEntry[t]
        const ownCnt = counts.get(own) || 0
        let bestOther = null; let bestCnt = 0
        for (const [e, c] of counts) {
          if (e !== own && c > bestCnt) { bestOther = e; bestCnt = c }
        }
        if (bestOther && bestCnt >= 3 && bestCnt > ownCnt + 2) {
          next[t] = bestOther; flips++
        }
      }
      for (let t = 0; t < triCount; t++) triEntry[t] = next[t]
      if (!flips) break
    }
    // Small-component cleanup (best-of-both rev1 / famfixed lineage port):
    // components <=32 tris whose outside neighbours are >=80% one other
    // paint flip wholesale (3 rounds). Per-triangle majority smoothing
    // alone leaves enclave patchwork on plates/straps; whole-component
    // flips restore families-style coherent zones.
    for (let round = 0; round < 3; round++) {
      const visited2 = new Uint8Array(triCount)
      const pending2 = []
      for (let s2 = 0; s2 < triCount; s2++) {
        if (visited2[s2]) continue
        const entry2 = triEntry[s2]
        const comp = []
        const stack = [s2]
        visited2[s2] = 1
        while (stack.length) {
          const cur = stack.pop()
          comp.push(cur)
          for (const nb of triNeighbours[cur]) {
            if (!visited2[nb] && triEntry[nb] === entry2) { visited2[nb] = 1; stack.push(nb) }
          }
        }
        if (comp.length > 32) continue
        const compSet = new Set(comp)
        const counts = new Map()
        let tot = 0
        for (const cur of comp) {
          for (const nb of triNeighbours[cur]) {
            if (!compSet.has(nb)) { counts.set(triEntry[nb], (counts.get(triEntry[nb]) || 0) + 1); tot++ }
          }
        }
        if (!tot) continue
        let bestEntry = null; let bestCount = -1
        for (const [e, n] of counts) if (n > bestCount) { bestCount = n; bestEntry = e }
        if (bestEntry && bestEntry !== entry2 && bestCount >= 0.8 * tot) pending2.push([comp, bestEntry])
      }
      if (!pending2.length) break
      for (const [comp, e] of pending2) for (const cur of comp) triEntry[cur] = e
    }
    // Speckle cleanup: tiny same-paint components are colour-matcher
    // noise, not paint regions (e.g. Expensive Black Leather tris
    // scattered through the Nosferatu chest flap render as bright
    // white diamonds against the rough-1 cloth in Blender/HDRI).
    // Components under 6 triangles take their majority neighbour paint;
    // coherent regions (glass pane, breast plates, buckles) are far
    // larger and untouched.
    {
      const minRegionTris = 6
      const visited = new Uint8Array(triCount)
      const pending = []
      for (let s = 0; s < triCount; s++) {
        if (visited[s]) continue
        const entry = triEntry[s]
        const comp = []
        const stack = [s]
        visited[s] = 1
        while (stack.length) {
          const cur = stack.pop()
          comp.push(cur)
          for (const nb of triNeighbours[cur]) {
            if (!visited[nb] && triEntry[nb] === entry) { visited[nb] = 1; stack.push(nb) }
          }
        }
        if (comp.length >= minRegionTris) continue
        const counts = new Map()
        for (const cur of comp) {
          for (const nb of triNeighbours[cur]) {
            if (triEntry[nb] !== entry) counts.set(triEntry[nb], (counts.get(triEntry[nb]) || 0) + 1)
          }
        }
        if (!counts.size) continue
        let bestEntry = null; let bestCount = -1
        for (const [e, n] of counts) if (n > bestCount) { bestCount = n; bestEntry = e }
        pending.push([comp, bestEntry])
      }
      for (const [comp, e] of pending) for (const cur of comp) triEntry[cur] = e
    }
    // Component-median reassignment (plate protection, exporter form;
    // famfixed/rev1 lineage port): families zones are coherent paint
    // areas, not per-texel noise. A component (>=12 tris) whose MEAN
    // texel colour is clearly closer to another paint's stops than to
    // its assigned paint is a misassigned zone -- e.g. breast plates
    // colour-matched to Charcoal cloth and smoothing-eroded, rendering
    // near-black instead of dull metal. Flip whole components on a clear
    // margin under the combined colour+physical score (see initial
    // assignment); colour-only scoring here would undo physical zone
    // identification (darkened Gun texels sit nearer Black Understeel stops).
    // legit cloth/leather zones stay since their mean texels sit closest
    // to their own stops. Runs both directions (metal->cloth enclaves
    // on cloth zones flip back the same way).
    for (let round = 0; round < 2; round++) {
      const visited3 = new Uint8Array(triCount)
      const pending3 = []
      for (let s3 = 0; s3 < triCount; s3++) {
        if (visited3[s3]) continue
        const entry3 = triEntry[s3]
        const comp = []
        const stack = [s3]
        visited3[s3] = 1
        while (stack.length) {
          const cur = stack.pop()
          comp.push(cur)
          for (const nb of triNeighbours[cur]) {
            if (!visited3[nb] && triEntry[nb] === entry3) { visited3[nb] = 1; stack.push(nb) }
          }
        }
        if (comp.length < 12) continue
        let mr = 0, mg = 0, mb = 0, mpr = 0, mpm = 0, np = 0
        for (const cur of comp) {
          mr += triColor[cur * 3]; mg += triColor[cur * 3 + 1]; mb += triColor[cur * 3 + 2]
          if (triPhys[cur * 2] >= 0) { mpr += triPhys[cur * 2]; mpm += triPhys[cur * 2 + 1]; np++ }
        }
        mr /= comp.length; mg /= comp.length; mb /= comp.length
        // Physical term: mean per-tri distance to each entry's gradient
        // stop set (distance-of-means would erase gradient variation).
        const physMean = entries.map(e => {
          if (!np) return 0
          let sm = 0
          for (const cur of comp) { const pr2 = triPhys[cur * 2]; if (pr2 >= 0) sm += physDistTo(e, pr2, triPhys[cur * 2 + 1]) }
          return sm / np
        })
        const scoreTo = (e, ei) => {
          let bd = Infinity
          for (const sn of (e.stops || [])) { const d = Math.hypot(mr - sn[0], mg - sn[1], mb - sn[2]); if (d < bd) bd = d }
          if (!isFinite(bd)) return bd
          if (np) bd += 0.5 * physMean[ei]
          return bd
        }
        const curScore = scoreTo(entry3, entries.indexOf(entry3))
        if (!isFinite(curScore)) continue
        let bestEntry = null; let bestScore = Infinity
        entries.forEach((e, ei) => { const d = scoreTo(e, ei); if (d < bestScore) { bestScore = d; bestEntry = e } })
        if (bestEntry && bestEntry !== entry3 && bestScore < curScore * 0.8) pending3.push([comp, bestEntry])
      }
      if (!pending3.length) break
      for (const [comp, e] of pending3) for (const cur of comp) triEntry[cur] = e
    }
    // Disc-component lens unification (iter48): glasses lens shells are
    // separate planar filled-disc components; L/R shells' UV islands
    // overlap in the small kit rect, so bake texels for one lens are
    // overwritten by the other and texel-driven assignment splits the
    // pair (one red translucent, one frame-tan opaque). Disc-like
    // components (planar, filled centre, faces aligned to the mesh
    // forward axis) unify to the donor disc's paint — the most
    // saturated translucent disc (the red lens). Gated on a
    // translucent donor disc existing in the same mesh.
    {
      const paDisc = dm.baked.positions
      let mnx = Infinity, mxx = -Infinity, mnz = Infinity, mxz = -Infinity
      for (let i = 0; i < paDisc.length; i += 3) {
        if (paDisc[i] < mnx) mnx = paDisc[i]; if (paDisc[i] > mxx) mxx = paDisc[i]
        if (paDisc[i + 2] < mnz) mnz = paDisc[i + 2]; if (paDisc[i + 2] > mxz) mxz = paDisc[i + 2]
      }
      const fwdAxis = (mxx - mnx) < (mxz - mnz) ? 0 : 2
      const visitedD = new Uint8Array(triCount)
      const discs = []
      for (let s4 = 0; s4 < triCount; s4++) {
        if (visitedD[s4]) continue
        const comp = []
        const stack = [s4]
        visitedD[s4] = 1
        while (stack.length) {
          const cur = stack.pop()
          comp.push(cur)
          for (const nb of triNeighbours[cur]) if (!visitedD[nb]) { visitedD[nb] = 1; stack.push(nb) }
        }
        if (comp.length < 40 || comp.length > 600) continue
        let cx = 0, cy = 0, cz = 0, fnx = 0, fny = 0, fnz = 0, ma = 0, mr = 0, mg = 0, mb = 0
        const cents = []
        for (const cur of comp) {
          const i3 = indices[cur * 3] * 3, j3 = indices[cur * 3 + 1] * 3, k3 = indices[cur * 3 + 2] * 3
          const ccx = (paDisc[i3] + paDisc[j3] + paDisc[k3]) / 3, ccy = (paDisc[i3 + 1] + paDisc[j3 + 1] + paDisc[k3 + 1]) / 3, ccz = (paDisc[i3 + 2] + paDisc[j3 + 2] + paDisc[k3 + 2]) / 3
          cents.push([ccx, ccy, ccz]); cx += ccx; cy += ccy; cz += ccz
          const ux = paDisc[j3] - paDisc[i3], uy = paDisc[j3 + 1] - paDisc[i3 + 1], uz = paDisc[j3 + 2] - paDisc[i3 + 2]
          const vx = paDisc[k3] - paDisc[i3], vy = paDisc[k3 + 1] - paDisc[i3 + 1], vz = paDisc[k3 + 2] - paDisc[i3 + 2]
          let fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx
          const fl = Math.hypot(fx, fy, fz) || 1; fnx += fx / fl; fny += fy / fl; fnz += fz / fl
          ma += triAlpha[cur]; mr += triColor[cur * 3]; mg += triColor[cur * 3 + 1]; mb += triColor[cur * 3 + 2]
        }
        cx /= comp.length; cy /= comp.length; cz /= comp.length
        ma /= comp.length; mr /= comp.length; mg /= comp.length; mb /= comp.length
        const fnl = Math.hypot(fnx, fny, fnz) / comp.length
        const fwdComp = fwdAxis === 0 ? Math.abs(fnx) / comp.length : Math.abs(fnz) / comp.length
        if (fnl < 0.7 || fwdComp < 0.55) continue
        let rSum = 0, minD = Infinity
        for (const c3 of cents) { const dd = Math.hypot(c3[0] - cx, c3[1] - cy, c3[2] - cz); rSum += dd * dd; if (dd < minD) minD = dd }
        const rad = Math.sqrt(rSum / comp.length)
        if (!rad || minD > 0.35 * rad) continue
        discs.push({ comp, entry: triEntry[comp[0]], sat: Math.max(mr, mg, mb) - Math.min(mr, mg, mb), ma, rgb: [mr, mg, mb] })
      }
      const donorDisc = discs.filter(d2 => d2.ma < 0.5).sort((a, b) => b.sat - a.sat)[0]
      if (discs.length) console.log(`[Herosaver exact] disc comps=${discs.length} donor=${donorDisc ? donorDisc.entry.name + ' sat=' + donorDisc.sat.toFixed(2) : 'none'} mesh=${dm.name} sizes=${discs.map(d2 => d2.comp.length).join(',')}`)
      if (donorDisc && donorDisc.sat > 0.15) {
        for (const d2 of discs) for (const cur of d2.comp) triEntry[cur] = donorDisc.entry
        // Record discs for island texel stamping (iter48): overlapping
        // L/R UV islands mean bake texels under one lens are painted
        // by the other shell / gap white — stamp donor colour over
        // every disc footprint so both lenses render donor paint.
        dm._lensDiscTris = discs.flatMap(d2 => d2.comp)
        dm._lensRGB = donorDisc.rgb.map(v => Math.round(Math.min(1, Math.max(0, v)) * 255))
      }
    }
    const byEntry = new Map()
    for (let t = 0; t < triCount; t++) {
      const entry = triEntry[t]
      let arr = byEntry.get(entry)
      if (!arr) { arr = { idx: [], tris: [] }; byEntry.set(entry, arr) }
      arr.idx.push(indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2])
      arr.tris.push(t)
    }
    if (byEntry.size <= 1) return null
    const sharedEdges = sharedEdgePairs.length
    let transitions = 0
    for (const [ta, tb] of sharedEdgePairs) if (triEntry[ta] !== triEntry[tb]) transitions++
    // Alpha-mixed meshes (transparent glass + opaque frame in one mesh)
    // must split even when region boundaries speckle: a single material
    // cannot be both transparent and opaque, so the gate never rejects
    // them (Eloise transparent arm at 8.5% collapsed to opaque bronze).
    const alphas = entries.map(e => (e.alpha === undefined || e.alpha === null) ? 1 : e.alpha)
    const mixedAlpha = alphas.some(a => a < 0.5) && alphas.some(a => a >= 0.5)
    if (!mixedAlpha && sharedEdges && transitions / sharedEdges > 0.25) {
      console.log(`[Herosaver exact] paint split rejected for "${dm.name}" (${byEntry.size} regions, ${(100 * transitions / sharedEdges).toFixed(1)}% region-edge transitions - speckle, using single material)`)
      return null
    }
    const regs = [...byEntry.entries()].map(([entry, v]) => {
      let pr = 0, pm = 0, pn = 0
      for (const t of v.tris) {
        if (triPhys[t * 2] >= 0) { pr += triPhys[t * 2]; pm += triPhys[t * 2 + 1]; pn++ }
      }
      return {
        entry,
        indices: new Uint32Array(v.idx),
        physMean: pn ? { rough: pr / pn, metal: pm / pn } : null
      }
    })
    regs.triEntry = triEntry
    return regs
  }

  // Glass alpha shaping (iter41): single-region glass meshes (wine
  // glass) get transparent bowl texels with opaque wine decal texels
  // (see shapeGlassAlpha). Must run before sharedColorUrl below.
  // Split glass meshes (hammer pane + frame) keep opaque texels.
  {
    const actx3 = atlasCanvas.getContext('2d')
    for (const dm of directMeshes) {
      if (!dm.colorRect || !dm.rect || !dm.baked || !dm.baked.indices || !dm.baked.indices.length) continue
      if (dm.name === 'face' || dm.name === 'faceUpper') continue
      let ents = null
      try { ents = meshPaintEntries(dm) } catch (e) {}
      if (!ents || !ents.some(e => e.surface === 'glass')) continue
      let singleGlass = ents.length === 1 && ents[0].surface === 'glass'
      if (!singleGlass && ents.length > 1) {
        try {
          const regs0 = splitByPaint(dm, ents, dominantPaint(dm, ents) || ents[0])
          const regs = regs0 ? mergeGlassDecalRegions(regs0) : null
          singleGlass = !!(regs && regs.length === 1 && regs[0].entry && regs[0].entry.surface === 'glass')
        } catch (e) {}
      }
      if (!singleGlass) continue
      const ix = Math.max(0, Math.floor(dm.colorRect[0] * AW)), iy = Math.max(0, Math.floor(dm.colorRect[1] * AH))
      const iw = Math.max(1, Math.min(AW - ix, Math.ceil(dm.colorRect[2] * AW))), ih = Math.max(1, Math.min(AH - iy, Math.ceil(dm.colorRect[3] * AH)))
      const img = actx3.getImageData(ix, iy, iw, ih)
      fixGlassDecalTexels(img)
      shapeGlassAlpha(img)
      actx3.putImageData(img, ix, iy)
      console.log(`[Herosaver exact] glass alpha shaping applied to "${dm.name}" (frosty epoxy bowl, opaque wine texels)`)
    }
  }
  // Lens disc texel stamp (iter48): fill disc-component footprints in
  // the island with the donor lens colour — overlapping L/R bake UV
  // islands leave one lens painted by the other shell / gap white.
  {
    const actx4 = atlasCanvas.getContext('2d')
    for (const dm of directMeshes) {
      if (!dm._lensDiscTris?.length) {
        try {
          const ents0 = meshPaintEntries(dm)
          if (ents0 && ents0.length > 1 && dm.name !== 'face' && dm.name !== 'faceUpper' && !['k_11', 'k_12', 'k_22', 'k_29', 'k_30', 'k_31'].includes(dm.name)) {
            splitByPaint(dm, ents0, dominantPaint(dm, ents0) || ents0[0])
          }
        } catch (e) {}
      }
      if (!dm._lensDiscTris || !dm._lensDiscTris.length || !dm.colorRect || !dm.baked || !dm.baked.uvs) continue
      const ix = Math.max(0, Math.floor(dm.colorRect[0] * AW)), iy = Math.max(0, Math.floor(dm.colorRect[1] * AH))
      const iw = Math.max(1, Math.min(AW - ix, Math.ceil(dm.colorRect[2] * AW))), ih = Math.max(1, Math.min(AH - iy, Math.ceil(dm.colorRect[3] * AH)))
      const img = actx4.getImageData(ix, iy, iw, ih)
      const data = img.data
      const [lr, lg, lb] = dm._lensRGB || [247, 68, 67]
      const uvs = dm.baked.uvs, idxAll = dm.baked.indices
      for (const t of dm._lensDiscTris) {
        const pts = []
        for (let c = 0; c < 3; c++) {
          const vi = idxAll[t * 3 + c] * 2
          pts.push([(dm.colorRect[0] + uvs[vi] * dm.colorRect[2]) * AW - ix, (dm.colorRect[1] + uvs[vi + 1] * dm.colorRect[3]) * AH - iy])
        }
        const minx = Math.max(0, Math.floor(Math.min(pts[0][0], pts[1][0], pts[2][0]))), maxx = Math.min(iw - 1, Math.ceil(Math.max(pts[0][0], pts[1][0], pts[2][0])))
        const miny = Math.max(0, Math.floor(Math.min(pts[0][1], pts[1][1], pts[2][1]))), maxy = Math.min(ih - 1, Math.ceil(Math.max(pts[0][1], pts[1][1], pts[2][1])))
        const den = (pts[1][1] - pts[2][1]) * (pts[0][0] - pts[2][0]) + (pts[2][0] - pts[1][0]) * (pts[0][1] - pts[2][1])
        if (!den) continue
        for (let y = miny; y <= maxy; y++) for (let x = minx; x <= maxx; x++) {
          const px = x + 0.5, py = y + 0.5
          const w0 = ((pts[1][1] - pts[2][1]) * (px - pts[2][0]) + (pts[2][0] - pts[1][0]) * (py - pts[2][1])) / den
          const w1 = ((pts[2][1] - pts[0][1]) * (px - pts[2][0]) + (pts[0][0] - pts[2][0]) * (py - pts[2][1])) / den
          const w2 = 1 - w0 - w1
          if (w0 < -1e-9 || w1 < -1e-9 || w2 < -1e-9) continue
          const o = (y * iw + x) * 4
          data[o] = lr; data[o + 1] = lg; data[o + 2] = lb; data[o + 3] = 255
        }
      }
      actx4.putImageData(img, ix, iy)
      console.log(`[Herosaver exact] lens disc texel stamp applied to "${dm.name}" (${dm._lensDiscTris.length} tris, rgb ${lr},${lg},${lb})`)
    }
  }

  // Families recipe (user-verified vs official families export): ONE
  // shared colour atlas sampled via KHR_texture_transform, scalar
  // metallic/roughness per paint region, no per-mesh MR/normal/occlusion
  // crops. Atlas alpha data cached once for face-sampled alpha checks.
  const sharedColorUrl = atlasCanvas.toDataURL('image/png')
  const atlasImageData = atlasCanvas.getContext('2d').getImageData(0, 0, atlasCanvas.width, atlasCanvas.height).data
  const meshDatas = []
  const droppedUnpainted = []
  for (const dm of directMeshes) {
    if (!dm.baked.indices.length) continue
    const entries = meshPaintEntries(dm)
    // Drop unnamed, unpainted shells: HF secondary body shells with no
    // entry in character.data.paints/paintByIntent (exporter-synthesised
    // mesh_* names). They duplicate skin/clothing surfaces underneath —
    // deleting them leaves the model complete (verified in Blender) —
    // but sample atlas texels meant for internal islands, which read as
    // black bands/shards on the neck in Blender (user-verified: the
    // preview character has no such markings). Named parts with no
    // paints (e.g. the base label) are kept.
    if (!dm.mesh.name && entries.length === 0) { droppedUnpainted.push(dm.name); continue }
    const stats = meshStats(dm)
    const meanMetal = stats ? stats.meanMetal : 0
    const isMetalResponse = meanMetal >= 0.4
    // Eyeballs only (eyeL/eyeR/eye names) — /^eye/ also caught eyebrows.
    const isEye = dm.name === 'eyeL' || dm.name === 'eyeR' || /^eyes?$/i.test(dm.name)
    const isEyebrow = /^eyebrows?[LR]$/i.test(dm.name || '')
    const isTeeth = /teeth/i.test(dm.name)
    let pbr = null
    if (isEye) {
      const fp = familyPbr('eyes')
      pbr = { name: 'eyes', surface: 'eye', metallic: fp.metallic, roughness: fp.roughness, clearcoat: fp.clearcoat, sheen: 0, alpha: 1, emissive: null, stops: [] }
    } else if (isTeeth) {
      const fp = familyPbr('teeth')
      pbr = { name: 'teeth', surface: 'teeth', metallic: fp.metallic, roughness: fp.roughness, clearcoat: fp.clearcoat, sheen: 0, alpha: 1, emissive: null, stops: [] }
    } else if (isEyebrow) {
      // Eyebrows take the families hair-paint scalars (paint_113:
      // metallic 0 / roughness 0.5 / clearcoat): the brow paint def
      // carries metal 1, which rendered the brows as shiny metal
      // against the processed model's matte hair.
      pbr = { name: 'eyebrow', surface: 'hair', metallic: 0, roughness: 0.5, clearcoat: 0.3, sheen: 0, alpha: 1, emissive: null, stops: [] }
    } else {
      pbr = (entries.length > 1 ? dominantPaint(dm, entries) : null) || entries[0] || null
    }
    if (!pbr) {
      const family = meanMetal >= 0.6 ? 'metal' : (stats && stats.meanRough >= 0.75 ? 'cloth' : 'plastic')
      const fp = familyPbr(family)
      pbr = { name: family, surface: family, metallic: fp.metallic, roughness: fp.roughness, clearcoat: fp.clearcoat, sheen: 0, alpha: 1, emissive: null, stops: [] }
    }
    const hasUv = !!dm.baked.uvs
    if (hasUv && !dm.rect) {
      console.warn(`[Herosaver exact] no atlas rect for mesh "${dm.name}" - using flat paint colour fallback`)
    }

    // --- Textures: shared colour atlas (families recipe). Decals live in
    // the atlas texels and are preserved; per-mesh crops are retained
    // only for the black-rect check / disc decode below.
    const colorEl = hasUv ? cropCanvas(atlasCanvas, dm.colorRect, 'color') : null
    let baseImage = null
    let baseTransform = undefined
    let croppedBase = false
    dm._paintEntries = entries
    if (colorEl && !cropLooksBlack(colorEl, dm)) {
      baseImage = sharedColorUrl
      baseTransform = dm.colorRect || undefined
      croppedBase = true
    } else if (colorEl) {
      // Face-sampled all-black colour crop (e.g. the base disc): design
      // lives in alpha, else fall back to a shader texture uniform, then
      // flat paint colour. Alpha-pattern decode is gated off meshes
      // carrying paint stops; altTextureDataUrl excludes CLUT maps.
      const decoded = (pbr.stops && pbr.stops.length) ? null : decodeAlphaPatternCrop(colorEl)
      baseImage = decoded || altTextureDataUrl(dm.mesh)
    } else if (hasUv) {
      baseImage = altTextureDataUrl(dm.mesh)
    }
    // Per-texel sheen from physical atlas A (HF shader packs sheenFactor
    // there; the metallicRoughness repack dropped A, so sheen is built
    // from the raw physical pixels instead — see sheenCropUrl).
    const dmPhysSet = physSetFor(dm)
    const sheenUrl = hasUv ? sheenCropUrl(dmPhysSet.rawPixels, dmPhysSet.width, dmPhysSet.height, dm.rect) : null
    // No metallicRoughness texture anywhere (families recipe): scalar
    // PBR per paint region below. Per-texel metalness/roughness variation
    // was the streak/asymmetry source (mirrored bake islands differ);
    // families prims carry one scalar metal/rough per paint zone.
    // Face-sampled colour alpha from the shared atlas: HF translucency is
    // driven by colour-atlas alpha (diffuseAlpha in shaderkit), which can
    // be low on actual surface texels (arm glass) even when paint alpha
    // is 1. Sample tri UVs through the rect transform (padding pollutes
    // whole-rect means).
    let sampledAlphaMean = 255
    let sampledAlphaStd = 0
    let islandAlphaStd = 0
    if (croppedBase && dm.colorRect && dm.baked.uvs && dm.baked.indices.length) {
      const { uvs, indices } = dm.baked
      const rect = dm.colorRect
      const step = Math.max(3, Math.floor(indices.length / 3000) * 3)
      let sum = 0; let sumSq = 0; let n = 0
      for (let i = 0; i + 2 < indices.length; i += step) {
        let u = 0; let v = 0
        for (let c = 0; c < 3; c++) { const vi = indices[i + c] * 2; u += uvs[vi]; v += uvs[vi + 1] }
        u /= 3; v /= 3
        const x = Math.min(AW - 1, Math.max(0, Math.floor((rect[0] + u * rect[2]) * AW)))
        const y = Math.min(AH - 1, Math.max(0, Math.floor((rect[1] + v * rect[3]) * AH)))
        const av = atlasImageData[(y * AW + x) * 4 + 3]
        sum += av; sumSq += av * av; n++
      }
      sampledAlphaMean = n ? sum / n : 255
      if (n) sampledAlphaStd = Math.sqrt(Math.max(0, sumSq / n - sampledAlphaMean * sampledAlphaMean))
      // Island-level alpha pattern (iter37): decal alpha art inside the
      // island must drive opacity itself; a paint alpha factor on top
      // (e.g. glass 0.09) washes the pattern invisible in families.
      {
        const ix0 = Math.max(0, Math.floor(rect[0] * AW)), iy0 = Math.max(0, Math.floor(rect[1] * AH))
        const ix1 = Math.min(AW, Math.ceil((rect[0] + rect[2]) * AW)), iy1 = Math.min(AH, Math.ceil((rect[1] + rect[3]) * AH))
        let isum = 0, isq = 0, inN = 0
        for (let yy = iy0; yy < iy1; yy += 4) for (let xx = ix0; xx < ix1; xx += 4) {
          const av = atlasImageData[(yy * AW + xx) * 4 + 3]
          isum += av; isq += av * av; inN++
        }
        if (inN) {
          const imean = isum / inN
          islandAlphaStd = Math.sqrt(Math.max(0, isq / inN - imean * imean))
        }
      }
    }
    const meshAlphaLow = sampledAlphaMean < 200
    const exportUvs = dm.baked.uvs

    // Emissive: raw rect crop, texels already carry colour (white factor),
    // strength 0.4 at the material (below). Per-crop normalization was
    // tried and rejected: rect coverage is diluted by unused padding
    // texels, so even broad dim washes (cape, sleeves, boot trim, face
    // rect) took the "sparse" branch and blew out to mint slabs.
    // Eyes/teeth/tongue never glow: their emissive-bake zones are the
    // procedural iris/sclera feature textures (white sclera blob = white-
    // hot eyeballs), not glow paint.
    const noEmissive = isEye || isTeeth || /tongue/i.test(dm.name)
    const dmEmissiveCanvas = emissiveCanvasFor(dm)
    const emissiveEl = hasUv && !noEmissive ? cropCanvas(dmEmissiveCanvas, dm.rect, 'emissive') : null
    const emissiveMapUrl = emissiveEl && emissiveCropUsable(emissiveEl) ? cropUrl(dmEmissiveCanvas, dm.rect, 'emissive') : null

    // Paint regions: eyes/teeth are single-material; other meshes split by
    // colour-matched paint when they span multiple paints (hammer glass
    // pane + metal frame, clothing layers, …). Regions share the mesh's
    // vertex buffers and cropped textures; only scalars/alpha/emissive
    // differ per region.
    let regions = null
    // Never split the face mesh: its paints (skin tones, lips, gums,
    // beard/hair zones, makeup) are zones of one skin surface encoded in
    // the atlas texels — HF shades it with a single material. Splitting
    // it only introduces clearcoat/sheen discontinuities that read as
    // cracked plates along the jaw/beard (Eloise face: 9 regions).
    // Body meshes (bodyLower/bodyUpper) split since iter14: they stayed
    // unsplit while colour-only matching speckled the neck collar, but
    // physical-vector scoring (iter13) assigns their zones as accurately
    // as the chest mesh's, and a single dominant material misrenders the
    // lateral torso (e.g. Eloise bodyUpper took Nosferatu cloth over the
    // whole upper body where families carries metallic Charcoal zones).
    // The 25% coherence gate still rejects a speckled split wholesale.
    // Jaw/head-adjacent kits (k_11/k_12/k_22/k_29/k_30/k_31) also stay
    // unsplit: regrouping their small tris speckles paint scalars into
    // sawtooth facets along the chin/jaw collar (verified on combined7).
    const isFace = dm.name === 'face' || dm.name === 'faceUpper' || ['k_11', 'k_12', 'k_22', 'k_29', 'k_30', 'k_31'].includes(dm.name)
    if (!isEye && !isTeeth && !isEyebrow && !isFace && entries.length > 1) {
      regions = splitByPaint(dm, entries, dominantPaint(dm, entries) || entries[0])
    }
    if (!regions) regions = [{ entry: pbr, indices: dm.baked.indices }]
    regions = mergeGlassDecalRegions(regions)
    regions = splitGlassShellRegions(regions, dm)
    // Per-mesh coincident-vertex normal weld (<=45deg gate) with leather
    // exclusion (famfixed19 port): famfixed2's chest weld smoothed prim
    // seams, but welding leather creases degraded strap/clasp shading --
    // restoring authored leather normals returned clasps to official
    // families levels. Coincident groups touching leather-assigned
    // triangles keep authored normals verbatim; other seam groups weld.
    {
      const baked2 = dm.baked
      if (baked2 && baked2.normals && baked2.positions && baked2.indices && baked2.indices.length) {
        const posA2 = baked2.positions, nrmA2 = baked2.normals, idxA2 = baked2.indices
        const isLeatherEntry = e => !!e && (/leather/i.test(e.name || '') || /leather/i.test(e.surface || ''))
        const meshTriEntry = regions.triEntry || null
        const triIsLeather = t => meshTriEntry ? isLeatherEntry(meshTriEntry[t]) : isLeatherEntry(pbr)
        const vertTris = new Map()
        const triCount2 = Math.floor(idxA2.length / 3)
        for (let t = 0; t < triCount2; t++) {
          for (let c = 0; c < 3; c++) {
            const vi = idxA2[t * 3 + c]
            let arr = vertTris.get(vi)
            if (!arr) { arr = []; vertTris.set(vi, arr) }
            arr.push(t)
          }
        }
        const groups2 = new Map()
        for (let vi = 0; vi < posA2.length / 3; vi++) {
          const k = posA2[vi * 3].toFixed(3) + ',' + posA2[vi * 3 + 1].toFixed(3) + ',' + posA2[vi * 3 + 2].toFixed(3)
          let g = groups2.get(k); if (!g) { g = []; groups2.set(k, g) } g.push(vi)
        }
        const groupNormal = vi => {
          const l = Math.hypot(nrmA2[vi * 3], nrmA2[vi * 3 + 1], nrmA2[vi * 3 + 2]) || 1
          return [nrmA2[vi * 3] / l, nrmA2[vi * 3 + 1] / l, nrmA2[vi * 3 + 2] / l]
        }
        for (const g of groups2.values()) {
          if (g.length < 2) continue
          let leatherTouch = false
          for (const vi of g) {
            const tl = vertTris.get(vi) || []
            for (const t of tl) if (triIsLeather(t)) { leatherTouch = true; break }
            if (leatherTouch) break
          }
          if (leatherTouch) continue
          // Mean-gate weld (iter36 revert of iter35 chaining, which
          // regressed seam audits): weld the whole group to its mean
          // normal only when every copy agrees within 45deg of it.
          let mx = 0, my = 0, mz = 0
          for (const vi of g) { const nn2 = groupNormal(vi); mx += nn2[0]; my += nn2[1]; mz += nn2[2] }
          const ml = Math.hypot(mx, my, mz); if (!ml) continue
          mx /= ml; my /= ml; mz /= ml
          let ok = true
          for (const vi of g) { const nn2 = groupNormal(vi); if (nn2[0] * mx + nn2[1] * my + nn2[2] * mz < 0.7071) { ok = false; break } }
          if (!ok) continue
          for (const vi of g) { nrmA2[vi * 3] = mx; nrmA2[vi * 3 + 1] = my; nrmA2[vi * 3 + 2] = mz }
        }
      }
    }

    // Glass smooth normals (iter36/45): transparent cup surfaces render
    // authored split normals as hard facets (face angles to ~96deg at
    // the rim); recompute area-weighted smooth normals for
    // glass-surface regions only. Cluster-aware (iter45): each vertex
    // averages only faces within 60deg of its authored normal, so the
    // lip fold (outer wall / rim top / inner wall) keeps sharp shell
    // boundaries instead of cross-fold averaged normals shading as
    // teeth on the lip interior.
    for (const region of regions) {
      if (!region.entry || region.entry.surface !== 'glass') continue
      const pa = dm.baked.positions, na = dm.baked.normals, ia = region.indices
      if (!pa || !na || !ia) continue
      const acc = new Float32Array(na.length)
      const onorm = new Float32Array(na.length)
      for (let vi = 0; vi < na.length; vi += 3) {
        const l = Math.hypot(na[vi], na[vi + 1], na[vi + 2]) || 1
        onorm[vi] = na[vi] / l; onorm[vi + 1] = na[vi + 1] / l; onorm[vi + 2] = na[vi + 2] / l
      }
      for (let t = 0; t + 2 < ia.length; t += 3) {
        const a = ia[t] * 3, b = ia[t + 1] * 3, c = ia[t + 2] * 3
        const ux = pa[b] - pa[a], uy = pa[b + 1] - pa[a + 1], uz = pa[b + 2] - pa[a + 2]
        const vx = pa[c] - pa[a], vy = pa[c + 1] - pa[a + 1], vz = pa[c + 2] - pa[a + 2]
        const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx
        const fl = Math.hypot(fx, fy, fz); if (!fl) continue
        const nx = fx / fl, ny = fy / fl, nz = fz / fl
        for (const vi of [ia[t], ia[t + 1], ia[t + 2]]) {
          const o = vi * 3
          if (onorm[o] * nx + onorm[o + 1] * ny + onorm[o + 2] * nz < 0.5) continue
          acc[o] += fx; acc[o + 1] += fy; acc[o + 2] += fz
        }
      }
      for (let vi = 0; vi < na.length; vi += 3) {
        const l = Math.hypot(acc[vi], acc[vi + 1], acc[vi + 2]); if (!l) continue
        na[vi] = acc[vi] / l; na[vi + 1] = acc[vi + 1] / l; na[vi + 2] = acc[vi + 2] / l
      }
    }

    for (const region of regions) {
      const rpbr = region.entry
      const rAlpha = rpbr.alpha !== undefined ? rpbr.alpha : 1
      // Emissive map texels already carry colour/intensity (white factor);
      // scalar-only regions glow with their own paint colour.
      const rEmissive = emissiveMapUrl ? [1, 1, 1] : rpbr.emissive
      // Per-region texel alpha (iter48): translucent zones (glasses
      // lenses) inside an otherwise opaque mesh need BLEND even when
      // the whole-mesh sampled mean is opaque.
      let regionAlphaMean = sampledAlphaMean
      if (croppedBase && dm.colorRect && dm.baked.uvs && region.indices && region.indices.length) {
        const rStep = Math.max(3, Math.floor(region.indices.length / 1500) * 3)
        let rSum = 0, rN = 0
        for (let i = 0; i + 2 < region.indices.length; i += rStep) {
          let u = 0; let v = 0
          for (let c = 0; c < 3; c++) { const vi2 = region.indices[i + c] * 2; u += dm.baked.uvs[vi2]; v += dm.baked.uvs[vi2 + 1] }
          u /= 3; v /= 3
          const x = Math.min(AW - 1, Math.max(0, Math.floor((dm.colorRect[0] + u * dm.colorRect[2]) * AW)))
          const y = Math.min(AH - 1, Math.max(0, Math.floor((dm.colorRect[1] + v * dm.colorRect[3]) * AH)))
          rSum += atlasImageData[(y * AW + x) * 4 + 3]; rN++
        }
        if (rN) regionAlphaMean = rSum / rN
      }
      const regionAlphaLow = regionAlphaMean < 200
      // Map strength 0.15 (families export has no emissive at all and
      // reads correct): bake texels include broad dim washes that blow
      // out cyan/white in Blender at 0.4-1.0. 0.15 keeps saturated
      // tentacle/vein texels visibly glowing without the wash.
      const rEmissiveStrength = emissiveMapUrl ? 0.15 : (rpbr.emissive && !noEmissive ? 1.0 : undefined)

      let flatColor = null
      if (!baseImage && rpbr.stops && rpbr.stops.length) {
        const mid = rpbr.stops[Math.min(1, rpbr.stops.length - 1)]
        const srgbToLinear = c => {
          c = Math.min(1, Math.max(0, c))
          return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
        }
        flatColor = mid.map(srgbToLinear)
      }

      const surf = rpbr.surface || ''
      const isGlossySurf = surf === 'metal' || surf === 'plastic' || surf === 'glass' || surf === 'gem' || rAlpha < 0.5
      // Per-texel sheen only where the paint actually sheens (families
      // gates sheen by paint def too); otherwise A-texel sparkle appears
      // on hair/armour where HF sheen is zero.
      const useSheenTex = !!(sheenUrl && rpbr.sheen > 0.02)
      // Sheen tint: dominant paint colour (linearised), matching HF's
      // diffuse-tinted sheen instead of uniform grey.
      let sheenTint = [1, 1, 1]
      if (rpbr.stops && rpbr.stops.length) {
        const mid = rpbr.stops[Math.min(1, rpbr.stops.length - 1)]
        const toLin = c => { c = Math.min(1, Math.max(0, c)); return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4) }
        sheenTint = mid.map(toLin)
      }
      // Physical-texel scalar override (iter30, multi-body only):
      // merged models' garments assigned def scalars (metal=1,
      // rough~0.27) contradict their own physical texels (rough
      // 0.81-0.94) and render chrome-plastic; raise roughness to the
      // texel mean and drop metallic when texels are dielectric.
      const baseMetallic = (rpbr.metallic === 0 && surf === 'gem') ? familyPbr('gem').metallic
        : (surf === 'metal' && rpbr.metallic === 0 && stats && stats.meanMetal > 0.05) ? stats.meanMetal : rpbr.metallic
      const baseRoughness = surf === 'metal' ? 0.25 : rpbr.roughness
      const texelPhys = region.physMean || (stats ? { rough: stats.meanRough, metal: stats.meanMetal } : null)
      const scalars = physicalScalarOverride(
        { surface: surf, metallic: baseMetallic, roughness: baseRoughness },
        texelPhys, dm._multiBodySkeleton && !isEye && !isEyebrow)
      meshDatas.push({
        name: dm.name,
        positions: dm.baked.positions,
        normals: dm.baked.normals,
        tangents: null,
        uvs: exportUvs,
        indices: region.indices,
        material: {
          name: dm.name,
          image: baseImage || undefined,
          imageTransform: baseTransform,
          color: flatColor || undefined,
          // Families scalar PBR (official families export recipe,
          // user-verified smoother in Blender): metallic/roughness/
          // clearcoat are per-paint scalars from the paint defs (or
          // family fallback), no MR/normal/occlusion textures anywhere
          // — texel-driven specular variation was the streak/molten-
          // chrome source. Metal-surface paints get the families'
          // uniform rough 0.25 (dull light-grey metal like HF; a loop
          // test at 0.18 read dark/sharp mirror instead and was reverted).
          // Breast plates get
          // their metal from the split Gun Metal regions, straps stay
          // leather-matte. Sheen is the families grey scalar (per-texel
          // sheen texels sparkled on hair/armour in comparison renders).
          // Metallic falls back to face-sampled texel metalness when a
          // metal-surface paint def carries no metal value (paint_37:
          // def metal 0 but families scalar 0.3 from bake texels).
          metallic: surf === 'glass' ? 0 : scalars.metallic,
          roughness: surf === 'glass' ? 0.35 : scalars.roughness,
          clearcoat: rpbr.clearcoat,
          // Damp sheen where the physical override raised roughness a
          // lot: def sheen 1.0 on now-matte zones reads as plastic rim.
          sheenFactor: scalars.roughness > baseRoughness + 0.3 ? rpbr.sheen * 0.5 : rpbr.sheen,
          // Glass regions (iter46): outer shell frosty translucent
          // single-sided, inner shell opaque single-sided (shell split
          // in splitGlassShellRegions) — inner wall depth-sorts behind
          // the outer wall instead of teeth-sorting over the lip, and
          // no backface diamonds. Wine stays outer-surface only.
          alphaMode: surf === 'glass' ? (region.glassInner ? undefined : 'BLEND') : ((rAlpha < 0.5 || meshAlphaLow || regionAlphaLow) ? 'BLEND' : undefined),
          doubleSide: surf === 'glass' ? false : undefined,
          // Explicit alpha factor only when the texture doesn't already
          // carry the transparency (surface texels mostly opaque, or no
          // texture): glTF multiplies factor × texel, so passing alpha
          // on top of already-transparent texels would double-fade.
          alpha: surf === 'glass' ? undefined : ((rAlpha < 0.5 && sampledAlphaMean > 200 && sampledAlphaStd < 25 && islandAlphaStd < 25) ? rAlpha : undefined),
          extras: {
            hfSurface: rpbr.surface || undefined,
            hfAlpha: rAlpha < 0.999 ? +rAlpha.toFixed(3) : undefined,
            hfEmissiveStrength: rEmissiveStrength,
            hfMeshName: dm.name,
            hfPaintName: rpbr.name || undefined,
            hfRect: dm.rect ? dm.rect.map(v => +v.toFixed(5)) : undefined
          },
          emissive: rEmissiveStrength ? rEmissive : undefined,
          emissiveMap: emissiveMapUrl || undefined,
          emissiveStrength: rEmissiveStrength
        }
      })
    }
  }

  if (droppedUnpainted.length) console.log(`[Herosaver exact] dropped ${droppedUnpainted.length} unnamed unpainted shell(s): ${droppedUnpainted.join(', ')}`)
  console.log(`[Herosaver exact] ${meshDatas.length} mesh(es): ${meshDatas.map(m => m.name).join(', ')}`)
  saveAs(new Blob([exportDirectGLB(meshDatas, { name: 'herosaver', rawYUp: true })], { type: 'model/gltf-binary' }), `${base}_v2_families.glb`)
  hsNotify('GLB saved: ' + base + '_v2_families.glb')
}

window.saveGlbFamilies = window.saveGlbExact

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
  hsNotify('Textures saved')
}
