// Minimal OBJ/MTL writer working on a triangle list. Triangles are a flat
// soup (3 unique vertices each), matching how STL exports:
//
//   { vertices: [[x, y, z], [x, y, z], [x, y, z]],
//     uvs?:     [[u, v],    [u, v],    [u, v]    ] }
//
// When any triangle carries UVs they are written as `vt` and referenced from
// every face (`f v/vt`), so the OBJ can be textured with the baked color
// atlas. `mtlName`/`materialName` emit the matching `mtllib`/`usemtl` lines.

export const exportOBJFromTriangles = (triangles, { mtlName, materialName } = {}) => {
  const hasUVs = triangles.some(t => t.uvs)
  let output = ''

  if (mtlName) output += 'mtllib ' + mtlName + '\n'
  output += 'o herosaver\n'

  for (const { vertices } of triangles) {
    for (const [x, y, z] of vertices) {
      output += 'v ' + x + ' ' + y + ' ' + z + '\n'
    }
  }

  if (hasUVs) {
    // V is flipped here: the atlas PNG is stored with v = 0 at the top row,
    // while OBJ/Blender address images from the bottom-left.
    // Triangles without UVs get a placeholder so the vt indices stay aligned
    // with the vertex indices (both are 1-based corner counts).
    const noUV = [[0, 0], [0, 0], [0, 0]]
    for (const { uvs } of triangles) {
      for (const [u, v] of (uvs || noUV)) {
        output += 'vt ' + u + ' ' + (1 - v) + '\n'
      }
    }
  }

  if (materialName) output += 'usemtl ' + materialName + '\n'

  for (let i = 0; i < triangles.length; i++) {
    const a = i * 3 + 1
    output += hasUVs
      ? 'f ' + a + '/' + a + ' ' + (a + 1) + '/' + (a + 1) + ' ' + (a + 2) + '/' + (a + 2) + '\n'
      : 'f ' + a + ' ' + (a + 1) + ' ' + (a + 2) + '\n'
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
