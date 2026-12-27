import { MeshBasicMaterial, Group, Mesh, Matrix4, Vector3 } from 'three'
import { SubdivisionModifier } from 'three/examples/jsm/modifiers/SubdivisionModifier.js'

// Resolved lazily, not at bundle load: the loader fetches and evals this
// bundle asynchronously, and if CK is not ready yet a load-time destructure
// throws and kills the whole bundle (HEROSAVER_BUILD never gets set).
// Export entry points call refreshCharacter() first.
export let character = window.CK && window.CK.character

export const refreshCharacter = () => {
  character = window.CK && window.CK.character
  return character
}

export const getName = () => character.data.meta.character_name === '' | !character.data.meta.character_name ? 'Hero' : character.data.meta.character_name

// TODO: see this for better smoothing?: https://discourse.threejs.org/t/how-soften-hard-edges/6919
export const subdivide = (geometry, subdivisions) => new SubdivisionModifier(subdivisions).modify(geometry)

const mirror = (geometry) => {
  const tempXYZ = [0, 0, 0]
  if (geometry.index) geometry.copy(geometry.toNonIndexed())

  const position = geometry.attributes.position
  const uv = geometry.attributes.uv

  for (let i = 0; i < position.array.length / 9; i++) {
    // Swap the first and third corner of every triangle (this also flips the
    // winding), keeping any per-corner UVs attached to the same corners.
    for (let k = 0; k < 3; k++) {
      tempXYZ[k] = position.array[i * 9 + k]
      position.array[i * 9 + k] = position.array[i * 9 + 6 + k]
      position.array[i * 9 + 6 + k] = tempXYZ[k]
    }
    if (uv) {
      for (let k = 0; k < 2; k++) {
        tempXYZ[k] = uv.array[i * 6 + k]
        uv.array[i * 6 + k] = uv.array[i * 6 + 4 + k]
        uv.array[i * 6 + 4 + k] = tempXYZ[k]
      }
    }
  }
  return geometry
}

// Bakes a skinned vertex into world space using HeroForge's exact vertex shader formula
// (reverse-engineered from the GLSL source via gl.getShaderSource):
//
//   1. Apply morph deltas (stored as plain geometry attributes morphTarget0..N).
//   2. skinVertex = bindMatrix * vec4(morphed, 1.0)
//   3. For each influence in skin0, skin1, skin2 (each vec4 = [boneIdx0,val0,boneIdx1,val1]):
//        weight = abs(mod(val + 1.0, 2.0) - 1.0)   ← sawtooth decode, gives [0..1]
//        skinned += getBoneMatrix(boneIdx) * skinVertex * weight
//        skinSum += weight
//   4. skinned /= skinSum
//   5. result = bindMatrixInverse * skinned
//
// getBoneMatrix(i) == boneWorld[i] * boneInverse[i], read from skeleton.boneTexture.
// Only skin0/skin1/skin2 are read by the shader (6 influences); skin3 is ignored.
const bakeSkinnedVertex = (() => {
  const tempMatrix = new Matrix4()
  const tempVec = new Vector3()

  // Decode HeroForge's sawtooth-encoded blend weight: abs(mod(v + 1.0, 2.0) - 1.0)
  const decodeWeight = (v) => {
    let m = (v + 1.0) % 2.0
    if (m < 0) m += 2.0 // ensure non-negative (matches GLSL mod behaviour)
    return Math.abs(m - 1.0)
  }

  // Optional boneMatrixProvider(mesh, boneIndex, skeleton) may return a
  // Matrix4-like {elements} to use instead of bone.matrixWorld *
  // boneInverse (null/undefined keeps the default recompute). Default
  // behaviour (no provider) is unchanged.
  return (mesh, index, boneMatrixProvider) => {
    const geometry = mesh.geometry
    const posAttr = geometry.getAttribute('position')

    // Step 1: base position + morph targets.
    // HeroForge stores morph deltas as plain attributes (morphTarget0, morphTarget1...).
    const morphed = new Vector3(
      posAttr.getX(index),
      posAttr.getY(index),
      posAttr.getZ(index)
    )

    const influences = mesh.morphTargetInfluences || []
    for (let mt = 0; mt < influences.length; mt++) {
      const influence = influences[mt]
      if (!influence) continue
      let morphAttr = null
      if (geometry.morphAttributes && geometry.morphAttributes.position) {
        morphAttr = geometry.morphAttributes.position[mt]
      }
      if (!morphAttr) morphAttr = geometry.getAttribute('morphTarget' + mt)
      if (!morphAttr) continue
      morphed.x += morphAttr.getX(index) * influence
      morphed.y += morphAttr.getY(index) * influence
      morphed.z += morphAttr.getZ(index) * influence
    }

    // Step 2: apply bindMatrix (typically identity, but correct to include).
    morphed.applyMatrix4(mesh.bindMatrix)

    // Steps 3–4: weighted sum over skin0, skin1, skin2 (shader ignores skin3).
    // Geometries without a skinNames list still carry all three attributes,
    // so default to all of them: reading only skin0 leaves every vertex
    // weighted purely by skin1/skin2 with a zero total (see the fallback
    // below).
    const activeSkinNames = (geometry.skinNames || ['skin0', 'skin1', 'skin2']).slice(0, 3)
    const skinned = new Vector3()
    let skinSum = 0

    for (const sname of activeSkinNames) {
      const attr = geometry.getAttribute(sname)
      if (!attr) continue

      const pairsPerAttr = attr.itemSize / 2
      const base = index * attr.itemSize
      for (let p = 0; p < pairsPerAttr; p++) {
        const boneIndex = Math.round(attr.array[base + p * 2])
        const weight = decodeWeight(attr.array[base + p * 2 + 1])
        if (!weight) continue

        const bone = mesh.skeleton.bones[boneIndex]
        const inverse = mesh.skeleton.boneInverses[boneIndex]
        if (!bone || !inverse) continue

        // boneMatrix = boneWorld * boneInverse (mirrors what the shader reads from boneTexture)
        const provided = boneMatrixProvider ? boneMatrixProvider(mesh, boneIndex, mesh.skeleton) : null
        if (provided && provided.elements) tempMatrix.copy(provided)
        else tempMatrix.multiplyMatrices(bone.matrixWorld, inverse)
        tempVec.copy(morphed).applyMatrix4(tempMatrix).multiplyScalar(weight)
        skinned.add(tempVec)
        skinSum += weight
      }
    }

    // Step 5: normalize and apply bindMatrixInverse.
    // A zero weight total (no readable influence: missing attribute, unknown
    // bone, or weights that decode to 0) used to return the zero vector here,
    // collapsing every such vertex onto a single point - whole limbs arrived
    // as degenerate spike fans at the bind-matrix origin. Fall back to the
    // unskinned (bind-pose) position instead, which is at worst unposed but
    // keeps the part's shape.
    if (skinSum > 1e-6) {
      skinned.divideScalar(skinSum)
      return skinned.applyMatrix4(mesh.bindMatrixInverse)
    }
    return morphed.applyMatrix4(mesh.bindMatrixInverse)
  }
})()

// Normal twin of bakeSkinnedVertex: same morph + skinning pipeline applied
// to the normal attribute (rotations only, via transformDirection), so the
// direct exporter can keep HeroForge's authored smooth normals instead of
// recomputing them from the baked triangles. Zero-weight vertices fall back
// to the bind-pose normal, mirroring the position fallback.
const bakeSkinnedNormal = (() => {
  const tempMatrix = new Matrix4()
  const tempVec = new Vector3()

  const decodeWeight = (v) => {
    let m = (v + 1.0) % 2.0
    if (m < 0) m += 2.0
    return Math.abs(m - 1.0)
  }

  return (mesh, index, boneMatrixProvider) => {
    const geometry = mesh.geometry
    const normalAttr = geometry.getAttribute('normal')
    const morphed = new Vector3(
      normalAttr.getX(index),
      normalAttr.getY(index),
      normalAttr.getZ(index)
    )

    const influences = mesh.morphTargetInfluences || []
    for (let mt = 0; mt < influences.length; mt++) {
      const influence = influences[mt]
      if (!influence) continue
      let morphAttr = null
      if (geometry.morphAttributes && geometry.morphAttributes.normal) {
        morphAttr = geometry.morphAttributes.normal[mt]
      }
      if (!morphAttr) morphAttr = geometry.getAttribute('morphTargetNormal' + mt) || geometry.getAttribute('morphNormal' + mt)
      if (!morphAttr) continue
      morphed.x += morphAttr.getX(index) * influence
      morphed.y += morphAttr.getY(index) * influence
      morphed.z += morphAttr.getZ(index) * influence
    }

    morphed.transformDirection(mesh.bindMatrix)

    const activeSkinNames = (geometry.skinNames || ['skin0', 'skin1', 'skin2']).slice(0, 3)
    const skinned = new Vector3()
    let skinSum = 0

    for (const sname of activeSkinNames) {
      const attr = geometry.getAttribute(sname)
      if (!attr) continue

      const pairsPerAttr = attr.itemSize / 2
      const base = index * attr.itemSize
      for (let p = 0; p < pairsPerAttr; p++) {
        const boneIndex = Math.round(attr.array[base + p * 2])
        const weight = decodeWeight(attr.array[base + p * 2 + 1])
        if (!weight) continue

        const bone = mesh.skeleton.bones[boneIndex]
        const inverse = mesh.skeleton.boneInverses[boneIndex]
        if (!bone || !inverse) continue

        const providedN = boneMatrixProvider ? boneMatrixProvider(mesh, boneIndex, mesh.skeleton) : null
        if (providedN && providedN.elements) tempMatrix.copy(providedN)
        else tempMatrix.multiplyMatrices(bone.matrixWorld, inverse)
        tempVec.copy(morphed).transformDirection(tempMatrix).multiplyScalar(weight)
        skinned.add(tempVec)
        skinSum += weight
      }
    }

    if (skinSum > 1e-6) {
      skinned.normalize()
      return skinned.transformDirection(mesh.bindMatrixInverse)
    }
    return morphed.transformDirection(mesh.bindMatrixInverse)
  }
})()

// Bake one mesh for the exact GLB exporter: skinned/morphed positions and
// normals in raw three.js world space (Y-up, scene units), with the
// original index buffer and UVs
// preserved. No subdivision and no triangle-soup expansion: shared vertices
// stay shared, so authored normals and UV seams survive. The caller must
// have updated world matrices (character.updateMatrixWorld(true)) first.
export const bakeDirectGeometry = (mesh, mirroredPose, boneMatrixProvider) => {
  const geometry = mesh.geometry
  const posAttr = geometry.getAttribute('position')
  const normalAttr = geometry.getAttribute('normal')
  const uvAttr = geometry.getAttribute('uv')
  const count = posAttr.count

  const isSkinned = mesh.isSkinnedMesh ||
    (mesh.skeleton && mesh.skeleton.bones && mesh.skeleton.bones.length > 0)

  const positions = new Float32Array(count * 3)
  const normals = normalAttr ? new Float32Array(count * 3) : null

  for (let i = 0; i < count; i++) {
    let vertex
    if (isSkinned) {
      vertex = bakeSkinnedVertex(mesh, i, boneMatrixProvider).applyMatrix4(mesh.matrixWorld)
    } else {
      vertex = new Vector3(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i))
        .applyMatrix4(mesh.matrixWorld)
    }
    positions[i * 3] = vertex.x; positions[i * 3 + 1] = vertex.y; positions[i * 3 + 2] = vertex.z

    if (normalAttr) {
      let normal
      if (isSkinned) {
        normal = bakeSkinnedNormal(mesh, i, boneMatrixProvider).transformDirection(mesh.matrixWorld)
      } else {
        normal = new Vector3(normalAttr.getX(i), normalAttr.getY(i), normalAttr.getZ(i))
          .transformDirection(mesh.matrixWorld)
      }
      normals[i * 3] = normal.x; normals[i * 3 + 1] = normal.y; normals[i * 3 + 2] = normal.z
    }
  }

  const indices = geometry.index
    ? Array.from(geometry.index.array)
    : Array.from({ length: count }, (_, i) => i)
  const srcTriCount = Math.floor(indices.length / 3)
  if (mirroredPose) {
    // Mirrored skeletons flip triangle winding (same correction mirror()
    // applies to the soup path); swapping index order keeps shared
    // vertices shared instead of converting to non-indexed.
    for (let i = 0; i + 2 < indices.length; i += 3) {
      const t = indices[i + 1]; indices[i + 1] = indices[i + 2]; indices[i + 2] = t
    }
  }

  // Drop degenerate triangles (collapsed corners from skinning glitches or
  // the source mesh): invisible, but they poison normals and selection.
  const kept = []
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i] * 3; const b = indices[i + 1] * 3; const c = indices[i + 2] * 3
    const ux = positions[b] - positions[a]; const uy = positions[b + 1] - positions[a + 1]; const uz = positions[b + 2] - positions[a + 2]
    const vx = positions[c] - positions[a]; const vy = positions[c + 1] - positions[a + 1]; const vz = positions[c + 2] - positions[a + 2]
    const cx = uy * vz - uz * vy; const cy = uz * vx - ux * vz; const cz = ux * vy - uy * vx
    // Scale-relative degeneracy: drop only collinear/collapsed triangles
    // (cross ~ 0 vs the triangle's own longest edge), in any unit system.
    const maxEdge2 = Math.max(
      ux * ux + uy * uy + uz * uz,
      vx * vx + vy * vy + vz * vz,
      (positions[c] - positions[b]) ** 2 + (positions[c + 1] - positions[b + 1]) ** 2 + (positions[c + 2] - positions[b + 2]) ** 2
    )
    if (cx * cx + cy * cy + cz * cz >= 1e-14 * maxEdge2 * maxEdge2) kept.push(indices[i], indices[i + 1], indices[i + 2])
  }

  // Winding/normal consistency: mirrored-skeleton kits can bake with
  // triangle winding opposite to their authored vertex normals (the
  // global mirroredPose flip above cannot correct per-mesh HF winding
  // conventions, which differ between mirrored counterparts -- e.g.
  // k_4/k_7/k_24 bake inverted while k_5/k_6 bake correct). Inverted
  // winding makes renderers flip shading normals for back faces, so the
  // surface reflects the opposite environment (chrome-silver tubes in
  // photo HDRI where the processed model shows dark bronze). If mean
  // face-normal vs vertex-normal agreement is clearly negative, flip
  // index order so winding matches the authored normals.
  if (normals && kept.length >= 30) {
    let dotSum = 0
    let dotN = 0
    for (let i = 0; i + 2 < kept.length; i += 3) {
      const a = kept[i] * 3; const b = kept[i + 1] * 3; const c = kept[i + 2] * 3
      const ux = positions[b] - positions[a]; const uy = positions[b + 1] - positions[a + 1]; const uz = positions[b + 2] - positions[a + 2]
      const vx = positions[c] - positions[a]; const vy = positions[c + 1] - positions[a + 1]; const vz = positions[c + 2] - positions[a + 2]
      let fx = uy * vz - uz * vy; let fy = uz * vx - ux * vz; let fz = ux * vy - uy * vx
      const fl = Math.hypot(fx, fy, fz); if (!fl) continue
      fx /= fl; fy /= fl; fz /= fl
      let nx = normals[a] + normals[b] + normals[c]
      let ny = normals[a + 1] + normals[b + 1] + normals[c + 1]
      let nz = normals[a + 2] + normals[b + 2] + normals[c + 2]
      const nl = Math.hypot(nx, ny, nz); if (!nl) continue
      nx /= nl; ny /= nl; nz /= nl
      dotSum += fx * nx + fy * ny + fz * nz; dotN++
    }
    if (dotN >= 10 && dotSum / dotN < -0.2) {
      for (let i = 0; i + 2 < kept.length; i += 3) {
        const t = kept[i + 1]; kept[i + 1] = kept[i + 2]; kept[i + 2] = t
      }
    }
  }

  let outNormals = normals
  if (!outNormals) {
    // No authored normals: derive smooth per-vertex normals from the baked
    // indexed geometry (area-weighted, shared vertices stay smooth).
    outNormals = new Float32Array(count * 3)
    for (let i = 0; i + 2 < kept.length; i += 3) {
      const a = kept[i] * 3; const b = kept[i + 1] * 3; const c = kept[i + 2] * 3
      const ux = positions[b] - positions[a]; const uy = positions[b + 1] - positions[a + 1]; const uz = positions[b + 2] - positions[a + 2]
      const vx = positions[c] - positions[a]; const vy = positions[c + 1] - positions[a + 1]; const vz = positions[c + 2] - positions[a + 2]
      const cx = uy * vz - uz * vy; const cy = uz * vx - ux * vz; const cz = ux * vy - uy * vx
      for (const vi of [a, b, c]) {
        outNormals[vi] += cx; outNormals[vi + 1] += cy; outNormals[vi + 2] += cz
      }
    }
    for (let i = 0; i < count; i++) {
      const len = Math.hypot(outNormals[i * 3], outNormals[i * 3 + 1], outNormals[i * 3 + 2])
      if (len > 0) {
        outNormals[i * 3] /= len; outNormals[i * 3 + 1] /= len; outNormals[i * 3 + 2] /= len
      } else {
        outNormals[i * 3 + 2] = 1
      }
    }
  }

  const uvs = uvAttr ? new Float32Array(uvAttr.array) : null

  // Weld corners whose baked attributes are identical. Indexed sources are
  // already shared, so this is a no-op for them; non-indexed sources (per-
  // corner soup, e.g. after subdivision-style processing upstream) get
  // their sharing back exactly where position+normal+UV agree - smooth
  // surfaces become connected again (Blender's L-select works, shading
  // seams stay where authored normals/UVs split). Corners merged here had
  // identical positions, so no new degenerate triangles can appear.
  const weldMap = new Map()
  const remap = new Uint32Array(count)
  const wPos = []
  const wNorm = []
  const wUv = uvs ? [] : null
  for (let i = 0; i < count; i++) {
    const p = i * 3
    let k = Math.round(positions[p] * 100000) + ',' + Math.round(positions[p + 1] * 100000) + ',' + Math.round(positions[p + 2] * 100000) +
      '|' + Math.round(outNormals[p] * 10000) + ',' + Math.round(outNormals[p + 1] * 10000) + ',' + Math.round(outNormals[p + 2] * 10000)
    if (uvs) k += '|' + Math.round(uvs[i * 2] * 100000) + ',' + Math.round(uvs[i * 2 + 1] * 100000)
    let idx = weldMap.get(k)
    if (idx === undefined) {
      idx = wPos.length / 3
      weldMap.set(k, idx)
      wPos.push(positions[p], positions[p + 1], positions[p + 2])
      wNorm.push(outNormals[p], outNormals[p + 1], outNormals[p + 2])
      if (wUv) wUv.push(uvs[i * 2], uvs[i * 2 + 1])
    }
    remap[i] = idx
  }

  const weldedPositions = new Float32Array(wPos)
  const weldedNormals = new Float32Array(wNorm)
  const weldedUvs = wUv ? new Float32Array(wUv) : null
  const weldedIndices = new Uint32Array(kept.map(i => remap[i]))

  // Per-vertex tangents for normal mapping (HeroForge meshes carry no
  // tangent attribute; the preview shader derives frames in-shader).
  // Accumulated from triangle UV/position derivatives, orthogonalized
  // against the baked normals, handedness from accumulated bitangents.
  let tangents = null
  if (weldedUvs) {
    const vCount = weldedPositions.length / 3
    const tanAcc = new Float32Array(vCount * 3)
    const bitAcc = new Float32Array(vCount * 3)
    for (let t = 0; t + 2 < weldedIndices.length; t += 3) {
      const i0 = weldedIndices[t]; const i1 = weldedIndices[t + 1]; const i2 = weldedIndices[t + 2]
      const p0 = i0 * 3; const p1 = i1 * 3; const p2 = i2 * 3
      const e1x = weldedPositions[p1] - weldedPositions[p0]
      const e1y = weldedPositions[p1 + 1] - weldedPositions[p0 + 1]
      const e1z = weldedPositions[p1 + 2] - weldedPositions[p0 + 2]
      const e2x = weldedPositions[p2] - weldedPositions[p0]
      const e2y = weldedPositions[p2 + 1] - weldedPositions[p0 + 1]
      const e2z = weldedPositions[p2 + 2] - weldedPositions[p0 + 2]
      const duv1x = weldedUvs[i1 * 2] - weldedUvs[i0 * 2]
      const duv1y = weldedUvs[i1 * 2 + 1] - weldedUvs[i0 * 2 + 1]
      const duv2x = weldedUvs[i2 * 2] - weldedUvs[i0 * 2]
      const duv2y = weldedUvs[i2 * 2 + 1] - weldedUvs[i0 * 2 + 1]
      const det = duv1x * duv2y - duv2x * duv1y
      if (Math.abs(det) < 1e-12) continue
      const inv = 1 / det
      const tx = (e1x * duv2y - e2x * duv1y) * inv
      const ty = (e1y * duv2y - e2y * duv1y) * inv
      const tz = (e1z * duv2y - e2z * duv1y) * inv
      const bx = (e2x * duv1x - e1x * duv2x) * inv
      const by = (e2y * duv1x - e1y * duv2x) * inv
      const bz = (e2z * duv1x - e1z * duv2x) * inv
      for (const vi of [i0, i1, i2]) {
        tanAcc[vi * 3] += tx; tanAcc[vi * 3 + 1] += ty; tanAcc[vi * 3 + 2] += tz
        bitAcc[vi * 3] += bx; bitAcc[vi * 3 + 1] += by; bitAcc[vi * 3 + 2] += bz
      }
    }
    tangents = new Float32Array(vCount * 4)
    for (let i = 0; i < vCount; i++) {
      const p = i * 3
      const nx = weldedNormals[p]; const ny = weldedNormals[p + 1]; const nz = weldedNormals[p + 2]
      let tx = tanAcc[p]; let ty = tanAcc[p + 1]; let tz = tanAcc[p + 2]
      const dot = tx * nx + ty * ny + tz * nz
      tx -= nx * dot; ty -= ny * dot; tz -= nz * dot
      let len = Math.hypot(tx, ty, tz)
      if (len < 1e-8) {
        // Degenerate UV area: pick any vector perpendicular to the normal.
        const ax = Math.abs(nx) < 0.9 ? 1 : 0
        const ay = Math.abs(nx) < 0.9 ? 0 : 1
        tx = ay * nz - 0 * ny; ty = 0 * nx - ax * nz; tz = ax * ny - ay * nx
        len = Math.hypot(tx, ty, tz) || 1
      }
      tx /= len; ty /= len; tz /= len
      const cx = ny * tz - nz * ty
      const cy = nz * tx - nx * tz
      const cz = nx * ty - ny * tx
      const handed = (cx * bitAcc[p] + cy * bitAcc[p + 1] + cz * bitAcc[p + 2]) < 0 ? -1 : 1
      tangents[i * 4] = tx; tangents[i * 4 + 1] = ty; tangents[i * 4 + 2] = tz; tangents[i * 4 + 3] = handed
    }
  }

  // Collapse stats for double-model merge decisions: distinct welded
  // positions (rounded) over welded vertex count -- collapsed bodies
  // (later skeletons in merged characters) weld to a fraction of the
  // healthy distinct count while keeping most triangles.
  const weldedCount = weldedPositions.length / 3
  let distinctRatio = 1
  if (weldedCount > 0) {
    const seen = new Set()
    for (let i = 0; i < weldedCount; i++) {
      const p = i * 3
      seen.add(Math.round(weldedPositions[p] * 1000) + ',' + Math.round(weldedPositions[p + 1] * 1000) + ',' + Math.round(weldedPositions[p + 2] * 1000))
    }
    distinctRatio = seen.size / weldedCount
  }

  return {
    positions: weldedPositions,
    normals: weldedNormals,
    tangents,
    uvs: weldedUvs,
    indices: weldedIndices,
    srcTriCount,
    keptTriCount: Math.floor(weldedIndices.length / 3),
    distinctRatio
  }
}

export const process = (object3d, smooth, mirroredPose) => {
  const material = new MeshBasicMaterial()
  const group = new Group()

  // Transformation applied after world space: rotate 90° on X and scale ×10
  // to match the coordinate system expected by STL/OBJ tools.
  const mrot = new Matrix4().makeRotationX(90 * Math.PI / 180)
  const msca = new Matrix4().makeScale(10, 10, 10)
  const mTransform = new Matrix4().multiplyMatrices(msca, mrot)

  // Make sure every node's world matrix is current before we read matrixWorld below.
  object3d.updateMatrixWorld(true)

  // traverse (not traverseVisible): HeroForge keeps some exported meshes flagged
  // invisible, so traverseVisible would silently drop parts of the model.
  object3d.traverse(mesh => {
    // Older Three.js (used by HeroForge) may not set isMesh/isSkinnedMesh flags —
    // fall back to checking the constructor name and skeleton presence.
    const isMesh = mesh.isMesh || (mesh.geometry && mesh.geometry.isBufferGeometry)
    if (!isMesh) return

    const geometry = mesh.geometry
    // Old Three.js versions may not set isBufferGeometry — check for position attribute instead
    if (!geometry || !(geometry.isBufferGeometry || (geometry.attributes && geometry.attributes.position))) {
      console.warn('Geometry type unsupported', mesh.name, geometry)
      return
    }

    const isSkinned = mesh.isSkinnedMesh ||
      (mesh.skeleton && mesh.skeleton.bones && mesh.skeleton.bones.length > 0)

    const newGeometry = geometry.clone()
    const vertices = newGeometry.getAttribute('position')

    for (let i = 0; i < vertices.count; i++) {
      let vertex

      if (isSkinned) {
        // Manually bake bone transforms (compatible with older Three.js without boneTransform()),
        // then apply the mesh's own world matrix to place the baked vertex in scene space.
        vertex = bakeSkinnedVertex(mesh, i).applyMatrix4(mesh.matrixWorld)
      } else {
        // Static mesh: just apply its world transform
        vertex = new Vector3(vertices.getX(i), vertices.getY(i), vertices.getZ(i))
          .applyMatrix4(mesh.matrixWorld)
      }

      vertex.applyMatrix4(mTransform)
      vertices.setXYZ(i, vertex.x, vertex.y, vertex.z)
    }

    vertices.needsUpdate = true

    let finalGeometry = newGeometry

    if (mirroredPose === true) {
      finalGeometry = mirror(finalGeometry)
    }

    if (smooth && mesh.name !== 'baseRim' && mesh.name !== 'base') {
      finalGeometry = subdivide(finalGeometry, smooth)
    }

    // Keep the original name and material: the OBJ/GLB exports read per-part
    // data (atlas UV rect, eye shader uniforms) straight from the material.
    const newMesh = new Mesh(finalGeometry, mesh.material || material)
    newMesh.name = mesh.name
    group.add(newMesh)
  })

  return group
}
