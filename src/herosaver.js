/* global Blob */

import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js'
import { saveAs } from 'file-saver'
import { character, getName, process } from './utils'
import { removeCubeTriangles, removeCubeFromSTL } from './cube-remover'
import { exportMTL, exportOBJFromTriangles } from './obj-exporter'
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

  const pushTriangle = (a, b, c, uva, uvb, uvc) => {
    const triangle = { vertices: [a, b, c], normal: faceNormal(a, b, c) }
    if (uva && uvb && uvc) triangle.uvs = [uva, uvb, uvc]
    triangles.push(triangle)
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

    // Map this part's 0..1 UVs into its rectangle of the shared atlas. Values
    // are in the atlas's own UV space; the OBJ writer flips V for Blender's
    // bottom-left image origin while glTF uses the top-left origin as-is (the
    // saved atlas PNG is stored with v = 0 at the top row).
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
          [a.x, a.y, a.z], [b.x, b.y, b.z], [c.x, c.y, c.z],
          uvs ? readFaceUV(uvs[0]) : null, uvs ? readFaceUV(uvs[1]) : null, uvs ? readFaceUV(uvs[2]) : null
        )
      })
    }
  })

  if (missingRects.size) {
    console.warn('[Herosaver] No atlas rectangle for meshes:', [...missingRects].join(', '))
  }

  return triangles
}

// export character as OBJ file with the surrounding cube/shell removed.
// Writes OBJ + MTL + the color atlas PNG the MTL references, so importing the
// OBJ in Blender comes in with a textured material already assigned.
window.saveObj = subdivisions => {
  const base = getFileBase()
  const mtlName = `${base}.mtl`
  const textureName = `${base}_colorAtlas.png`

  const group = process(character, subdivisions, !!character.data.mirroredPose)
  const triangles = removeCubeTriangles(collectTriangles(group))

  saveAs(new Blob([exportOBJFromTriangles(triangles, { mtlName, materialName: 'herosaver' })], { type: 'text/plain;charset=utf-8' }), `${base}.obj`)
  saveAs(new Blob([exportMTL({ materialName: 'herosaver', textureName })], { type: 'text/plain;charset=utf-8' }), mtlName)

  const atlas = getColorAtlasTarget()
  if (atlas && atlas.texture) {
    const canvas = readTargetToCanvas(atlas)
    bakeEyes(canvas)
    saveCanvasPNG(canvas, textureName)
  }
}

// HeroForge's physical atlas stores R = roughness, G = metalness (see the
// Physical fragment shader). glTF's metallicRoughness texture wants
// G = roughness, B = metalness, so repack the channels.
//
// The atlas is sparse: parts that don't use it are left at (0, 0, 0), and a
// literal roughness/metalness of 0 is a perfect mirror - that made everything
// look wrong in Blender. Those texels get the shader's defaults instead
// (roughness 0.8, metalness 0).
const repackMetallicRoughness = canvas => {
  const ctx = canvas.getContext('2d')
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const d = image.data
  for (let i = 0; i < d.length; i += 4) {
    let roughness = d[i]
    let metalness = d[i + 1]
    if (roughness === 0 && metalness === 0 && d[i + 2] === 0) {
      roughness = 204 // 0.8
      metalness = 0
    }
    d[i] = 255
    d[i + 1] = roughness
    d[i + 2] = metalness
    d[i + 3] = 255
  }
  ctx.putImageData(image, 0, 0)
  return canvas
}

// Sheen lives in the physical atlas alpha channel (see the Physical fragment
// shader). glTF core has no sheen, so it is exported as a grayscale
// KHR_materials_sheen color texture, sRGB-encoded per the spec.
const extractSheen = canvas => {
  const src = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height)

  const out = document.createElement('canvas')
  out.width = canvas.width
  out.height = canvas.height
  const outCtx = out.getContext('2d')
  const image = outCtx.createImageData(out.width, out.height)

  const toSRGB = l => (l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055)

  for (let i = 0; i < src.data.length; i += 4) {
    const sheen = Math.round(toSRGB(src.data[i + 3] / 255) * 255)
    image.data[i] = sheen
    image.data[i + 1] = sheen
    image.data[i + 2] = sheen
    image.data[i + 3] = 255
  }

  outCtx.putImageData(image, 0, 0)
  return out
}

// export character as GLB (glTF binary): same geometry and cube removal as the
// OBJ, but with PBR material maps - base color, metallic/roughness and sheen -
// which MTL cannot express. Single self-contained file with embedded PNGs.
window.saveGlb = subdivisions => {
  const base = getFileBase()
  const group = process(character, subdivisions, !!character.data.mirroredPose)
  const triangles = removeCubeTriangles(collectTriangles(group))

  const images = {}
  const colorTarget = getColorAtlasTarget()
  if (colorTarget && colorTarget.texture) {
    const canvas = readTargetToCanvas(colorTarget)
    bakeEyes(canvas)
    images.baseColor = canvas.toDataURL('image/png')
  }

  const bake = getColorBake()
  const physicalTarget = bake && bake.targetsRGBA && bake.targetsRGBA.physical
  if (physicalTarget && physicalTarget.texture) {
    const physical = readTargetToCanvas(physicalTarget)
    // Sheen must be read before the repack overwrites the alpha channel.
    images.sheen = extractSheen(physical).toDataURL('image/png')
    images.metallicRoughness = repackMetallicRoughness(physical).toDataURL('image/png')
  }

  saveAs(new Blob([exportGLBFromTriangles(triangles, { images, name: 'herosaver' })], { type: 'model/gltf-binary' }), `${base}.glb`)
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
