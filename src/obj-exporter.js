// Minimal OBJ/MTL writer working on a triangle list. Triangles are
//   { part, vertices: [[x, y, z] x3], uvs?: [[u, v] x3], normal: [x, y, z] }
// as produced by collectTriangles() in herosaver.js. Each `part` is written as
// its own named OBJ object (`o part`), so parts can be edited individually.
//
// `mtlName`/`materialName` emit the matching `mtllib`/`usemtl` lines.

const vecKey = v => v[0].toFixed(5) + ',' + v[1].toFixed(5) + ',' + v[2].toFixed(5)

export const exportOBJFromTriangles = (triangles, { mtlName, materialName } = {}) => {
  const hasUVs = triangles.some(t => t.uvs)

  // Smooth normals: average every face normal into the positions it touches,
  // so UV seams don't become shading seams.
  const normalSum = new Map()
  for (const { vertices, normal } of triangles) {
    const n = normal || [0, 1, 0]
    for (const v of vertices) {
      const k = vecKey(v)
      const acc = normalSum.get(k)
      if (acc) { acc[0] += n[0]; acc[1] += n[1]; acc[2] += n[2] } else normalSum.set(k, [n[0], n[1], n[2]])
    }
  }

  // Dedupe positions and UVs so faces share vertices. Without this the OBJ is
  // a triangle soup and Blender's "select linked" only grabs one triangle.
  // Normals are per position (same order as the vertices), UVs per corner.
  const vLookup = new Map()
  const vList = []
  const vtLookup = new Map()
  const vtList = []
  const faces = []

  for (const { part, vertices, uvs } of triangles) {
    const corners = []
    vertices.forEach((p, i) => {
      const pk = vecKey(p)
      let vi = vLookup.get(pk)
      if (vi === undefined) {
        vi = vList.length
        vList.push(p)
        vLookup.set(pk, vi)
      }

      // V is flipped: the atlas PNG is stored with v = 0 at the top row, while
      // OBJ/Blender address images from the bottom-left.
      let ref = String(vi + 1)
      if (hasUVs) {
        const uv = uvs ? uvs[i] : [0, 0]
        const v = 1 - uv[1]
        const uk = uv[0].toFixed(5) + ',' + v.toFixed(5)
        let ti = vtLookup.get(uk)
        if (ti === undefined) {
          ti = vtList.length
          vtList.push([uv[0], v])
          vtLookup.set(uk, ti)
        }
        ref += '/' + (ti + 1)
      } else {
        ref += '/'
      }
      corners.push(ref + '/' + (vi + 1))
    })
    faces.push({ part, refs: corners.join(' ') })
  }

  let output = ''
  if (mtlName) output += 'mtllib ' + mtlName + '\n'
  output += 'o herosaver\n'

  for (const [x, y, z] of vList) output += 'v ' + x + ' ' + y + ' ' + z + '\n'

  for (const p of vList) {
    const n = normalSum.get(vecKey(p)) || [0, 1, 0]
    const len = Math.hypot(n[0], n[1], n[2]) || 1
    output += 'vn ' + n[0] / len + ' ' + n[1] / len + ' ' + n[2] / len + '\n'
  }

  for (const [u, v] of vtList) output += 'vt ' + u + ' ' + v + '\n'

  if (materialName) output += 'usemtl ' + materialName + '\n'

  let currentPart = null
  for (const { part, refs } of faces) {
    if (part && part !== currentPart) {
      output += 'o ' + part + '\n'
      currentPart = part
    }
    output += 'f ' + refs + '\n'
  }

  return output
}

// Companion material library. `textureName` is the color atlas PNG written
// next to the OBJ/MTL (map_Kd takes the rest of the line as the filename, so
// avoid spaces in it).
export const exportMTL = ({ materialName = 'herosaver', textureName } = {}) => {
  let output = 'newmtl ' + materialName + '\n'
  output += 'Ka 1 1 1\n'
  output += 'Kd 1 1 1\n'
  output += 'Ks 0 0 0\n'
  output += 'Ns 0\n'
  output += 'd 1\n'
  output += 'illum 2\n'
  if (textureName) output += 'map_Kd ' + textureName + '\n'
  return output
}
