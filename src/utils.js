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

  return (mesh, index) => {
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
        tempMatrix.multiplyMatrices(bone.matrixWorld, inverse)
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

  return (mesh, index) => {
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

        tempMatrix.multiplyMatrices(bone.matrixWorld, inverse)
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

// Bake one mesh for the direct GLB exporter: skinned/morphed positions and
// normals in the same processed space process() uses (world space, rotated
// +90deg about X, scaled x10), with the original index buffer and UVs
// preserved. No subdivision and no triangle-soup expansion: shared vertices
// stay shared, so authored normals and UV seams survive. The caller must
// have updated world matrices (character.updateMatrixWorld(true)) first.
// processTransform=false keeps raw world space (exact exporter: no rotX90/scale10).
export const bakeDirectGeometry = (mesh, mirroredPose, { processTransform = true } = {}) => {
  const geometry = mesh.geometry
  const posAttr = geometry.getAttribute('position')
  const normalAttr = geometry.getAttribute('normal')
  const uvAttr = geometry.getAttribute('uv')
  const count = posAttr.count

  const isSkinned = mesh.isSkinnedMesh ||
    (mesh.skeleton && mesh.skeleton.bones && mesh.skeleton.bones.length > 0)

  const mTransform = new Matrix4().multiplyMatrices(
    new Matrix4().makeScale(10, 10, 10),
    new Matrix4().makeRotationX(90 * Math.PI / 180)
  )

  const positions = new Float32Array(count * 3)
  const normals = normalAttr ? new Float32Array(count * 3) : null

  for (let i = 0; i < count; i++) {
    let vertex
    if (isSkinned) {
      vertex = bakeSkinnedVertex(mesh, i).applyMatrix4(mesh.matrixWorld)
    } else {
      vertex = new Vector3(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i))
        .applyMatrix4(mesh.matrixWorld)
    }
    if (processTransform) vertex.applyMatrix4(mTransform)
    positions[i * 3] = vertex.x; positions[i * 3 + 1] = vertex.y; positions[i * 3 + 2] = vertex.z

    if (normalAttr) {
      let normal
      if (isSkinned) {
        normal = bakeSkinnedNormal(mesh, i).transformDirection(mesh.matrixWorld)
      } else {
        normal = new Vector3(normalAttr.getX(i), normalAttr.getY(i), normalAttr.getZ(i))
          .transformDirection(mesh.matrixWorld)
      }
      if (processTransform) normal.transformDirection(mTransform)
      normals[i * 3] = normal.x; normals[i * 3 + 1] = normal.y; normals[i * 3 + 2] = normal.z
    }
  }

  let indices = geometry.index
    ? Array.from(geometry.index.array)
    : Array.from({ length: count }, (_, i) => i)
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

  return {
    positions: new Float32Array(wPos),
    normals: new Float32Array(wNorm),
    uvs: wUv ? new Float32Array(wUv) : null,
    indices: new Uint32Array(kept.map(i => remap[i]))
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
