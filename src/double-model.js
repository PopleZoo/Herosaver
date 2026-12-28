// Pure double-model merge planning, shared by the GLB exporters and the
// synthetic tests. No three/window/CK references: records are plain
// objects shaped like { name, skeletonKey, srcTris, keptTris,
// distinctRatio } (skeletonKey may be omitted and derived from a linked
// three.js-like mesh via skeletonKeyOf).
//
// Characters can merge two (or more) models into one: N>=2 skeletons in
// one character graph, with duplicate-name bodies (bodyUpper/bodyLower/
// face/...) per model. In-tab evidence (Simon Davis, iter26 probes):
// later skeletons' boneTexture is exactly transpose(bone.matrixWorld *
// boneInverse), FK from bone locals equals matrixWorld, and the later
// models' duplicate body geometries have collapsed bind positions
// (2473 distinct of 7029 verts) -- no three.js matrix path recovers
// them, while HF's own shader path produces the same collapse from the
// same data. The merge therefore keeps the primary model's bodies plus
// every healthy unique mesh (clothing/kits) from all models, and drops
// collapsed non-primary meshes automatically.
//
// Iter29 (Masked Ball Attire, 3 body skeletons) re-probed the pose path
// before adding any repair: for every bone actually used by skinning on
// all three skeletons (437/338/322 bones), skeleton.boneMatrices equals
// transpose(bone.matrixWorld * boneInverse) exactly (max diff 0), which
// is precisely what HF's compiled getBoneMatrix() reconstructs from
// boneTexture -- so the exporter's existing matrixWorld bake IS the HF
// shader pose, for primary and non-primary skeletons alike. Sampled
// arm/torso verts bake healthy (distinct ~0.99) under current/FK-locals/
// FK-stored/bind variants; character.data.transforms overrides match
// live bone locals for only 16-17/49 (non-primary) vs 41/49 (primary)
// bodyUpper bones and contain NaN entries, i.e. saved-state data, not
// the live pose source -- applying them would double-pose. Masked bind
// positions are healthy on all 3 models (unlike Simon Set B), so no
// transplant/bind-expand repair is needed there; planMerge keeps its
// iter28 semantics (coincident duplicates drop, healthy offset models
// keep as union) and only collapses genuinely collapsed meshes.

const isSynthesizedName = name => !name || /^mesh_\d+$/.test(name)

const clamp01 = v => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0)

// Group key for a record/mesh: skeleton bone0 uuid, with a parent-chain
// fallback (meshes whose skeleton pointer is missing but whose group
// carries one), else 'static'.
const skeletonKeyOf = rec => {
  if (!rec) return 'static'
  if (typeof rec.skeletonKey === 'string' && rec.skeletonKey) return rec.skeletonKey
  const mesh = rec.mesh || rec
  let cur = mesh
  while (cur) {
    const sk = cur.skeleton
    const uuid = sk && sk.bones && sk.bones[0] && sk.bones[0].uuid
    if (uuid) return 'skel:' + uuid
    cur = cur.parent
  }
  return 'static'
}

// Collapse ratio 0 (healthy) .. 1 (fully collapsed). Explicit override
// wins; otherwise derive from distinct-position ratio (healthy seam-
// duplicated meshes sit ~0.8+, collapsed bodies ~0.35), else from the
// kept/source triangle fraction. Missing data reads as healthy (0) so
// single-skeleton exports are never altered by absent stats.
const collapseRatio = rec => {
  if (!rec) return 0
  if (Number.isFinite(rec.collapseRatio)) return clamp01(rec.collapseRatio)
  if (Number.isFinite(rec.distinctRatio)) return clamp01(1 - rec.distinctRatio)
  if (Number.isFinite(rec.srcTris) && rec.srcTris > 0 && Number.isFinite(rec.keptTris)) {
    return clamp01(1 - rec.keptTris / rec.srcTris)
  }
  return 0
}

const groupBySkeleton = records => {
  const groups = new Map()
  records.forEach((rec, index) => {
    const key = skeletonKeyOf(rec)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push({ rec, index })
  })
  return groups
}

const isFaceName = name => name === 'face' || name === 'faceUpper'

// Primary skeleton: largest (pre-bake) face wins; ties broken by total
// source triangles, then by first appearance. Records need srcTris
// (falling back to keptTris) for scoring.
const choosePrimaryGroup = groups => {
  let primary = null
  let bestFace = -1
  let bestTotal = -1
  for (const [key, members] of groups) {
    if (key === 'static') continue
    let faceTris = 0
    let total = 0
    for (const { rec } of members) {
      const t = Number.isFinite(rec.srcTris) ? rec.srcTris : (Number.isFinite(rec.keptTris) ? rec.keptTris : 0)
      total += t
      if (isFaceName(rec.name)) faceTris = Math.max(faceTris, t)
    }
    if (faceTris > bestFace || (faceTris === bestFace && total > bestTotal)) {
      primary = key
      bestFace = faceTris
      bestTotal = total
    }
  }
  return primary
}

// Merge plan for a record list. Returns { primaryKey, groups, keep,
// drop, reasons }: keep = record indices to export, drop = [{index,
// name, reason}], reasons = human-readable log lines (detection etc.).
// Semantics (iter25, generalised to N>=2):
//  - fewer than 2 skeleton groups: keep everything (no-op);
//  - primary group: everything kept;
//  - static (skeleton-less) records: always kept;
//  - k_ kit meshes from later models: always kept;
//  - later-model duplicate-name non-kit meshes: dropped only when
//    coincident with the primary counterpart (centre within 0.3 XZ --
//    z-fighting collapsed duplicates); offset duplicates are kept as
//    union models at their own HF positions (side-by-side doubles/
//    triples), bypassing the collapse drop below;
//  - collapsed non-primary meshes (collapseRatio > threshold):
//    dropped, including unnamed/synthesized ones -- an unnamed mesh is
//    kept only while it is below the collapse threshold;
//  - healthy unique-name clothing from later models: kept.
const planMerge = (records, opts = {}) => {
  const threshold = Number.isFinite(opts.collapseThreshold) ? opts.collapseThreshold : 0.5
  const groups = groupBySkeleton(records || [])
  const skelKeys = [...groups.keys()].filter(k => k !== 'static')
  const keep = []
  const drop = []
  const reasons = []
  if (!records || !records.length) return { primaryKey: null, groups: [...groups.keys()], keep, drop, reasons }
  if (skelKeys.length < 2) {
    reasons.push(`single-skeleton (${skelKeys.length} group(s)) - unchanged`)
    return { primaryKey: skelKeys[0] || null, groups: [...groups.keys()], keep: records.map((_, i) => i), drop, reasons }
  }
  const primaryKey = choosePrimaryGroup(groups)
  const primaryNames = new Set(
    (groups.get(primaryKey) || []).map(m => m.rec.name).filter(n => n && !isSynthesizedName(n))
  )
  const primaryCenByName = new Map()
  for (const m of (groups.get(primaryKey) || [])) {
    const r = m.rec
    if (r.name && !primaryCenByName.has(r.name) && Number.isFinite(r.cenX) && Number.isFinite(r.cenZ)) {
      primaryCenByName.set(r.name, [r.cenX, r.cenZ])
    }
  }
  let staticKept = 0
  let offsetKept = 0
  records.forEach((rec, index) => {
    const key = skeletonKeyOf(rec)
    if (key === 'static') { keep.push(index); staticKept++; return }
    if (key === primaryKey) { keep.push(index); return }
    const name = rec.name || ''
    if (name.startsWith('k_')) { keep.push(index); return }
    if (!isSynthesizedName(name) && primaryNames.has(name)) {
      const pc = primaryCenByName.get(name)
      if (pc && Number.isFinite(rec.cenX) && Number.isFinite(rec.cenZ) &&
          Math.hypot(rec.cenX - pc[0], rec.cenZ - pc[1]) > 0.3) {
        keep.push(index); offsetKept++; return
      }
    }
    const cr = collapseRatio(rec)
    if (cr > threshold) {
      drop.push({ index, name, reason: `collapsed non-primary (collapse ${cr.toFixed(2)} > ${threshold})` })
      return
    }
    if (!isSynthesizedName(name) && primaryNames.has(name)) {
      drop.push({ index, name, reason: 'duplicate body of primary model' })
      return
    }
    keep.push(index)
  })
  const droppedNames = [...new Set(drop.map(d => d.name || '(unnamed)'))]
  reasons.push(
    `double-model merge: ${skelKeys.length} skeleton groups [${skelKeys.map(k => k.slice(0, 13)).join(', ')}], ` +
    `primary=${String(primaryKey).slice(0, 13)}, kept=${keep.length}, dropped=${drop.length}` +
    (droppedNames.length ? ` (${droppedNames.join(', ')})` : '') +
    (staticKept ? `, static-kept=${staticKept}` : '') +
    (offsetKept ? `, offset-kept=${offsetKept}` : '')
  )
  for (const d of drop) reasons.push(`dropped "${d.name || '(unnamed)'}" [${d.reason}]`)
  return { primaryKey, groups: [...groups.keys()], keep, drop, reasons }
}

// Wrong-island guard (iter29r1, Masked triple-model): a mesh's
// face-sampled texels can land on ANOTHER part's atlas island (e.g.
// chestOuter rect collides with a face rect in the shared layout, or
// dm.rect fell back to the primary model's layout-by-name rect), so the
// crop shows a foreign surface instead of black -- the black-island fill
// never fires and the prim renders plasticy/light. Firing conditions
// (rev1, constructive Eloise safety): the sampled mean is far (>0.35
// normalised RGB) from EVERY paint stop of the mesh AND the character
// is multi-body-skeleton (opts.multiBodySkeleton) -- single-skeleton
// exports (Eloise) can never fire, so their output stays identical.
// Anatomy/eyes are excluded by name (their texels are legitimately red
// or procedural: humanTongue/lips/teeth/eyes must never fill).
// Entries without stops yield null distance (no fire).
const WRONG_ISLAND_DIST = 0.35
const isAnatomyOrEyeName = name => /teeth|tongue|lip|eye/i.test(name || '')
const islandDistanceToStops = (sampled, ents) => {
  if (!sampled || !ents) return null
  let best = Infinity
  for (const e of ents) {
    if (!e || !e.stops) continue
    for (const s of e.stops) {
      if (!s || s.length < 3) continue
      const dr = sampled.r / 255 - s[0]; const dg = sampled.g / 255 - s[1]; const db = sampled.b / 255 - s[2]
      const d = Math.hypot(dr, dg, db)
      if (d < best) best = d
    }
  }
  return Number.isFinite(best) ? best : null
}
const isWrongIsland = (sampled, ents, opts = {}) => {
  if (!opts.multiBodySkeleton) return false
  if (isAnatomyOrEyeName(opts.name)) return false
  // Glass-surface candidates legitimately carry decal patterns whose
  // texels differ from paint stops (wine glass etched design); filling
  // them flat erases the decal (iter32: v1 exact kept the pattern,
  // v2 guard flattened it to paint colour).
  if ((ents || []).some(e => e && e.surface === 'glass')) return false
  const d = islandDistanceToStops(sampled, ents)
  return d !== null && d > WRONG_ISLAND_DIST
}

// Per-instance paint candidates (iter30): merged characters carry one
// paint table per source model (character.data.allChildren), with the
// same paint ids meaning different paints per child. Scoring candidates
// from every source (root + children) lets dominant/split matching pick
// each mesh instance's own paints instead of another model's. Dedupe by
// paint signature so single-skeleton characters (root child only)
// produce exactly the previous candidate list.
const dedupePaintCandidates = entries => {
  const seen = new Set()
  const out = []
  for (const e of entries || []) {
    if (!e) continue
    const sig = [e.name || '', e.surface || '', e.roughness, e.metallic, e.sheen,
      ...(e.stops || []).flat().map(v => Math.round(v * 255))].join('|')
    if (seen.has(sig)) continue
    seen.add(sig)
    out.push(e)
  }
  return out
}

// Physical-texel scalar override (iter30, multi-body only): merged
// models' garments (coat/dress/legs) are assigned paints whose def
// scalars say metal=1/rough~0.27 while their own physical texels say
// rough~0.8-0.94/metal<1 -- scalar-only materials render chrome-plastic
// where HF (per-texel physical) renders matte cloth. When the character
// is multi-body-skeleton and the paint surface is not metal, raise
// roughness to at least the texel mean and drop metallic to the texel
// mean when it is clearly dielectric (<0.5). Single-skeleton exports
// (Eloise) never engage: multiBody false returns the base scalars.
const physicalScalarOverride = (base, texel, multiBody) => {
  const metallic = base && Number.isFinite(base.metallic) ? base.metallic : 0
  const roughness = base && Number.isFinite(base.roughness) ? base.roughness : 0.6
  if (!multiBody || !texel || !base) return { metallic, roughness }
  const tR = Number.isFinite(texel.rough) ? clamp01(texel.rough) : null
  const tM = Number.isFinite(texel.metal) ? clamp01(texel.metal) : null
  // Metal-surface paints keep families scalars (metal 1 / rough 0.25)
  // unless their own texels prove them cloth zones in disguise
  // (dielectric metal texels, rough texels): merged models' skirt/coat
  // segments assigned to metal paints rendered chrome stripes.
  if (base.surface === 'metal') {
    return (tM !== null && tM < 0.5 && tR !== null && tR > 0.45)
      ? { metallic: tM, roughness: tR }
      : { metallic, roughness }
  }
  return {
    metallic: tM !== null && tM < 0.5 ? tM : metallic,
    roughness: tR !== null ? clamp01(Math.max(roughness, tR)) : roughness
  }
}

module.exports = { skeletonKeyOf, groupBySkeleton, choosePrimaryGroup, planMerge, collapseRatio, islandDistanceToStops, isWrongIsland, isAnatomyOrEyeName, WRONG_ISLAND_DIST, dedupePaintCandidates, physicalScalarOverride }
