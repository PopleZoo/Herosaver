"""Best-of-both Eloise bust build.

Strategy (smallest complete, faithful to plan):
- Geometry donor: v2_families (iter7) - positions copied bit-exact float32.
  Verified v2 tri-set hash == v1_exact tri-set hash.
- Paint partition: per connected component within each v2 prim (never per isolated
  triangle). Component's families material is chosen ONLY among families prims whose
  base paint (name minus trailing " (NNN)") equals the v2 prim's hfPaintName, by
  area-sampled median nearest-centroid distance. This fixes the combined7 patchwork
  (per-triangle nearest-centroid across all paints) while resolving variant ambiguity
  (Charcoal metal0 vs metal1, Gun Metal 36/139, Nosferatu variants).
- Excluded head meshes (face/eyes/lips are in face prim/eyebrows/ears/teeth/tongue/hair):
  kept as separate v2 prims, authored normals verbatim, no regrouping across meshes.
- Atlas: v2 image0 pixels are verified pixel-identical to families atlas, so the atlas
  is retained verbatim and each v2 material's KHR_texture_transform is baked into UVs.
  (No lossy repack bake needed; texels per tri are unchanged.)
- Normals (non-excluded only): gated families transfer per source vertex - accept the
  nearest-families-tri interpolated normal only within 30deg of authored (negated within
  30deg only for k_4/k_7/k_24 inward-stored meshes), dist<=0.10; else keep authored.
- Assembly: single mesh; non-excluded prims grouped by assigned families material;
  excluded prims kept per-v2-prim. Vertex dedup key (source prim, source vertex).
"""
import struct, json, io, base64, time, copy, csv, re, os
import numpy as np
from collections import defaultdict

def log(*a): print(*a, flush=True)

BASE = os.path.dirname(os.path.abspath(__file__))
V2 = r'C:\Users\bailley\Downloads\Eloise_Morgan_Bust_v2_families.glb'
FAM = r'E:\Saved Heroforge Models\Eloise_Morgan_Bust_families.glb'
OUT = os.path.join(BASE, 'Eloise_Morgan_Bust_bestofboth.glb')
PAINTMAP = os.path.join(BASE, 'reports', 'paintmap.csv')

EXCLUDE = {'face','eyeL','eyeR','teethHumanLowerMiddle','teethHumanUpperMiddle','humanTongue',
           'eyebrowL','eyebrowR','humanEarLowerR','humanEarLowerL',
           'k_16','k_17','k_18','k_19','k_20','k_21','k_23'}
NEGATE_OK = {'k_4','k_7','k_24'}
COS30 = float(np.cos(np.radians(30.0)))
DIST_MAX_NRM = 0.10

def load_glb(path):
    d = open(path, 'rb').read()
    clen, _ = struct.unpack('<II', d[12:20])
    j = json.loads(d[20:20+clen])
    off = 20 + clen
    blen, _ = struct.unpack('<II', d[off:off+8])
    return j, d[off+8:off+8+blen]

def acc(j, b, idx):
    a = j['accessors'][idx]; bv = j['bufferViews'][a['bufferView']]
    comp = {5126:'f4',5123:'u2',5125:'u4',5121:'u1',5120:'i1',5122:'i2'}[a['componentType']]
    n = {'SCALAR':1,'VEC2':2,'VEC3':3,'VEC4':4}[a['type']]
    st = bv.get('byteOffset',0) + a.get('byteOffset',0)
    stride = bv.get('byteStride', 0)
    if stride == 0:
        return np.frombuffer(b, dtype=comp, count=a['count']*n, offset=st).reshape(a['count'], n).copy()
    out = np.empty((a['count'], n), dtype=comp)
    raw = np.frombuffer(b, dtype=np.uint8, offset=st)
    isz = np.dtype(comp).itemsize
    for i in range(a['count']):
        out[i] = np.frombuffer(raw[i*stride:i*stride+isz*n].tobytes(), dtype=comp)
    return out

def closest_on_tri(p, a, b, c):
    ab = b-a; ac = c-a; ap = p-a
    d1 = float(ab @ ap); d2 = float(ac @ ap)
    if d1 <= 0 and d2 <= 0: return float(ap@ap), (1.0,0.0,0.0)
    bp = p-b; d3 = float(ab @ bp); d4 = float(ac @ bp)
    if d3 >= 0 and d4 <= d3: return float(bp@bp), (0.0,1.0,0.0)
    vc = d1*d4 - d3*d2
    if vc <= 0 and d1 >= 0 and d3 <= 0:
        v = d1/(d1-d3) if (d1-d3)!=0 else 0.0
        q = a + v*ab; diff = p-q
        return float(diff@diff), (1-v, v, 0.0)
    cp = p-c; d5 = float(ab @ cp); d6 = float(ac @ cp)
    if d6 >= 0 and d5 <= d6: return float(cp@cp), (0.0,0.0,1.0)
    vb = d5*d2 - d1*d6
    if vb <= 0 and d2 >= 0 and d6 <= 0:
        w = d2/(d2-d6) if (d2-d6)!=0 else 0.0
        q = a + w*ac; diff = p-q
        return float(diff@diff), (1-w, 0.0, w)
    va = d3*d6 - d5*d4
    if va <= 0 and (d4-d3) >= 0 and (d5-d6) >= 0:
        w = (d4-d3)/((d4-d3)+(d5-d6)) if ((d4-d3)+(d5-d6))!=0 else 0.0
        q = b + w*(c-b); diff = p-q
        return float(diff@diff), (1-w, 0.0, w)
    denom = 1.0/(va+vb+vc) if (va+vb+vc)!=0 else 0.0
    v = vb*denom; w = vc*denom
    q = a + ab*v + ac*w; diff = p-q
    return float(diff@diff), (1-v-w, v, w)

def base_paint(name):
    return re.sub(r'\s\(\d+\)$', '', name)

t0 = time.time()
# ---------- families ----------
fj, fb = load_glb(FAM)
fam_prims = []   # dict per families prim
fam_tris_all = []
for pi, pr in enumerate(fj['meshes'][0]['primitives']):
    pos = acc(fj, fb, pr['attributes']['POSITION']).astype(np.float64) / 10.0
    nrm = acc(fj, fb, pr['attributes']['NORMAL']).astype(np.float64)
    idx = acc(fj, fb, pr['indices']).reshape(-1).astype(int) if 'indices' in pr else np.arange(len(pos))
    t = idx.reshape(-1, 3)
    mat = fj['materials'][pr['material']]
    mr = mat.get('pbrMetallicRoughness', {})
    fam_prims.append({'idx': pi, 'mat': pr['material'], 'name': mat.get('name'),
                      'base': base_paint(mat.get('name') or ''),
                      'metal': mr.get('metallicFactor', 1.0), 'rough': mr.get('roughnessFactor', 1.0),
                      'tris': pos[t], 'cen': pos[t].mean(axis=1), 'nrm': nrm[t]})
    fam_tris_all.append(pos[t])
famP = np.concatenate(fam_tris_all)
famN = np.concatenate([fp['nrm'] for fp in fam_prims])
fam_prim_of_tri = np.concatenate([np.full(len(fp['tris']), fp['idx'], dtype=int) for fp in fam_prims])
fam_cen = famP.mean(axis=1)
log('families tris', len(famP), 'prims', len(fam_prims), f'{time.time()-t0:.0f}s')

by_base = defaultdict(list)
for fp in fam_prims:
    by_base[fp['base']].append(fp)

# ---------- v2 source ----------
vj, vb = load_glb(V2)
src_prims = []
for pi, pr in enumerate(vj['meshes'][0]['primitives']):
    mat = vj['materials'][pr['material']]
    ex = mat.get('extras', {})
    pos32 = acc(vj, vb, pr['attributes']['POSITION']).astype(np.float32)
    nrm32 = acc(vj, vb, pr['attributes']['NORMAL']).astype(np.float32)
    uv32 = acc(vj, vb, pr['attributes']['TEXCOORD_0']).astype(np.float32)
    idx = acc(vj, vb, pr['indices']).reshape(-1).astype(int) if 'indices' in pr else np.arange(len(pos32))
    tris = idx.reshape(-1, 3)
    tex = mat.get('pbrMetallicRoughness', {}).get('baseColorTexture', {}) or {}
    tr = tex.get('extensions', {}).get('KHR_texture_transform', {}) if isinstance(tex, dict) else {}
    off = np.array(tr.get('offset', [0, 0]), float); sc = np.array(tr.get('scale', [1, 1]), float)
    uv_eff = (uv32.astype(np.float64) * sc + off).astype(np.float32)
    src_prims.append({'pos32': pos32, 'nrm32': nrm32, 'uv32': uv_eff, 'tris': tris,
                      'mesh': ex.get('hfMeshName') or f'prim{pi}',
                      'paint': ex.get('hfPaintName') or mat.get('name') or '',
                      'v2metal': mat.get('pbrMetallicRoughness', {}).get('metallicFactor'),
                      'v2rough': mat.get('pbrMetallicRoughness', {}).get('roughnessFactor'),
                      'texidx': tex.get('index') if isinstance(tex, dict) else None,
                      'mat_idx': pr['material']})
log('src prims', len(src_prims), 'tris', sum(len(s['tris']) for s in src_prims),
    'texidx!=0:', [(i, s['texidx']) for i, s in enumerate(src_prims) if s['texidx'] not in (0, None)],
    f'{time.time()-t0:.0f}s')

# Winding fix: some v2 meshes (k_4/k_7/k_24/k_28) have reversed triangle winding
# (authored normals are outward-correct, geometric face normals point inward).
# Renderers treat those as backfaces (dark clasps). Reverse tri order for prims whose
# authored normals overwhelmingly oppose geometric normals. Vertex sets, positions
# and normals are unchanged (tri-set identity preserved).
for pi, s in enumerate(src_prims):
    t = s['pos32'].astype(np.float64)[s['tris']]
    fn = np.cross(t[:,1]-t[:,0], t[:,2]-t[:,0])
    fl = np.linalg.norm(fn, axis=1, keepdims=True); fl[fl == 0] = 1; fn = fn/fl
    cn = s['nrm32'].astype(np.float64)[s['tris']]
    cl = np.linalg.norm(cn, axis=2, keepdims=True); cl[cl == 0] = 1; cn = cn/cl
    mean_dot = float((cn * fn[:, None, :]).sum(axis=2).mean())
    if mean_dot < -0.3:
        s['tris'] = s['tris'][:, ::-1].copy()
        s['winding_flipped'] = True
        log(f'  winding flip prim {pi} {s["mesh"]} {s["paint"]} mean_dot={mean_dot:.3f}')
    else:
        s['winding_flipped'] = False

# ---------- connected components per prim (shared vertex index) ----------
def components(tris):
    parent = list(range(len(tris)))
    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]; x = parent[x]
        return x
    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb: parent[ra] = rb
    first = {}
    for ti, t in enumerate(tris):
        for v in t:
            v = int(v)
            if v in first: union(ti, first[v])
            else: first[v] = ti
    groups = defaultdict(list)
    for ti in range(len(tris)):
        groups[find(ti)].append(ti)
    return list(groups.values())

# ---------- variant assignment per component (restricted to same base paint) ----------
paintmap_rows = []
comp_assign = []  # per src prim: list of (tri_indices, fam_prim_idx or None, median_dist, cand_str)
for pi, s in enumerate(src_prims):
    cands = by_base.get(s['paint'], [])
    comps = components(s['tris'])
    cen_all = s['pos32'].astype(np.float64)[s['tris']].mean(axis=1)
    lst = []
    for comp in comps:
        if not cands:
            lst.append((comp, None, float('nan'), '', '')); continue
        if len(cands) == 1:
            lst.append((comp, cands[0]['idx'], 0.0, f"{cands[0]['name']}:0", '')); continue
        # sample up to 40 centroids evenly
        comp_arr = np.array(comp)
        if len(comp_arr) > 40:
            sel = comp_arr[np.linspace(0, len(comp_arr)-1, 40).astype(int)]
        else:
            sel = comp_arr
        samp = cen_all[sel].astype(np.float32)
        scored = []
        for cand in cands:
            fc = cand['cen'].astype(np.float32)
            d2 = (samp.astype(np.float64)**2).sum(axis=1)[:, None] + (fc.astype(np.float64)**2).sum(axis=1)[None, :] - 2.0 * (samp.astype(np.float64) @ fc.T.astype(np.float64))
            med = float(np.median(np.sqrt(np.maximum(d2.min(axis=1), 0))))
            scored.append((med, cand['idx'], cand['name'], float(cand['metal'])))
        scored.sort()
        candstr = ';'.join(f'{med:.4f}:{n}' for med, _, n, _ in scored)
        chosen_sc = scored[0]
        note_extra = ''
        # v2 metallic hint is authored evidence. Override the geometric best only when
        # it is far/unreliable or not decisively closer than the best hint-matching variant;
        # trust a close, decisive geometric winner (genuine other-variant fragment).
        if s['v2metal'] is not None and abs(chosen_sc[3] - float(s['v2metal'])) > 1e-6:
            hint_scored = [x for x in scored if abs(x[3] - float(s['v2metal'])) <= 1e-6]
            if hint_scored:
                best_hint = hint_scored[0]
                if chosen_sc[0] > 0.03 or (best_hint[0] > 0 and chosen_sc[0] / best_hint[0] > 0.5):
                    chosen_sc = best_hint
                    note_extra = 'hint-fallback'
                else:
                    note_extra = 'hint-overridden-close'
        lst.append((comp, chosen_sc[1], chosen_sc[0], candstr, note_extra))
    comp_assign.append(lst)
    for comp, fam_idx, med, candstr, note_extra in lst:
        if fam_idx is None:
            paintmap_rows.append({'src_prim': pi, 'mesh': s['mesh'], 'paint': s['paint'],
                                  'component_tris': len(comp), 'assigned_families_prim': '',
                                  'assigned_name': 'V2-CLONE(unmatched)', 'metallic': s['v2metal'], 'roughness': s['v2rough'],
                                  'v2_metallic_hint': s['v2metal'], 'median_nearest_dist': '', 'candidates': candstr, 'note': 'unmatched-paint'})
        else:
            fp = fam_prims[fam_idx]
            paintmap_rows.append({'src_prim': pi, 'mesh': s['mesh'], 'paint': s['paint'],
                                  'component_tris': len(comp), 'assigned_families_prim': fam_idx,
                                  'assigned_name': fp['name'], 'metallic': fp['metal'], 'roughness': fp['rough'],
                                  'v2_metallic_hint': s['v2metal'], 'median_nearest_dist': round(float(med), 5),
                                  'candidates': candstr, 'note': note_extra})
    if pi % 20 == 0:
        log(f'components prim {pi} paint={s["paint"]} comps={len(comps)} {time.time()-t0:.0f}s')

with open(PAINTMAP, 'w', newline='') as f:
    w = csv.DictWriter(f, fieldnames=['src_prim','mesh','paint','component_tris','assigned_families_prim','assigned_name','metallic','roughness','v2_metallic_hint','median_nearest_dist','candidates','note'])
    w.writeheader(); w.writerows(paintmap_rows)
log('paintmap rows', len(paintmap_rows))

# ---------- gated normal transfer (non-excluded only), per source vertex ----------
fam_cen32 = fam_cen.astype(np.float32)
fam_cen2_64 = (fam_cen.astype(np.float64)**2).sum(axis=1)
transfer_stats = defaultdict(lambda: [0, 0, 0])  # mesh -> accepted, negated, kept
for pi, s in enumerate(src_prims):
    if s['mesh'] in EXCLUDE:
        s['out_nrm32'] = s['nrm32'].copy()
        continue
    pos64 = s['pos32'].astype(np.float64)
    auth = s['nrm32'].astype(np.float64)
    alen = np.linalg.norm(auth, axis=1, keepdims=True); alen[alen == 0] = 1
    authn = auth / alen
    out = authn.copy()
    CH = 128
    for st in range(0, len(pos64), CH):
        q = pos64[st:st+CH]
        q32 = q.astype(np.float32)
        d2 = (q**2).sum(axis=1)[:, None] + fam_cen2_64[None, :] - 2.0 * (q @ fam_cen.T)
        topk = np.argpartition(d2, 8, axis=1)[:, :8]
        for ri in range(len(q)):
            p = q[ri]
            bd = 1e18; bt = -1; bw = None
            for ti in topk[ri]:
                dd, w = closest_on_tri(p, famP[ti, 0], famP[ti, 1], famP[ti, 2])
                if dd < bd: bd, bt, bw = dd, int(ti), w
            dist = float(np.sqrt(bd))
            if dist > DIST_MAX_NRM or bt < 0:
                transfer_stats[s['mesh']][2] += 1; continue
            n = np.array(bw) @ famN[bt]
            ln = float(np.linalg.norm(n))
            if ln <= 0:
                transfer_stats[s['mesh']][2] += 1; continue
            n = n / ln
            d = float(authn[st+ri] @ n)
            if d >= COS30:
                out[st+ri] = n; transfer_stats[s['mesh']][0] += 1
            elif d <= -COS30 and s['mesh'] in NEGATE_OK:
                out[st+ri] = -n; transfer_stats[s['mesh']][1] += 1
            else:
                transfer_stats[s['mesh']][2] += 1
    # preserve authored float32 exactly where kept: start from authored then replace accepted
    merged32 = s['nrm32'].copy()
    diff = np.abs(out - authn).max(axis=1) > 1e-9
    merged32[diff] = out[diff].astype(np.float32)
    s['out_nrm32'] = merged32
    if pi % 10 == 0:
        log(f'normals prim {pi} {s["mesh"]} {time.time()-t0:.0f}s')
for m in sorted(transfer_stats):
    a, ng, k = transfer_stats[m]
    log(f'  nrm {m}: accepted={a} negated={ng} kept={k}')

# ---------- materials ----------
def clean_families_material(fp_idx):
    m = copy.deepcopy(fj['materials'][fam_prims[fp_idx]['mat']])
    mr = m.get('pbrMetallicRoughness', {})
    mr['baseColorTexture'] = {'index': 0}
    mr.pop('metallicRoughnessTexture', None); mr.pop('normalTexture', None)
    m.pop('emissiveTexture', None); m.pop('emissiveFactor', None)
    ext = m.get('extensions')
    if ext:
        ext.pop('KHR_materials_emissive_strength', None)
        if not ext: m.pop('extensions', None)
    return m

def clean_v2_material(src_prim_idx):
    m = copy.deepcopy(vj['materials'][src_prims[src_prim_idx]['mat_idx']])
    mr = m.get('pbrMetallicRoughness', {})
    mr['baseColorTexture'] = {'index': 0}
    mr.pop('metallicRoughnessTexture', None); mr.pop('normalTexture', None)
    m.pop('emissiveTexture', None); m.pop('emissiveFactor', None); m.pop('extras', None)
    ext = m.get('extensions')
    if ext:
        ext.pop('KHR_materials_emissive_strength', None)
        if not ext: m.pop('extensions', None)
    return m

# group tris: key -> (material_key, [(src_prim, tri_indices_list)])
# material_key: ('fam', fam_idx) or ('v2', src_prim_of_first)
groups = {}
group_order = []
def add_group(key, matkey, items):
    if key not in groups:
        groups[key] = (matkey, [])
        group_order.append(key)
    groups[key][1].extend(items)

for pi, s in enumerate(src_prims):
    excluded = s['mesh'] in EXCLUDE
    for comp, fam_idx, med, candstr, _note in comp_assign[pi]:
        matkey = ('fam', fam_idx) if fam_idx is not None else ('v2', pi)
        if excluded:
            key = ('excl', pi, fam_idx)
        else:
            key = ('mat', matkey)
        add_group(key, matkey, [(pi, comp)])

# build materials list
matkey_to_outidx = {}
materials = []
def ensure_material(matkey):
    if matkey in matkey_to_outidx: return matkey_to_outidx[matkey]
    if matkey[0] == 'fam':
        materials.append(clean_families_material(matkey[1]))
    else:
        materials.append(clean_v2_material(matkey[1]))
    matkey_to_outidx[matkey] = len(materials) - 1
    return matkey_to_outidx[matkey]

# deterministic material order: families by fam idx, then v2 clones
used_fam = sorted({k[0][1] for k in groups.values() if k[0][0] == 'fam'})
for fi in used_fam: ensure_material(('fam', fi))
used_v2 = sorted({k[0][1] for k in groups.values() if k[0][0] == 'v2'})
for vi in used_v2: ensure_material(('v2', vi))
log('materials:', [(i, m.get('name')) for i, m in enumerate(materials)])

# ---------- assemble GLB ----------
binbuf = bytearray(); bufferViews = []; accessors = []
def add_accessor(arr_bytes, comp_type, acc_type, count, minv=None, maxv=None):
    while len(binbuf) % 4: binbuf.append(0)
    bv_idx = len(bufferViews)
    bufferViews.append({'buffer': 0, 'byteOffset': len(binbuf), 'byteLength': len(arr_bytes)})
    binbuf.extend(arr_bytes)
    a = {'bufferView': bv_idx, 'componentType': comp_type, 'count': int(count), 'type': acc_type}
    if minv is not None: a['min'] = [float(x) for x in minv]
    if maxv is not None: a['max'] = [float(x) for x in maxv]
    accessors.append(a)
    return len(accessors) - 1

new_prims = []
total_tris = 0
for key in group_order:
    matkey, items = groups[key]
    vert_map = {}; vpos = []; vnrm = []; vuv = []; indices = []
    for (pi, comp_tris) in items:
        s = src_prims[pi]
        for ti in comp_tris:
            for vi in s['tris'][ti]:
                vi = int(vi)
                k2 = (pi, vi)
                ni = vert_map.get(k2)
                if ni is None:
                    ni = len(vpos); vert_map[k2] = ni
                    vpos.append(s['pos32'][vi]); vnrm.append(s['out_nrm32'][vi]); vuv.append(s['uv32'][vi])
                indices.append(ni)
    vpos_a = np.array(vpos, dtype=np.float32)
    vnrm_a = np.array(vnrm, dtype=np.float32)
    vuv_a = np.array(vuv, dtype=np.float32)
    idx_a = np.array(indices, dtype=np.uint32)
    total_tris += len(idx_a) // 3
    pa = add_accessor(vpos_a.tobytes(), 5126, 'VEC3', len(vpos_a), vpos_a.min(axis=0), vpos_a.max(axis=0))
    na = add_accessor(vnrm_a.tobytes(), 5126, 'VEC3', len(vnrm_a))
    ua = add_accessor(vuv_a.tobytes(), 5126, 'VEC2', len(vuv_a))
    ia = add_accessor(idx_a.tobytes(), 5125, 'SCALAR', len(idx_a))
    new_prims.append({'attributes': {'POSITION': pa, 'NORMAL': na, 'TEXCOORD_0': ua},
                      'indices': ia, 'material': matkey_to_outidx[matkey], 'mode': 4})
    log(f'built prim key={key} mat={materials[matkey_to_outidx[matkey]].get("name")} verts={len(vpos_a)} tris={len(idx_a)//3} {time.time()-t0:.0f}s')
log('total tris', total_tris)

atlas_img = copy.deepcopy(vj['images'][vj['textures'][0]['source']])  # pixel-identical to families atlas
out_json = {
    'asset': {'version': '2.0', 'generator': 'bestofboth iter7-geometry families-paint'},
    'scene': 0,
    'scenes': [{'nodes': [0]}],
    'nodes': [{'mesh': 0, 'name': 'bestofboth'}],
    'meshes': [{'primitives': new_prims, 'name': 'bestofboth'}],
    'materials': materials,
    'textures': [{'source': 0, 'sampler': 0}],
    'images': [atlas_img],
    'accessors': accessors,
    'bufferViews': bufferViews,
    'buffers': [{'byteLength': 0}],
}
if 'samplers' in vj and vj['samplers']:
    out_json['samplers'] = [copy.deepcopy(vj['samplers'][0])]

json_bytes = json.dumps(out_json, separators=(',', ':')).encode('utf-8')
json_bytes += b' ' * ((4 - len(json_bytes) % 4) % 4)
bin_padded = bytes(binbuf) + b'\x00' * ((4 - len(binbuf) % 4) % 4)
out_json['buffers'][0]['byteLength'] = len(bin_padded)
json_bytes = json.dumps(out_json, separators=(',', ':')).encode('utf-8')
json_bytes += b' ' * ((4 - len(json_bytes) % 4) % 4)
total = 12 + 8 + len(json_bytes) + 8 + len(bin_padded)
with open(OUT, 'wb') as f:
    f.write(struct.pack('<III', 0x46546C67, 2, total))
    f.write(struct.pack('<II', len(json_bytes), 0x4E4F534A)); f.write(json_bytes)
    f.write(struct.pack('<II', len(bin_padded), 0x004E4942)); f.write(bin_padded)
log('wrote', OUT, total, f'{time.time()-t0:.0f}s')
