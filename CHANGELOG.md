# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Changed
- Exact GLB export is now a hybrid: exact geometry (verbatim indices/UVs, no part offset — the direct exporter's vertex offsetting stays gone) with the direct exporter's materials: per-mesh cropped-atlas textures (colour/physical/occlusion/emissive crops, half-texel UV inset) and per-paint-region primitives for multi-paint meshes (hammer glass pane vs metal frame need different alpha/PBR; regions share the mesh's vertex buffers, deduped in the GLB writer; splits whose regions speckle per-triangle — measured region-edge transitions above 25%, patterned cloth panels hit 40–60% and face paint-zone splits ~10% read as cracked plates along the jaw (face still never split) — are rejected for a single dominant-paint material, while coherent splits like the hammer glass at <1% pass; the face mesh is never split, its paints being zones of one skin surface already encoded in the atlas texels; alpha-mixed meshes exempt from the gate — collapsing a transparent-glass + opaque-frame mesh to one material renders the glass opaque). Transparent regions also get an explicit alpha factor when their crop texels are opaque. Clearcoat is off and sheen is killed on matte surfaces, (Phase-0 specular/sheen toggles that motivated suppression were measured in a sun+sky Eevee rig, not the user HDRI viewport.) Decals and paint detail read better cropped in Blender than sampled from the shared atlas via `KHR_texture_transform`, where mip filtering bleeds neighbouring atlas rects into each part. Materials now follow the official families export recipe (user-verified smoother in Blender on this model): one shared colour atlas via KHR_texture_transform, scalar metallic/roughness/clearcoat per paint region from paint defs, no metallicRoughness/normal/occlusion textures (texel-driven specular variation was the streak/molten-chrome source). Per-texel sheen (physical A, tinted) and emissive crops retained as HF-accurate bonuses. Structural fixes (cube twin-drop, degenerate drop, unnamed-shell drop, split gate) retained. Sheen is now per-texel from the physical atlas alpha channel (HF shader packs sheenFactor in physicalResponse.a; the opaque repack dropped A and grey scalar sheen replaced it), tinted by the region paint colour. Hair-surface regions additionally get clearcoat 0, specularFactor 0.2 and a 0.78 roughness floor (strand glints), and meshes whose face-sampled colour alpha is low (HF diffuseAlpha translucency zones, e.g. the prosthetic arm shell) export as BLEND with texture-carried alpha. Body meshes (bodyUpper/bodyLower/chest/torsoBridge) additionally scale metalness texels by 0.35 in the repack — their metal paint zones otherwise mirror the env silver on one breast plate while the opposite plate stays diffuse-dark (left/right colour mismatch). Dielectric specular is now suppressed per-surface for all materials via KHR_materials_specular using the plugin-calibrated table (leather 0.2, cloth/fur 0, skin 0.08, metal 0.6, plastic/glass/gem/eye 1.0) — targeted at body armour/strap wash-out while keeping restored metallic/roughness texel variation intact (the earlier specular bundle also zeroed metallic and floored roughness, which is what read as iffy textures). Probe also confirmed: physical packing R=roughness G=metalness B=alpha A=sheen; emissive is verbatim SrgbToLinear(texel); CLUT is identity by default (no grade to replicate); lightingScale offsets are 0 (no per-surface lighting boost to replicate).) — 0.4 still washed painted armour to silver mirror in Blender, and stylised low roughness texels mirror-sharpened into white glints on hair strands and facet bumps on pauldrons, transparent/plastic included) — full metallic 1.0 mirrors the environment per facet in Blender and reads as cracked molten chrome on hair strands and armour plates, where the HF preview shows smooth painted metal (verified side-by-side vs HF screenshot). Emissive crops are verbatim texels with a white factor at strength 0.4 (per-crop normalization was tried and rejected — it blew broad dim washes on garments/face to mint slabs; verbatim 1.0 was still overpowering in dim Blender lighting, incl. a red-brown skin wash glowing on face/ears/neck). Eye/teeth/tongue meshes get no emissive (their bake zones are procedural feature textures); scalar paint emissive at 1.0 only when no usable glow texels exist. Vertices left unreferenced by the cube-shell drop are compacted away so exported bounds stay sane. Zero-area triangles from collapsed hidden shells (thousands of coincident verts at torso anchors) are dropped, and unnamed unpainted secondary shells (no entry in the character's paint tables — duplicate inner body shells that sample internal atlas islands and read as black bands on the neck in Blender) are dropped entirely; deleting them leaves the model complete (verified in Blender from all sides). The cube drop pre-filters all cube-like shells before computing the figure bbox — busts carry the cage duplicated across two meshes (bodyUpper + torsoBridge), which previously defeated the per-candidate rest-bbox test (ratio ~1 against the twin) and left 12 giant triangles slicing across the model.
- Full families alignment after comparing the official families export side-by-side in Blender: no metallicRoughness texture anywhere (body/small-kit MR retention removed — texel metalness/roughness variation was the remaining streak/asymmetry source), metal-surface paints get the families uniform roughness 0.25, paint-split gate relaxed 5%→25% so chest/bodyUpper split into metal plate vs leather strap prims with correct scalars each (families-style zone prims), small kits split again. Per-texel sheen and emissive crops retained.
- Comparison fixes vs the official families export (same cameras/rig): bodyUpper/bodyLower are never paint-split (guessed zones faceted the neck collar into checker plates), per-texel sheen is gated by the paint def sheen value (sparkle on hair/armour where HF sheen is zero), and emissive map strength drops 0.4 to 0.15 (families has no emissive; collar rings blew out cyan).
- V2 metal marking aligned to families scalars: paint_37-type metal paints whose def metal average is 0 (families scalar 0.3 from bake texels) now fall back to face-sampled texel metalness, and sheen reverts to the families grey scalar (sheenFactor from paint def) instead of per-texel tinted sheen, which sparkled on hair/armour in side-by-side comparison. Metal-surface roughness stays the families uniform 0.25.
- Gem-surface paints with def metal 0 (paint_37: families metallic 0.3 + clearcoat 1 from scheme values) now fall back to the family metallic (gem 0.3) in v2 — they rendered matte plastic instead of shiny gem metal.
- Metal-matching loop iteration 1 (user-directed, compare-after-each-test protocol): v2 metal-surface roughness tested at 0.18 for a little more shine than families, then reverted to the exact families 0.25 after side-by-side comparison showed HeroForge metal is dull light grey — 0.18 rendered dark/sharp mirror instead. Baseline measured identical to families in-rig (clasps lum 151 vs 152, hair lum 117 both) — remaining delta to the HF capture is rig/HDRI exposure and CLUT grade, not materials.
- Loop iteration 3 (vs families/HF side-by-side): shared-atlas transform inset by 1.5 texels per side was tested against the white zigzag on chest straps and reverted — the pattern is genuine bake texels on those strap tris (bodyUpper/k_24 zone at the strap), not mip-edge bleed, so exact sampling is restored.
- Loop iteration 4 (zigzag owner identified by raycast + pixel grid): the white diamonds on our chest flap are Expensive Black Leather split tris (metal 0.3/rough 0.5) scattered through the Nosferatu Cloak flap (rough 1) — albedo texels near-black for both, leather facets specular-blast the HDRI softbox. v2 split now removes same-paint components under 6 triangles, reassigning them to their majority neighbour paint; coherent regions untouched. v1 exact unchanged.\n- Loop iteration 5 (combined approach, user-directed): keep v2 geometry/smooth normals/unsplit face (lips + eyelids intact, no swollen-finger smoothing) and v2 atlas/scalars, but match paint zones families-style — raw RGB (brightness-aware) distance to paint stops in v2 dominantPaint/splitByPaint instead of max-normalised chroma, which could not separate dark paints and misassigned Gun Metal (10,592 vs families 5,449 tris) / Rune Trim (8,352 vs 17,666). Iter4 speckle cleanup retained; v1 exact unchanged.\n- Loop iteration 6 (combined approach refinement): v2 dominantPaint now plurality-votes per-triangle raw-RGB nearest stops instead of nearest-to-mean-colour — the mixed-zone mean landed in no-man's-land and picked metallic Charcoal over the whole bodyUpper in iter5. Split matcher stays raw-RGB (iter5: chest flap mostly Nosferatu, Gun Metal texels [79,70,65] vs families [70,63,60]); face stays unsplit (now skin-dominant) so lips/eyelids keep v2's clean look.\n- Loop iteration 7 (combined approach settled): unsplit-mesh dominant paint restored to the iter4 chroma-mean choice (Nosferatu bodyUpper, Lips face — the approved v2 look), after raw-mean (iter5: metallic Charcoal bodyUpper) and plurality-vote (iter6: Rune Trim metal bodyUpper) both mis-picked the mixed-zone body mesh. Only the per-triangle split matcher stays raw-RGB brightness-aware (iter5 chest zones) with iter4 speckle cleanup; v2 geometry/smooth/face handling untouched throughout.\n- Loop iteration 8 (exporter adopts best-of-both lessons): v2 splitByPaint now majority-smooths paint assignment over triangle adjacency (3 conservative passes) before speckle cleanup, so plate/clasp boundaries form coherent zones instead of per-triangle speckle; jaw/head-adjacent kits (k_11/k_12/k_22/k_29/k_30/k_31) stay unsplit like face/body meshes (regrouping them caused chin sawtooth facets). Geometry remains iter7/v1-exact verbatim; atlas remains the shared HF-canvas repack. Swarm work/ artifacts removed (deliverables in Downloads + git history).
- Loop iteration 9 (exporter repacked atlas): v2 now repacks mesh islands area-proportionally into a padded 8192x4096 shared atlas with edge-stretched dilation (dm.colorRect; physical/emissive layouts unchanged), replacing HF power-of-two slot packing that starved small kits and mip-bled across rect edges. Colour sampling (dominant/split/alpha) and texture transforms use the repacked atlas; fallback to HF layout if packing fails.
- Loop iteration 10 (exporter metal zones + seam weld): v2 paint assignment now gates candidates by physical-atlas metalness texel (metallic texels only match metal paints and vice versa; colour alone misassigned dark breast plates to cloth paints, rendering near-black), and per-mesh coincident-vertex normals are weld-averaged where copies agree within 45deg (sharp edges preserved). v1 exact untouched.
- Loop iteration 11 (exporter metal gate by surface): metalness gate now only admits surface=metal paints (Charcoal cloth def carries metallic 1 and was passing the old metallic>=0.8 test, keeping dark plate tris in cloth paints) and triggers at metalness>=0.45 (bake texels for metal paints sit near 0.55, below the old 0.55 gate).
- Loop iteration 12 (Blender famfixed lineage ported to exporter v2): rev1 component cleanup (<=32 tris, >=80% outside majority, 3 rounds) after majority smoothing; component-median reassignment (>=12 tris, mean texel colour clearly closer to another paint flips the whole component - plate protection replacing per-texel metalness gating, whose low side is removed: DeepBronze bake texels ~0.28 vs Charcoal cloth ~0.33 do not separate); normal weld moved per-mesh after paint assignment with leather exclusion (famfixed19: leather-touching coincident groups keep authored normals verbatim, other seams weld <=45deg). Famfixed geometry surgeries (forehead snap/bridge stitch/hair trim) are families-mesh pathologies with no equivalent in exact exporter geometry; the unsplit face already covers the bridge-alien case.
- Loop iteration 13 (physical-vector paint matching, v2): per-triangle paint score is now colour distance + 0.5 * physical distance (HF physical texel R=roughness/G=metalness vs paint def rough/metal) in both initial assignment and component-median pass, replacing the iter11/12 metalness gate. Bake zones carry def physical values flat (chest Gun 0.8/1 vs Black Understeel 0.42/1 vs Charcoal 0.33/0), so zones identify authoritatively where shading-darkened colour texels mislead (Gun plate texels render near-black under cloth/BlackUndersteel assignment; iter12 audit showed Gun zone = rough~0.8 bucket at [82,73,70]). Colour distance still gates the padding fallback; no physical atlas falls back to colour-only. v1 exact untouched.
- Loop iteration 14 (split body meshes in v2): bodyUpper/bodyLower no longer excluded from paint splitting. Physical-vector scoring (iter13) now assigns their zones reliably (the old colour-only speckle that motivated the exclusion is gone, and the 25% coherence gate still rejects a speckled split); a single dominant material misrendered the lateral torso (Eloise bodyUpper took Nosferatu cloth metal 0.53/rough 1 over zones families carries as metallic Charcoal). Face and jaw kits stay unsplit. v1 exact untouched.
- Loop iteration 15 (gradient physical scoring + matte eyebrows, v2): paint zone scoring now measures physical distance to each paint def gradient-stop set (rough/metal arrays, min over stops; component-median uses mean per-tri array distance) instead of def averages - averaging penalized gradient paints (Bodysuit Extremities rough [0.48,0.76,0.34]) against flat ones (Rune Trim 0.4) and assigned bodysuit/plastic zones to shiny Rune metal on bodyUpper/bodyLower. Eyebrow meshes now take families paint_113 scalars (metallic 0 / roughness 0.5 / clearcoat 0.3) instead of their def metal 1, which rendered brows as shiny metal. v1 behaviour unchanged (additive def fields only).
- Loop iteration 16 (winding consistency flip in bake, both exporters): bakeDirectGeometry now checks per-mesh mean agreement between winding face normals and authored vertex normals and flips index order when clearly inverted (< -0.2). Mirrored kits k_4/k_7/k_24 baked inverted (mean dot -0.85..-0.97 vs correct counterparts k_5/k_6 at +0.92..+0.97) despite the global mirroredPose flip, because HF winding conventions differ per mirrored mesh; inverted winding flips shading normals in renderers, so the arm tubes reflected the opposite environment (chrome silver in photo HDRI, black epoxy in studio) instead of the processed model dark bronze. v1 and v2 share the bake, both fixed.
- Loop iteration 17 (exact-duplicate mesh dedupe, both exporters): same-name meshes whose baked geometry duplicates an earlier mesh (same tri count, >95% tri centroids within one 0.02 grid cell) are dropped after cube-shell removal. Double-model characters merge two bodies sharing identical bodyUpper/bodyLower/legs/feet assets; both copies baked to the same paints/rect, so the duplicate was pure z-fighting triangles. Different-geometry same-name kits are always kept.
- Loop iteration 18 (revert iter17 dedupe): exact-duplicate dropping removed. Double-model copies share geometry assets but carry DIFFERENT paint jobs (separate atlas rects/texels per copy - e.g. Simon Davis legs green pants vs skin/red), so dropping the later copy kept the inner paint job and lost the outer one. Both copies are kept (faithful union, as in HF preview); only the earlier reasoning about identical paints was wrong.
- Loop iteration 19 (skeleton settle before bake, both exporters): both exporters now wait two render frames and force a scene-wide matrix update after the atlas rebake, before collecting/baking meshes. Double-model characters carry two skeletons; baking against stale bone matrices collapsed one bodyUpper (12794 -> 4826 tris after degenerate drops) and lost the second model side-by-side offset entirely (Simon Davis sets baked coincident at origin instead of ~1.9 units apart as in HF). Verified: settled-frame export preserves the offset.
- Loop iteration 20 (prefer HF boneMatrices in bake, both exporters): skinned bake now uses skeleton.boneMatrices (the posed matrices HF shader reads via boneTexture) when present/non-zero, falling back to boneWorld*boneInverse recompute. On double-model characters the second skeleton bone.matrixWorld is stale at bake time even after scene updates, collapsing its bodyUpper lower tris (12794 -> 4826 after degenerate drops); boneMatrices carry the merge-time posed matrices HF actually displays.
- Loop iteration 21 (revert iter20 boneMatrices preference): using skeleton.boneMatrices directly double-applies inverses against the exporter pipeline (bind -> bones -> bindInverse -> world), squashing all skinned verts toward origin (Simon face cenMean y4.0 -> 0.4). Restored boneWorld*boneInverse recompute (iter19 settled state: double-model side-by-side offsets preserved, second bodyUpper still partially collapsed in bake - known limitation, merged-clean offline file remains the complete Simon).
- Loop iteration 22 (boneTexture-world x boneInverse in bake): skinned bake prefers HF skeleton.boneMatrices treated as bone WORLD matrices (fromArray then multiply boneInverse) over recomputing from bone.matrixWorld, which is stale for the second skeleton on double-model characters (Set B bodyUpper collapsed 12794 -> 4826 tris). Iter20 used boneMatrices raw and double-applied inverses (squash); multiplying the inverse here matches the exporter pipeline (bind -> bones -> bindInverse -> world) that iter19 verified for the first skeleton.
- Loop iteration 23 (revert iter22 + per-model hidden bake for double models): boneTexture-matrix bake reverted (squashed verts - HF boneTexture is bind-space for this pipeline). Double-model characters (two skeletons merged into one character) now bake per model: meshes grouped by skeleton (attachments follow their mesh skeleton), other models hidden while HF updates the active skeleton over several frames, then that model baked; all models combined into one export (textures from the shared atlas bake, rects per mesh instance). Fixes second-body collapse (Simon Davis Set B bodyUpper 4826 -> full) and preserves side-by-side offsets. Single-skeleton characters unchanged.
- Loop iteration 24 (revert iter23 per-set hidden bake): hiding the other model during bake broke HF root transforms (Set A side-by-side offset lost entirely, Set B bodyUpper still partial). Restored single-pass bake with iter19 settle (offsets preserved when tab frames have run, Set B bodyUpper partial-collapse remains a known second-skeleton limitation). Separate-model handling for Simon Davis stays offline: Simon_ModelA/ModelB/MergedClean splits by material cluster + rect.
- Loop iteration 25 (double-model merge in exporter, both paths): characters merging two models (two skeletons) now export combined - primary skeleton (largest face) duplicate-name bodies kept, later models duplicate-name non-kit meshes dropped (their bake collapses/z-fights), unique-name clothing/kit meshes from all models kept. Simon Davis: exports single complete Simon (A body + B chest/overalls/kits) instead of coincident doubles with broken B sleeves. Single-skeleton characters unchanged.
- Two GLB buttons: **v1 exact** (`saveGlbExactV1`, restored pre-families hybrid exporter with cropped textures) and **v2 families** (`saveGlbFamilies`, alias `saveGlbExact` — the families scalar recipe with exact families metal values: metal-surface roughness 0.25 and no clearcoat floor (a shinier-metal tweak at 0.12 + clearcoat 0.5 made v2 look like v1 and was reverted)). Panel/menu entries renamed accordingly.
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
