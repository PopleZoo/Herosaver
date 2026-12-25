# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Changed
- Exact GLB export is now a hybrid: exact geometry (verbatim indices/UVs, no part offset — the direct exporter's vertex offsetting stays gone) with the direct exporter's materials: per-mesh cropped-atlas textures (colour/physical/occlusion/emissive crops, half-texel UV inset) and per-paint-region primitives for multi-paint meshes (hammer glass pane vs metal frame need different alpha/PBR; regions share the mesh's vertex buffers, deduped in the GLB writer; splits whose regions speckle per-triangle — measured region-edge transitions above 5%, patterned cloth panels hit 40–60% and face paint-zone splits ~10% read as cracked plates along the jaw — are rejected for a single dominant-paint material, while coherent splits like the hammer glass at <1% pass; the face mesh is never split, its paints being zones of one skin surface already encoded in the atlas texels; alpha-mixed meshes exempt from the gate — collapsing a transparent-glass + opaque-frame mesh to one material renders the glass opaque). Transparent regions also get an explicit alpha factor when their crop texels are opaque. Clearcoat is off and sheen is killed on matte surfaces, (Phase-0 specular/sheen toggles that motivated suppression were measured in a sun+sky Eevee rig, not the user HDRI viewport.) Decals and paint detail read better cropped in Blender than sampled from the shared atlas via `KHR_texture_transform`, where mip filtering bleeds neighbouring atlas rects into each part. Materials now follow the official families export recipe (user-verified smoother in Blender on this model): one shared colour atlas via KHR_texture_transform, scalar metallic/roughness/clearcoat per paint region from paint defs, no metallicRoughness/normal/occlusion textures (texel-driven specular variation was the streak/molten-chrome source). Per-texel sheen (physical A, tinted) and emissive crops retained as HF-accurate bonuses. Structural fixes (cube twin-drop, degenerate drop, unnamed-shell drop, split gate) retained. Sheen is now per-texel from the physical atlas alpha channel (HF shader packs sheenFactor in physicalResponse.a; the opaque repack dropped A and grey scalar sheen replaced it), tinted by the region paint colour. Hair-surface regions additionally get clearcoat 0, specularFactor 0.2 and a 0.78 roughness floor (strand glints), and meshes whose face-sampled colour alpha is low (HF diffuseAlpha translucency zones, e.g. the prosthetic arm shell) export as BLEND with texture-carried alpha. Body meshes (bodyUpper/bodyLower/chest/torsoBridge) additionally scale metalness texels by 0.35 in the repack — their metal paint zones otherwise mirror the env silver on one breast plate while the opposite plate stays diffuse-dark (left/right colour mismatch). Dielectric specular is now suppressed per-surface for all materials via KHR_materials_specular using the plugin-calibrated table (leather 0.2, cloth/fur 0, skin 0.08, metal 0.6, plastic/glass/gem/eye 1.0) — targeted at body armour/strap wash-out while keeping restored metallic/roughness texel variation intact (the earlier specular bundle also zeroed metallic and floored roughness, which is what read as iffy textures). Probe also confirmed: physical packing R=roughness G=metalness B=alpha A=sheen; emissive is verbatim SrgbToLinear(texel); CLUT is identity by default (no grade to replicate); lightingScale offsets are 0 (no per-surface lighting boost to replicate).) — 0.4 still washed painted armour to silver mirror in Blender, and stylised low roughness texels mirror-sharpened into white glints on hair strands and facet bumps on pauldrons, transparent/plastic included) — full metallic 1.0 mirrors the environment per facet in Blender and reads as cracked molten chrome on hair strands and armour plates, where the HF preview shows smooth painted metal (verified side-by-side vs HF screenshot). Emissive crops are verbatim texels with a white factor at strength 0.4 (per-crop normalization was tried and rejected — it blew broad dim washes on garments/face to mint slabs; verbatim 1.0 was still overpowering in dim Blender lighting, incl. a red-brown skin wash glowing on face/ears/neck). Eye/teeth/tongue meshes get no emissive (their bake zones are procedural feature textures); scalar paint emissive at 1.0 only when no usable glow texels exist. Vertices left unreferenced by the cube-shell drop are compacted away so exported bounds stay sane. Zero-area triangles from collapsed hidden shells (thousands of coincident verts at torso anchors) are dropped, and unnamed unpainted secondary shells (no entry in the character's paint tables — duplicate inner body shells that sample internal atlas islands and read as black bands on the neck in Blender) are dropped entirely; deleting them leaves the model complete (verified in Blender from all sides). The cube drop pre-filters all cube-like shells before computing the figure bbox — busts carry the cage duplicated across two meshes (bodyUpper + torsoBridge), which previously defeated the per-candidate rest-bbox test (ratio ~1 against the twin) and left 12 giant triangles slicing across the model.
- Body meshes (bodyUpper/bodyLower/chest/torsoBridge) keep the physical metallicRoughness texture with metalness texels scaled 0.35 — their metal breast-plate zones share the mesh with leather strap zones, which scalar-per-region PBR cannot separate. Full metalness texels mirror the env to pale silver on the upper-centre clasps (texels verified dark in both V orientations; winding/normals verified symmetric), while 0.35 keeps plates metallic slate with diffuse-dark clasps. Small kit meshes (under 3000 tris: collar clasps, buckles) also keep the physical texture and are never paint-split — colour-matched splits assigned metal/cloth regions differently on mirrored sides, rendering light-grey pieces on opposing sides of the pairs while the bake zones are symmetric. Their roughness texels are additionally set to a uniform shiny 0.35 with metalness texels scaled 0.3: mirrored bake islands carry asymmetric gloss zones (roughness means 140 vs 178) and slightly different base texels, so the glossy side mirrored silver-white in every HDRI while the matte side showed correct brass/blue diffuse — flooring/halving symmetrized them but read as matte plastic instead of metal, and full metalness washed the brass/blue colour to plain light grey. At 0.3 the diffuse brass/blue dominates with shiny highlights retained on both sides. All other meshes use families scalar PBR.
- "Save GLB (materials)" is now a direct exporter (`_direct.glb`): one primitive per HeroForge mesh with its original index buffer/topology, authored normals and UVs (skin/morph baking preserves both), and per-part materials with cropped atlas textures instead of the previous triangle-soup export (which subdivided geometry, expanded to soup, recomputed normals, remapped UVs into atlas rects and matched paints per triangle). Subdivision/offset arguments are ignored for GLB; the STL export is unchanged.

- Direct GLB fidelity pass: meshes spanning multiple paints (e.g. glass pane + metal frame) now split into per-paint primitives by colour-matched triangles; cube-shell drop requires enclosing the figure; atlas rects are validated (flat-colour fallback instead of whole-atlas squeeze), UVs get a half-texel inset with clamp sampling, emissive strength is 0.6 when an emissive map is present (2.5 scalar-only), occlusion ships R only, and all-black colour crops (base disc) fall back to a non-atlas shader texture uniform when one exists.
- `saveGlbExact()` console export: serializes the preview scene verbatim — original index buffers/UVs, skin/morph-baked pose only (no process transform/scale), shared baked atlases sampled via each mesh's `uvPosScl` rect as KHR_texture_transform, one material per mesh.

### Removed
- The Blender add-on (`tools/herosaver_plugin.py` — the "HeroForge Look" cel shader group and bloom setup). GLB exports are self-contained standard glTF materials now; the `hfSurface`/`hfMeshName` extras remain in the files for external tools.
- The direct GLB exporter (`saveGlbByFamily`: per-paint split primitives with cropped atlas textures). The exact exporter is now the only GLB path; the legacy triangle-soup GLB writer was removed with it. STL export is unchanged.

### Added
- `herosaver-documenter.user.js`: a standalone debug userscript that walks the
  HeroForge object graph (CK, HF, scene or window) and downloads it as JSON, so
  the app's internals can be searched offline.
- "Save GLB (materials)" export: one material per HeroForge paint, named after
  it (e.g. "Autumn Spirit"), each with the paint's own PBR values and the
  shared color atlas. Parts without paint entries fall back to their surface
  family (metal, cloth, skin, ...) or the baked physical atlas.
- The eye iris/sclera is baked into the atlas for the OBJ export. HeroForge
  generates it procedurally from `irisAndDistanceTexture` + `scleraTexture` and
  per-material color uniforms, so the atlas only held a flat eyeball; the export
  now reproduces that logic (approximated limbus/sclera falloffs).
- Smoothed `vn` normals in the OBJ export, so Blender imports it smooth-shaded
  instead of flat.
- "Save GLB (colors)" export: splits the model into one material per quantized
  baked color (each with its own texture of just that group's texels), so each
  color family can get its own shader in Blender.

### Removed
- The plain "Save OBJ" export, in favor of GLB (which Blender imports with PBR
  materials). The color-group OBJ export remains, since it does something GLB
  doesn't: one material per color family.

### Fixed
- "Save OBJ" produced an OBJ with no materials in Blender. It was written from
  the STL triangle soup, which drops UVs and materials, and the writer only
  emitted `v`/`f` lines. It now collects triangles straight from the processed
  character (keeping the `uv` attribute), writes `mtllib`/`usemtl` + `vt`, and
  downloads the matching `.mtl` and baked color atlas PNG, so the OBJ imports
  into Blender with a textured material already assigned. Cube removal still
  runs on the same shared triangle list.
- `mirror()` swapped triangle corners for positions but not UVs, so a mirrored
  pose would sample the atlas with mismatched texture coordinates.

## [1.3.2]

### Changed
- "Save OBJ" now removes the wrapping cube too, just like "Save STL". The cube
  detection was refactored to operate on a shared triangle list
  (`removeCubeTriangles`), and the OBJ export routes through the same exported
  STL triangles, so STL and OBJ strip the exact same cube.

## [1.3.1]

### Fixed
- "Save OBJ" produced an empty (0 KB) file. three's `OBJExporter` detects
  meshes with `instanceof Mesh`, which fails when more than one copy of three
  is in scope, so nothing was written. Replaced it with a small self-contained
  OBJ writer (`src/obj-exporter.js`) that detects meshes via the `isMesh` flag,
  matching the robust approach `STLExporter` already uses. Output verified to
  match three's `OBJExporter` for indexed and non-indexed geometry.
- The panel buttons and menu commands now cache-bust the bundle fetch, so they
  always run the latest published bundle instead of a stale cached one.

## [1.3.0]

### Changed
- "Save STL" (both the on-page button and the Tampermonkey menu command) now
  performs the cube-removing export. The separate "Save Clean STL" action was
  removed and folded into "Save STL", since exporting without the wrapping cube
  is the expected default. The raw export is still available as `window.saveStl`.
- Cube detection rewritten: the HeroForge wrapping cube is now found by the huge
  bounding-box volume gap between it and the real body shells, instead of the
  "cube score" heuristic. After the export rotation and skin baking the cube is
  skewed, so its cube score fell below the old threshold and it was missed while
  a real body shell was removed by mistake. The volume-gap approach removes only
  the oversized enclosing shell and keeps the figure intact.

### Added
- The userscript now removes any foreign on-page button labelled exactly
  "Save STL" that it did not create, leaving only the Herosaver panel button.
- `window.heroMeshes()` debug helper that lists every mesh in the character
  (name, type, visibility, vertex count, bounding-box size). Cube removal also
  logs each detected shell to the console for inspection.

## [1.2.0]

### Added
- `saveCleanStl` export that saves the STL with the surrounding cube/shell
  automatically removed, done locally in the bundle (no external page needed).
  The cube-detection algorithm (connected shells + cube scoring) was ported into
  `src/cube-remover.js`.
- On-page floating button panel (Save STL, Save Clean STL, Save OBJ, Save JSON)
  in addition to the existing userscript-manager menu commands.

### Changed
- Userscript now restricts itself to HeroForge (`@match *://*.heroforge.com/*`)
  instead of running on every site.
- Ported the hand-edited `dist` changes back into the source so `src` and `dist`
  stay in sync: `process` now calls `updateMatrixWorld`, traverses all meshes
  (not only visible ones), and applies the mesh world matrix to skinned vertices.

### Removed
- `stl-cube-remover.html` (the standalone "Hero Cleaner" page) and the
  "Send to Hero Cleaner" integration. Cube removal now happens directly in the
  export via `saveCleanStl`, so the external page is no longer required.
