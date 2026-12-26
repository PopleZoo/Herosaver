"""Best-of-both Eloise bust rev1 build.

Rev1 approach (orchestrator prescription):
- Base: combined6-style base = bake3 families-colour repacked atlas (8192x4096,
  per-hfMeshName islands, old HF texels kept for EXCLUDE head meshes only,
  24px dilate) + gated families normals (30deg gate, negated-within-30 only
  for k_4/k_7/k_24) with head meshes EXCLUDED from normal transfer (authored
  normals verbatim). Metal-assigned tris (Gun Metal, Black Understeel, Deep
  Bronze, Rune Trim, Tiny Tiefling Blue, dummy dark) also keep authored
  iter7 normals verbatim - gated transfer only on non-metal torso prims.
- Paint regroup (combined7 replacement): per-triangle nearest-families-tri
  assignment over ALL families paints (no same-base restriction), then
  adjacency majority smoothing within each v2 hfMeshName group (edge
  adjacency by exact vertex positions across that mesh's prims):
  3 majority passes (>=70% neighbours) + small-component cleanup (<=32 tris,
  >=80% outside majority, 3 rounds), then plate protection restores Gun
  Metal on the breast-plate area. Excluded head meshes AND jaw/head-adjacent
  kits (k_11,k_12,k_22,k_29,k_30,k_31) keep v2 prims/materials/normals/texels.
- Atlas colours come from the families surface bake, paint-constrained:
  each non-excluded tri samples its ASSIGNED paint's nearest families tri
  (per-texel projected, bake3 method); if that surface is >0.05 away the raw
  nearest families-surface tri is used (never retained v2 canvas for torso).
- Geometry: v2 (iter7) positions copied bit-exact float32; 130290 tris.
  Winding flip DISABLED in rev1 (threshold set so it never triggers):
  combined7-proven winding/normals orientation is kept verbatim for
  k_4/k_7/k_24 etc.; flipping winding without flipping normals risks
  dark/inverted sleeve bars, and combined7 rendered those kits correctly
  unflipped with stats matching the original. See limitations.
"""
import struct, json, io, base64, time, copy, csv, os, re
import numpy as np
from PIL import Image
from collections import defaultdict, Counter

def log(*a): print(*a, flush=True)

BASE = os.path.dirname(os.path.abspath(__file__))
V2 = r'C:\Users\bailley\Downloads\Eloise_Morgan_Bust_v2_families.glb'
FAM = r'E:\Saved Heroforge Models\Eloise_Morgan_Bust_families.glb'
OUT = os.path.join(BASE, 'Eloise_Morgan_Bust_bestofboth.glb')
PAINTMAP = os.path.join(BASE, 'reports', 'paintmap.csv')

EXCLUDE = {'face','eyeL','eyeR','teethHumanLowerMiddle','teethHumanUpperMiddle','humanTongue',
           'eyebrowL','eyebrowR','humanEarLowerR','humanEarLowerL',
           'k_16','k_17','k_18','k_19','k_20','k_21','k_23',
           'k_11','k_12','k_22','k_29','k_30','k_31'}  # jaw/head-adjacent kits: v2 verbatim (chin sawtooth fix)
METAL_PAINTS = {'Gun Metal (139)','Gun Metal (36)','Black Understeel (1)','Deep Bronze',
                'Rune Trim','Tiny Tiefling Blue','dummy dark'}  # normals: authored verbatim, no families transfer
NEGATE_OK = {'k_4','k_7','k_24'}
COS30 = float(np.cos(np.radians(30.0)))
DIST_MAX_NRM = 0.10
NW, NH = 8192, 4096
GUTTER = 48
MARGIN = 16
BAKE_FALLBACK = 0.05

def load_glb(path):
    d = open(path, 'rb').read()
    clen, _ = struct.unpack('<II', d[12:20])
    j = json.loads(d[20:20+clen].decode('utf-8'))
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

def get_img(j, b, sidx):
    img = j['images'][sidx]
    if 'bufferView' in img:
        bv = j['bufferViews'][img['bufferView']]; st = bv.get('byteOffset',0)
        raw = b[st:st+bv['byteLength']]
    else:
        raw = base64.b64decode(img['uri'].split(',',1)[1])
    return Image.open(io.BytesIO(raw)).convert('RGBA')

def closest_on_tri_scalar(p, a, b, c):
    ab = b-a; ac = c-a; ap = p-a
    d1 = float(ab @ ap); d2 = float(ac @ ap)
    if d1 <= 0 and d2 <= 0: return float(ap@ap), np.array((1.0,0.0,0.0))
    bp = p-b; d3 = float(ab @ bp); d4 = float(ac @ bp)
    if d3 >= 0 and d4 <= d3: return float(bp@bp), np.array((0.0,1.0,0.0))
    vc = d1*d4 - d3*d2
    if vc <= 0 and d1 >= 0 and d3 <= 0:
        v = d1/(d1-d3) if (d1-d3)!=0 else 0.0
        q = a + v*ab; diff = p-q
        return float(diff@diff), np.array((1-v, v, 0.0))
    cp = p-c; d5 = float(ab @ cp); d6 = float(ac @ cp)
    if d6 >= 0 and d5 <= d6: return float(cp@cp), np.array((0.0,0.0,1.0))
    vb = d5*d2 - d1*d6
    if vb <= 0 and d2 >= 0 and d6 <= 0:
        w = d2/(d2-d6) if (d2-d6)!=0 else 0.0
        q = a + w*ac; diff = p-q
        return float(diff@diff), np.array((1-w, 0.0, w))
    va = d3*d6 - d5*d4
    if va <= 0 and (d4-d3) >= 0 and (d5-d6) >= 0:
        w = (d4-d3)/((d4-d3)+(d5-d6)) if ((d4-d3)+(d5-d6))!=0 else 0.0
        q = b + w*(c-b); diff = p-q
        return float(diff@diff), np.array((0.0, 1-w, w))
    denom = 1.0/(va+vb+vc) if (va+vb+vc)!=0 else 0.0
    v = vb*denom; w = vc*denom
    q = a + ab*v + ac*w; diff = p-q
    return float(diff@diff), np.array((1-v-w, v, w))

def closest_weights_vec(P, A, B, C):
    """Vectorized closest-point barycentric weights. P/A/B/C broadcastable (...,3)."""
    ab = B - A; ac = C - A; ap = P - A; bp = P - B; cp = P - C
    d1 = np.einsum('...i,...i->...', ab, ap); d2 = np.einsum('...i,...i->...', ac, ap)
    d3 = np.einsum('...i,...i->...', ab, bp); d4 = np.einsum('...i,...i->...', ac, bp)
    d5 = np.einsum('...i,...i->...', ab, cp); d6 = np.einsum('...i,...i->...', ac, cp)
    vc = d1*d4 - d3*d2; vb = d5*d2 - d1*d6; va = d3*d6 - d5*d4
    denom = va + vb + vc
    safe = np.where(denom == 0, 1.0, denom)
    v = np.where(denom == 0, 0.0, vb / safe); w = np.where(denom == 0, 0.0, vc / safe)
    w0 = 1.0 - v - w; w1 = v.copy(); w2 = w.copy()
    # edge AB
    m = (vc <= 0) & (d1 >= 0) & (d3 <= 0)
    den = np.where((d1-d3) == 0, 1.0, d1-d3); vv = np.where((d1-d3) == 0, 0.0, d1/den)
    w0 = np.where(m, 1-vv, w0); w1 = np.where(m, vv, w1); w2 = np.where(m, 0.0, w2)
    # edge AC
    m = (vb <= 0) & (d2 >= 0) & (d6 <= 0)
    den = np.where((d2-d6) == 0, 1.0, d2-d6); ww = np.where((d2-d6) == 0, 0.0, d2/den)
    w0 = np.where(m, 1-ww, w0); w1 = np.where(m, 0.0, w1); w2 = np.where(m, ww, w2)
    # edge BC
    m = (va <= 0) & ((d4-d3) >= 0) & ((d5-d6) >= 0)
    den = np.where(((d4-d3)+(d5-d6)) == 0, 1.0, (d4-d3)+(d5-d6))
    ww = np.where(((d4-d3)+(d5-d6)) == 0, 0.0, (d4-d3)/den)
    w0 = np.where(m, 0.0, w0); w1 = np.where(m, 1-ww, w1); w2 = np.where(m, ww, w2)
    # vertex A / B / C
    m = (d1 <= 0) & (d2 <= 0)
    w0 = np.where(m, 1.0, w0); w1 = np.where(m, 0.0, w1); w2 = np.where(m, 0.0, w2)
    m = (d3 >= 0) & (d4 <= d3)
    w0 = np.where(m, 0.0, w0); w1 = np.where(m, 1.0, w1); w2 = np.where(m, 0.0, w2)
    m = (d6 >= 0) & (d5 <= d6)
    w0 = np.where(m, 0.0, w0); w1 = np.where(m, 0.0, w1); w2 = np.where(m, 1.0, w2)
    return np.stack([w0, w1, w2], axis=-1)

# self-test vectorized vs scalar
rng = np.random.default_rng(7)
for _trial in range(300):
    A = rng.normal(size=3); B = rng.normal(size=3); C = rng.normal(size=3); P = rng.normal(size=3)
    d2s, ws = closest_on_tri_scalar(P, A, B, C)
    wv = closest_weights_vec(P[None, :], A[None, :], B[None, :], C[None, :])[0]
    qv = wv @ np.stack([A, B, C]); d2v = float(((P-qv)**2).sum())
    assert abs(d2v - d2s) < 1e-9, (d2v, d2s, ws, wv)
log('vectorized closest self-test PASS')

t0 = time.time()

# ---------- families ----------
fj, fb = load_glb(FAM)
fam_prims = []  # per families prim
famP_list = []; famN_list = []; famU_list = []
for pi, pr in enumerate(fj['meshes'][0]['primitives']):
    pos = acc(fj, fb, pr['attributes']['POSITION']).astype(np.float64) / 10.0
    nrm = acc(fj, fb, pr['attributes']['NORMAL']).astype(np.float64)
    uv = acc(fj, fb, pr['attributes']['TEXCOORD_0']).astype(np.float64)
    idx = acc(fj, fb, pr['indices']).reshape(-1).astype(int) if 'indices' in pr else np.arange(len(pos))
    t = idx.reshape(-1, 3)
    mat = fj['materials'][pr['material']]
    mr = mat.get('pbrMetallicRoughness', {})
    fam_prims.append({'idx': pi, 'mat': pr['material'], 'name': mat.get('name'),
                      'metal': mr.get('metallicFactor', 1.0), 'rough': mr.get('roughnessFactor', 1.0),
                      'ntris': len(t)})
    famP_list.append(pos[t]); famN_list.append(nrm[t]); famU_list.append(uv[t])
famP = np.concatenate(famP_list); famN = np.concatenate(famN_list); famU = np.concatenate(famU_list)
fam_prim_of_tri = np.concatenate([np.full(len(x), i, dtype=int) for i, x in enumerate(famP_list)])
fam_cen = famP.mean(axis=1)
fam_cen32 = fam_cen.astype(np.float32)
fam_cen2_32 = (fam_cen32.astype(np.float64)**2).sum(axis=1).astype(np.float32)
fam_atlas_img = get_img(fj, fb, fj['textures'][0]['source'] if 'textures' in fj else 0)
fam_rgba = np.asarray(fam_atlas_img).astype(np.float32)
FH, FW = fam_rgba.shape[:2]
log('families tris', len(famP), 'prims', len(fam_prims), 'atlas', fam_rgba.shape, f'{time.time()-t0:.0f}s')

def nearest_fam(points, K=24, chunk=128):
    """points (N,3) float64 -> (best_idx (N,), best_dist2 (N,), best_weights (N,3))"""
    N = len(points)
    best_idx = np.zeros(N, dtype=int); best_d2 = np.zeros(N); best_w = np.zeros((N, 3))
    M = len(famP)
    K = min(K, M)
    for s in range(0, N, chunk):
        q = points[s:s+chunk]
        q32 = q.astype(np.float32)
        d2 = (q32.astype(np.float64)**2).sum(axis=1)[:, None].astype(np.float32) + fam_cen2_32[None, :] - 2.0 * (q32 @ fam_cen32.T)
        if K < M:
            cand = np.argpartition(d2, K, axis=1)[:, :K]
        else:
            cand = np.tile(np.arange(M), (len(q), 1))
        A = famP[cand, 0]; B = famP[cand, 1]; C = famP[cand, 2]
        W = closest_weights_vec(q[:, None, :], A, B, C)
        Q = W[..., 0:1]*A + W[..., 1:2]*B + W[..., 2:3]*C
        dd = ((q[:, None, :] - Q)**2).sum(axis=-1)
        bi = np.argmin(dd, axis=1)
        rows = np.arange(len(q))
        best_idx[s:s+len(q)] = cand[rows, bi]
        best_d2[s:s+len(q)] = dd[rows, bi]
        best_w[s:s+len(q)] = W[rows, bi]
        if (s // chunk) % 200 == 0 and s:
            log(f'  nearest {s}/{N} {time.time()-t0:.0f}s')
    return best_idx, best_d2, best_w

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
    src_prims.append({'pos32': pos32, 'nrm32': nrm32, 'uv32': uv32, 'tris': tris,
                      'mesh': ex.get('hfMeshName') or f'prim{pi}',
                      'paint': ex.get('hfPaintName') or mat.get('name') or '',
                      'mat_idx': pr['material'], 'tex_off': off, 'tex_sc': sc})
total_tris = sum(len(s['tris']) for s in src_prims)
log('src prims', len(src_prims), 'tris', total_tris, f'{time.time()-t0:.0f}s')
assert total_tris == 130290

old_src = vj['textures'][0]['source']
old_rgba = np.asarray(get_img(vj, vb, old_src)).astype(np.float32)
OH, OW = old_rgba.shape[:2]
log('old atlas', old_rgba.shape, f'{time.time()-t0:.0f}s')

# global tri ids
tri_offset = []
_off = 0
for s in src_prims:
    tri_offset.append(_off); _off += len(s['tris'])
tri_offset = np.array(tri_offset)

# ---------- nearest families tri per v2 tri centroid (assignment + bake) ----------
all_cen = np.concatenate([s['pos32'].astype(np.float64)[s['tris']].mean(axis=1) for s in src_prims])
tri_fam_idx, tri_fam_d2, tri_fam_w = nearest_fam(all_cen, K=24, chunk=128)
tri_fam_dist = np.sqrt(np.maximum(tri_fam_d2, 0))
log(f'tri nearest done medianD={np.median(tri_fam_dist):.4f} p99={np.percentile(tri_fam_dist,99):.4f} '
    f'frac>0.05={float((tri_fam_dist>0.05).mean()):.4f} {time.time()-t0:.0f}s')
raw_label = fam_prim_of_tri[tri_fam_idx].astype(int)  # families prim idx per v2 tri

# ---------- winding flip flags (authored vs geometric) ----------
for pi, s in enumerate(src_prims):
    t = s['pos32'].astype(np.float64)[s['tris']]
    fn = np.cross(t[:,1]-t[:,0], t[:,2]-t[:,0])
    fl = np.linalg.norm(fn, axis=1, keepdims=True); fl[fl == 0] = 1; fn = fn/fl
    cn = s['nrm32'].astype(np.float64)[s['tris']]
    cl = np.linalg.norm(cn, axis=2, keepdims=True); cl[cl == 0] = 1; cn = cn/cl
    mean_dot = float((cn * fn[:, None, :]).sum(axis=2).mean())
    # rev1: winding flip disabled (see docstring). mean_dot < -2.0 never triggers
    # (dot products are >= -1), keeping combined7-proven orientation.
    s['winding_flipped'] = mean_dot < -2.0
    if s['winding_flipped']:
        log(f'  winding flip prim {pi} {s["mesh"]} {s["paint"]} mean_dot={mean_dot:.3f}')

# ---------- adjacency within hfMeshName groups (exact position edges) ----------
adjacency = [set() for _ in range(total_tris)]
mesh_groups = defaultdict(list)
for pi, s in enumerate(src_prims):
    mesh_groups[s['mesh']].append(pi)
pos_bytes_cache = []
for s in src_prims:
    arr = s['pos32'].view(np.uint8).reshape(-1, 12)
    pos_bytes_cache.append([arr[i].tobytes() for i in range(len(arr))])
for mesh, pis in mesh_groups.items():
    if mesh in EXCLUDE:
        continue
    edge_map = defaultdict(list)
    for pi in pis:
        s = src_prims[pi]; pb = pos_bytes_cache[pi]
        for ti, tri in enumerate(s['tris']):
            gid = int(tri_offset[pi] + ti)
            vs = [pb[int(v)] for v in tri]
            for a_, b_ in ((0,1),(1,2),(2,0)):
                key = (vs[a_], vs[b_]) if vs[a_] <= vs[b_] else (vs[b_], vs[a_])
                edge_map[key].append(gid)
    for gids in edge_map.values():
        if len(gids) > 1:
            u = sorted(set(gids))
            for x in u:
                adjacency[x].update(y for y in u if y != x)
log(f'adjacency built {time.time()-t0:.0f}s')

labels = raw_label.copy()
excluded_tri = np.zeros(total_tris, dtype=bool)
for pi, s in enumerate(src_prims):
    if s['mesh'] in EXCLUDE:
        excluded_tri[tri_offset[pi]:tri_offset[pi]+len(s['tris'])] = True

# majority passes (stronger rev1 tweak: 3 passes, >=70% neighbour majority)
for pno in range(3):
    new_labels = labels.copy(); flips = 0
    for gid in range(total_tris):
        if excluded_tri[gid]:
            continue
        nb = adjacency[gid]
        if len(nb) < 3:
            continue
        own = labels[gid]
        cnt = Counter(int(labels[x]) for x in nb)
        own_cnt = cnt.get(int(own), 0)
        best_other = -1; best_cnt = 0
        for lab, c in cnt.items():
            if lab != own and c > best_cnt:
                best_other = lab; best_cnt = c
        # strong neighbour majority required (>=70% of neighbours): speckles
        # and boundary raggedness flip (paint-edge fraction target); plate
        # Gun enclaves are restored afterwards by plate protection below
        if best_other >= 0 and best_cnt >= 3 and best_cnt >= 0.7 * len(nb) and best_cnt > own_cnt:
            new_labels[gid] = best_other; flips += 1
    labels = new_labels
    log(f'majority pass {pno+1}: flips={flips} {time.time()-t0:.0f}s')

# small-component cleanup (<=32 tris, >=80% outside-neighbour majority), 3 rounds
# (stronger threshold for paint-edge fraction; plate Gun purity is restored
# afterwards by plate protection, so enclave flips here cannot erode plates)
for rnd in range(3):
    visited = np.zeros(total_tris, dtype=bool)
    flips = 0; comps_flipped = 0
    pending = {}  # gid -> new label
    for gid in range(total_tris):
        if excluded_tri[gid] or visited[gid]:
            continue
        # BFS component of equal label
        lab = int(labels[gid]); comp = [gid]; visited[gid] = True; stack = [gid]
        while stack:
            x = stack.pop()
            for y in adjacency[x]:
                if not visited[y] and not excluded_tri[y] and int(labels[y]) == lab:
                    visited[y] = True; comp.append(y); stack.append(y)
        if len(comp) <= 32:
            comp_set = set(comp)
            cnt = Counter()
            for x in comp:
                for y in adjacency[x]:
                    if y not in comp_set and not excluded_tri[y]:
                        cnt[int(labels[y])] += 1
            if cnt:
                top_lab, top_cnt = cnt.most_common(1)[0]
                tot_n = sum(cnt.values())
                if top_lab != lab and top_cnt >= 0.8 * tot_n:
                    for x in comp:
                        pending[x] = top_lab
                    comps_flipped += 1; flips += len(comp)
    for gid, nl in pending.items():
        labels[gid] = nl
    log(f'component cleanup round {rnd+1}: comps_flipped={comps_flipped} tris_flipped={flips} {time.time()-t0:.0f}s')

# ---------- plate protection (criterion 1: uniform Gun Metal on breast plates) ----------
# Chest tris whose nearest families surface is Gun Metal under EITHER metric
# (point-to-tri raw label, or centroid-to-centroid nearest fam tri - the
# reviewer's rev0 audit definition, 1029 tris) must carry a Gun Metal label.
# Their texels are already baked from the nearest families (Gun) tri; the label
# is aligned to that same surface evidence. Variant: Gun36 where the raw
# point-to-tri variant is Gun Metal (36), else Gun Metal (139).
def base_paint_name(name):
    return re.sub(r'\s\(\d+\)$', '', name or '')

gun139_prim = next(i for i, f in enumerate(fam_prims) if f['name'] == 'Gun Metal (139)')
gun36_prim = next(i for i, f in enumerate(fam_prims) if f['name'] == 'Gun Metal (36)')
chest_gids_all = []
for pi, s in enumerate(src_prims):
    if s['mesh'] == 'chest':
        chest_gids_all.extend(range(int(tri_offset[pi]), int(tri_offset[pi]) + len(s['tris'])))
chest_cen = all_cen[chest_gids_all]
cen2cen_prim = np.zeros(len(chest_gids_all), dtype=int)
for s0 in range(0, len(chest_cen), 256):
    q = chest_cen[s0:s0+256]; q32 = q.astype(np.float32)
    d2c = (q32.astype(np.float64)**2).sum(axis=1)[:, None].astype(np.float32) + fam_cen2_32[None, :] - 2.0 * (q32 @ fam_cen32.T)
    cen2cen_prim[s0:s0+len(q)] = fam_prim_of_tri[np.argmin(d2c, axis=1)]
plate_flips = Counter()
for li, gid in enumerate(chest_gids_all):
    raw_base_gun = base_paint_name(fam_prims[int(raw_label[gid])]['name']) == 'Gun Metal'
    cen_base_gun = base_paint_name(fam_prims[int(cen2cen_prim[li])]['name']) == 'Gun Metal'
    if not (raw_base_gun or cen_base_gun):
        continue
    cur_base = base_paint_name(fam_prims[int(labels[gid])]['name'])
    if cur_base != 'Gun Metal':
        new_lab = gun36_prim if fam_prims[int(raw_label[gid])]['name'] == 'Gun Metal (36)' else gun139_prim
        plate_flips[(fam_prims[int(labels[gid])]['name'], fam_prims[new_lab]['name'])] += 1
        labels[gid] = new_lab
log(f'plate protection flips={dict(plate_flips)} total={sum(plate_flips.values())} {time.time()-t0:.0f}s')

# plate-area preliminary audit (build log): chest mesh tris whose RAW nearest fam base is Gun Metal
chest_gids = []
for pi, s in enumerate(src_prims):
    if s['mesh'] == 'chest':
        chest_gids.extend(range(int(tri_offset[pi]), int(tri_offset[pi]) + len(s['tris'])))
plate_gids = [g for g in chest_gids if base_paint_name(fam_prims[int(raw_label[g])]['name']) == 'Gun Metal']
plate_cnt = Counter(fam_prims[int(labels[g])]['name'] for g in plate_gids)
plate_raw_cnt = Counter(fam_prims[int(raw_label[g])]['name'] for g in plate_gids)
log(f'PLATE-AREA (chest, raw-nearest Gun base) n={len(plate_gids)} raw={dict(plate_raw_cnt)} smoothed={dict(plate_cnt)}')

# ---------- paint-constrained nearest families tri (bake texel provenance) ----------
# Texels must follow the ASSIGNED paint: for each non-excluded tri, find the
# nearest families tri within its assigned families prim (centroid shortlist
# K=24 + point-to-tri refine, same as nearest_fam). This removes the
# label/texel mismatch where smoothed/plate-protected tris carried texels
# sampled from a different (often dark) paint's families surface, which
# darkened Gun Metal (139) texel means by ~11% vs families.
con_idx = tri_fam_idx.copy(); con_dist = tri_fam_dist.copy()
by_label = defaultdict(list)
for _gid in range(total_tris):
    if not excluded_tri[_gid]:
        by_label[int(labels[_gid])].append(_gid)
for _fidx, _gids in sorted(by_label.items()):
    _glob = np.where(fam_prim_of_tri == _fidx)[0]
    if len(_glob) == 0 or not _gids:
        continue
    _P = famP[_glob]; _cen32 = fam_cen32[_glob]; _cen2 = fam_cen2_32[_glob]
    _K = min(24, len(_glob))
    _cents = all_cen[np.array(_gids)]
    for _s in range(0, len(_gids), 256):
        _q = _cents[_s:_s+256]; _q32 = _q.astype(np.float32)
        _d2 = (_q32.astype(np.float64)**2).sum(axis=1)[:,None].astype(np.float32) + _cen2[None,:] - 2.0*(_q32 @ _cen32.T)
        _cand = np.argpartition(_d2, _K, axis=1)[:, :_K] if _K < len(_glob) else np.tile(np.arange(len(_glob)), (len(_q),1))
        _A = _P[_cand,0]; _B = _P[_cand,1]; _C = _P[_cand,2]
        _W = closest_weights_vec(_q[:,None,:], _A, _B, _C)
        _Q = _W[...,0:1]*_A + _W[...,1:2]*_B + _W[...,2:3]*_C
        _dd = ((_q[:,None,:]-_Q)**2).sum(axis=-1)
        _bi = np.argmin(_dd, axis=1); _rows = np.arange(len(_q))
        for _r in range(len(_q)):
            con_idx[_gids[_s+_r]] = int(_glob[_cand[_r, _bi[_r]]])
            con_dist[_gids[_s+_r]] = float(np.sqrt(max(_dd[_r, _bi[_r]], 0.0)))
_con_non = con_dist[~excluded_tri]
log(f'constrained nearest done medianD={np.median(_con_non):.4f} frac>0.05={float((_con_non>0.05).mean()):.4f} {time.time()-t0:.0f}s')
for _nm in ('Gun Metal (139)','Black Understeel (1)'):
    _fi = next(i for i,f in enumerate(fam_prims) if f['name']==_nm)
    _gg = by_label.get(_fi, [])
    if _gg:
        _gd = con_dist[np.array(_gg)]
        log(f' constrained {_nm}: n={len(_gg)} medianD={np.median(_gd):.4f} frac>0.05={float((_gd>0.05).mean()):.4f}')

# ---------- bake3 atlas (repacked, families colours) ----------
meshes_bake = {}
for pi, s in enumerate(src_prims):
    uv = s['uv32'].astype(np.float64)
    m = meshes_bake.setdefault(s['mesh'], {'tris': [], 'area': 0.0,
                                            'uvmin': uv.min(axis=0).copy(), 'uvmax': uv.max(axis=0).copy()})
    m['uvmin'] = np.minimum(m['uvmin'], uv.min(axis=0)); m['uvmax'] = np.maximum(m['uvmax'], uv.max(axis=0))
    pt = s['pos32'].astype(np.float64)[s['tris']]; ut = uv[s['tris']]
    area = 0.5 * np.linalg.norm(np.cross(pt[:,1]-pt[:,0], pt[:,2]-pt[:,0]), axis=1).sum()
    m['area'] += float(area)
    for ti in range(len(s['tris'])):
        meshes_bake[s['mesh']]['tris'].append((pt[ti], ut[ti], pi, ti))
log('bake meshes', len(meshes_bake), f'{time.time()-t0:.0f}s')

total_area = sum(m['area'] for m in meshes_bake.values())
items = []
for name, m in meshes_bake.items():
    bw = max(1e-6, float(m['uvmax'][0]-m['uvmin'][0])); bh = max(1e-6, float(m['uvmax'][1]-m['uvmin'][1]))
    items.append([name, bw, bh, m['area']])
usable = (NW-2*MARGIN) * (NH-2*MARGIN) * 0.92
def pack(scale):
    sized = []
    for name, bw, bh, area in items:
        A = usable * (area/total_area) * scale
        aspect = bw/bh
        w = max(16.0, np.sqrt(A*aspect)); h = max(16.0, np.sqrt(A/aspect))
        sized.append((name, w, h))
    sized.sort(key=lambda s_: -s_[2])
    placed = {}; x = MARGIN; y = MARGIN; rowH = 0
    for name, w, h in sized:
        if x + w > NW - MARGIN:
            x = MARGIN; y += rowH + GUTTER; rowH = 0
        placed[name] = (x, y, w, h)
        x += w + GUTTER; rowH = max(rowH, h)
    return placed, (y + rowH + MARGIN <= NH)
scale = 1.0
for _ in range(8):
    placed, fits = pack(scale)
    if fits: break
    scale *= 0.92
log('pack scale', scale, 'placed', len(placed), f'{time.time()-t0:.0f}s')

out_atlas = np.zeros((NH, NW, 4), dtype=np.float32)
out_atlas[..., 3] = 255.0
covered = np.zeros((NH, NW), dtype=bool)
fallback_count = 0; transfer_count = 0; con_fallback_by_paint = Counter()
for name, m in meshes_bake.items():
    x0p, y0p, wp, hp = placed[name]
    uvmin = m['uvmin']; uvsize = np.maximum(m['uvmax']-m['uvmin'], 1e-9)
    is_excl = name in EXCLUDE
    for (pt, ut, pi, ti) in m['tris']:
        s = src_prims[pi]
        off = s['tex_off']; sc = s['tex_sc']
        npts = np.empty((3,2))
        npts[:,0] = (ut[:,0]-uvmin[0])/uvsize[0]*wp + x0p
        npts[:,1] = (ut[:,1]-uvmin[1])/uvsize[1]*hp + y0p
        minx = max(0,int(np.floor(npts[:,0].min()))); maxx = min(NW-1,int(np.ceil(npts[:,0].max())))
        miny = max(0,int(np.floor(npts[:,1].min()))); maxy = min(NH-1,int(np.ceil(npts[:,1].max())))
        if maxx<minx or maxy<miny: continue
        xs = np.arange(minx,maxx+1)+0.5; ys = np.arange(miny,maxy+1)+0.5
        X,Y = np.meshgrid(xs,ys)
        (ax,ay),(bx,by),(cx,cy) = npts
        den = (by-cy)*(ax-cx)+(cx-bx)*(ay-cy)
        if abs(den)<1e-12: continue
        w0 = ((by-cy)*(X-cx)+(cx-bx)*(Y-cy))/den
        w1 = ((cy-ay)*(X-cx)+(ax-cx)*(Y-cy))/den
        w2 = 1-w0-w1
        mask = (w0>=-1e-9)&(w1>=-1e-9)&(w2>=-1e-9)
        if not mask.any(): continue
        sub = out_atlas[miny:maxy+1, minx:maxx+1]
        cov = covered[miny:maxy+1, minx:maxx+1]
        ouv = w0[...,None]*ut[0] + w1[...,None]*ut[1] + w2[...,None]*ut[2]
        oeff = ouv*sc + off
        ox = np.clip((oeff[...,0]*OW).astype(int),0,OW-1); oy = np.clip((oeff[...,1]*OH).astype(int),0,OH-1)
        oldcols = old_rgba[oy, ox]
        gid = int(tri_offset[pi] + ti)
        if is_excl:
            sub[mask] = oldcols[mask]
        else:
            # paint-constrained texel source (assigned paint's nearest families
            # tri); if that surface is >0.05 away, fall back to the raw nearest
            # families-surface tri (still families colours, not v2 canvas)
            _fti_c = int(con_idx[gid]); _fdist_c = float(con_dist[gid])
            if _fdist_c <= BAKE_FALLBACK:
                fti = _fti_c
            else:
                fallback_count += 1
                con_fallback_by_paint[fam_prims[int(labels[gid])]['name']] += 1
                fti = int(tri_fam_idx[gid])
            if True:
                transfer_count += 1
                A_,B_,C_ = famP[fti]
                pts3 = w0[...,None]*pt[0] + w1[...,None]*pt[1] + w2[...,None]*pt[2]
                ab=B_-A_; ac=C_-A_; ap=pts3-A_
                d00=float(ab@ab); d01=float(ab@ac); d11=float(ac@ac)
                if abs(d00*d11-d01*d01) < 1e-18:
                    sub[mask] = oldcols[mask]
                else:
                    d20 = ap@ab; d21 = ap@ac; denom2 = d00*d11-d01*d01
                    fv = (d11*d20-d01*d21)/denom2; fw = (d00*d21-d01*d20)/denom2; fu = 1-fv-fw
                    fu_c=np.clip(fu,0,1); fv_c=np.clip(fv,0,1); fw_c=np.clip(fw,0,1)
                    ss=fu_c+fv_c+fw_c; ss[ss==0]=1; fu_c/=ss; fv_c/=ss; fw_c/=ss
                    fuvs=famU[fti]
                    uvx = fu_c*fuvs[0,0]+fv_c*fuvs[1,0]+fw_c*fuvs[2,0]
                    uvy = fu_c*fuvs[0,1]+fv_c*fuvs[1,1]+fw_c*fuvs[2,1]
                    tx=np.clip((uvx*FW).astype(int),0,FW-1); ty=np.clip((uvy*FH).astype(int),0,FH-1)
                    fcols = fam_rgba[ty,tx].copy()
                    fcols[...,3] = oldcols[...,3]
                    sub[mask] = fcols[mask]
        cov[mask] = True
    log(f'bake mesh {name} done covered={100*covered.mean():.1f}% {time.time()-t0:.0f}s')
log(f'bake transfer tris={transfer_count} fallback={fallback_count}')
log(f'bake constrained fallback (raw families surface used) by paint: {dict(con_fallback_by_paint)}')

for it in range(24):
    tot = np.zeros_like(out_atlas); cnt = np.zeros((NH,NW), dtype=np.float32)
    tot[1:] += np.where(covered[:-1][...,None], out_atlas[:-1], 0); cnt[1:] += covered[:-1]
    tot[:-1] += np.where(covered[1:][...,None], out_atlas[1:], 0); cnt[:-1] += covered[1:]
    tot[:,1:] += np.where(covered[:,:-1][...,None], out_atlas[:,:-1], 0); cnt[:,1:] += covered[:,:-1]
    tot[:,:-1] += np.where(covered[:,1:][...,None], out_atlas[:,1:], 0); cnt[:,:-1] += covered[:,1:]
    m_ = (~covered)&(cnt>0)
    out_atlas[m_] = tot[m_]/cnt[m_][:,None]
    covered[m_] = True
log(f'dilate done covered={100*covered.mean():.1f}% {time.time()-t0:.0f}s')
del old_rgba

# repacked UVs per prim vertex
for pi, s in enumerate(src_prims):
    x0p, y0p, wp, hp = placed[s['mesh']]
    uvmin = meshes_bake[s['mesh']]['uvmin']
    uvsize = np.maximum(meshes_bake[s['mesh']]['uvmax']-meshes_bake[s['mesh']]['uvmin'],1e-9)
    uv = s['uv32'].astype(np.float64)
    newuv = np.empty_like(uv)
    newuv[:,0] = ((uv[:,0]-uvmin[0])/uvsize[0]*wp + x0p) / NW
    newuv[:,1] = ((uv[:,1]-uvmin[1])/uvsize[1]*hp + y0p) / NH
    s['out_uv32'] = newuv.astype(np.float32)

# ---------- gated normals (combined6 style, head excluded) ----------
allpos_list = [s['pos32'] for s in src_prims]
concat_pos = np.concatenate(allpos_list)
uniq_bytes, inverse_all = np.unique(concat_pos.view(np.uint8).reshape(len(concat_pos),12), axis=0, return_inverse=True)
uniq_pos = uniq_bytes.reshape(-1,12).view(np.float32).reshape(-1,3).astype(np.float64)
log('unique verts', len(uniq_pos), f'{time.time()-t0:.0f}s')
unk_idx, unk_d2, unk_w = nearest_fam(uniq_pos, K=24, chunk=128)
unk_dist = np.sqrt(np.maximum(unk_d2, 0))
trans_nrm = np.einsum('ni,nij->nj', unk_w, famN[unk_idx])
ln = np.linalg.norm(trans_nrm, axis=1, keepdims=True); ln[ln==0]=1; trans_nrm = trans_nrm/ln
log(f'vert nearest done medianD={np.median(unk_dist):.4f} {time.time()-t0:.0f}s')

offset = 0
transfer_stats = defaultdict(lambda: [0,0,0])
for pi, s in enumerate(src_prims):
    nv = len(s['pos32'])
    idxs = inverse_all[offset:offset+nv]; offset += nv
    if s['mesh'] in EXCLUDE:
        s['out_nrm32'] = s['nrm32'].copy()
        continue
    auth = s['nrm32'].astype(np.float64)
    alen = np.linalg.norm(auth, axis=1, keepdims=True); alen[alen==0]=1; authn = auth/alen
    transf = trans_nrm[idxs].copy()
    d = (authn*transf).sum(axis=1)
    # metal-assigned tris keep authored iter7 normals verbatim: no families
    # normal transfer onto metals (avoids mirror-broadened highlights that
    # made metals look wrong/too reflective). Per-vertex: a vertex incident
    # to any metal-labelled tri in this prim stays authored.
    _base_gid = int(tri_offset[pi])
    _mtri = np.array([fam_prims[int(labels[_base_gid+_ti])]['name'] in METAL_PAINTS for _ti in range(len(s['tris']))])
    vert_metal = np.zeros(len(s['pos32']), dtype=bool)
    if _mtri.any():
        vert_metal[s['tris'][_mtri].ravel()] = True
    use_t = (d >= COS30) & (unk_dist[idxs] <= DIST_MAX_NRM) & (~vert_metal)
    use_n = (~use_t) & (vert_metal == False) & (d <= -COS30) & (unk_dist[idxs] <= DIST_MAX_NRM) & (s['mesh'] in NEGATE_OK)
    out64 = authn.copy()
    out64[use_t] = transf[use_t]
    out64[use_n] = -transf[use_n]
    transfer_stats[s['mesh']][0] += int(use_t.sum()); transfer_stats[s['mesh']][1] += int(use_n.sum())
    transfer_stats[s['mesh']][2] += int((~(use_t|use_n)).sum())
    merged = s['nrm32'].copy()
    diff = np.abs(out64-authn).max(axis=1) > 1e-9
    merged[diff] = out64[diff].astype(np.float32)
    s['out_nrm32'] = merged
for mname in sorted(transfer_stats):
    a_, ng, k_ = transfer_stats[mname]
    log(f'  nrm {mname}: accepted={a_} negated={ng} kept={k_}')

# ---------- materials ----------
def clean_fam_material(fam_prim_idx):
    m = copy.deepcopy(fj['materials'][fam_prims[fam_prim_idx]['mat']])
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

# groups: fam groups by label + excluded per-src-prim
fam_groups = defaultdict(list)   # fam_prim_idx -> [(pi, [local tri idx])]
excl_groups = []                 # [(pi, [local tri idx])]
for pi, s in enumerate(src_prims):
    if s['mesh'] in EXCLUDE:
        excl_groups.append((pi, list(range(len(s['tris'])))))
    else:
        by_lab = defaultdict(list)
        base = int(tri_offset[pi])
        for ti in range(len(s['tris'])):
            by_lab[int(labels[base+ti])].append(ti)
        for lab, tis in by_lab.items():
            fam_groups[lab].append((pi, tis))

materials = []
matkey_to_idx = {}
for lab in sorted(fam_groups.keys()):
    materials.append(clean_fam_material(lab))
    matkey_to_idx[('fam', lab)] = len(materials) - 1
for (pi, tis) in excl_groups:
    materials.append(clean_v2_material(pi))
    matkey_to_idx[('excl', pi)] = len(materials) - 1
log('materials:', [(i, m.get('name')) for i, m in enumerate(materials)])

# paintmap report
with open(PAINTMAP, 'w', newline='') as f:
    w = csv.writer(f)
    w.writerow(['src_prim','mesh','v2_paint','assigned_families_prim','assigned_name','tris_smooth','tris_raw_same'])
    for pi, s in enumerate(src_prims):
        base = int(tri_offset[pi])
        if s['mesh'] in EXCLUDE:
            w.writerow([pi, s['mesh'], s['paint'], '', 'V2-EXCLUDED', len(s['tris']), ''])
        else:
            cnt_s = Counter(int(labels[base+ti]) for ti in range(len(s['tris'])))
            cnt_r = Counter(int(raw_label[base+ti]) for ti in range(len(s['tris'])))
            for lab in sorted(cnt_s.keys()):
                w.writerow([pi, s['mesh'], s['paint'], lab, fam_prims[lab]['name'], cnt_s[lab], cnt_r.get(lab, 0)])
log('paintmap written')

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

def build_prim(items, mat_idx):
    vert_map = {}; vpos = []; vnrm = []; vuv = []; indices = []
    for (pi, tis) in items:
        s = src_prims[pi]
        flip = s['winding_flipped']
        for ti in tis:
            tri = s['tris'][ti]
            order = (2,1,0) if flip else (0,1,2)
            for oi in order:
                vi = int(tri[oi])
                key = (pi, vi)
                ni = vert_map.get(key)
                if ni is None:
                    ni = len(vpos); vert_map[key] = ni
                    vpos.append(s['pos32'][vi]); vnrm.append(s['out_nrm32'][vi]); vuv.append(s['out_uv32'][vi])
                indices.append(ni)
    vpos_a = np.array(vpos, dtype=np.float32); vnrm_a = np.array(vnrm, dtype=np.float32)
    vuv_a = np.array(vuv, dtype=np.float32); idx_a = np.array(indices, dtype=np.uint32)
    pa = add_accessor(vpos_a.tobytes(), 5126, 'VEC3', len(vpos_a), vpos_a.min(axis=0), vpos_a.max(axis=0))
    na = add_accessor(vnrm_a.tobytes(), 5126, 'VEC3', len(vnrm_a))
    ua = add_accessor(vuv_a.tobytes(), 5126, 'VEC2', len(vuv_a))
    ia = add_accessor(idx_a.tobytes(), 5125, 'SCALAR', len(idx_a))
    return {'attributes': {'POSITION': pa, 'NORMAL': na, 'TEXCOORD_0': ua},
            'indices': ia, 'material': mat_idx, 'mode': 4}, len(idx_a)//3

new_prims = []; total_out = 0
for lab in sorted(fam_groups.keys()):
    pr, nt = build_prim(fam_groups[lab], matkey_to_idx[('fam', lab)])
    new_prims.append(pr); total_out += nt
    log(f'built fam prim {lab} {fam_prims[lab]["name"]} tris={nt} {time.time()-t0:.0f}s')
for (pi, tis) in excl_groups:
    pr, nt = build_prim([(pi, tis)], matkey_to_idx[('excl', pi)])
    new_prims.append(pr); total_out += nt
    log(f'built excl prim src={pi} {src_prims[pi]["mesh"]} tris={nt} {time.time()-t0:.0f}s')
log('total tris', total_out)
assert total_out == 130290

# atlas image as bufferView PNG
atlas_u8 = np.clip(np.round(out_atlas), 0, 255).astype(np.uint8)
del out_atlas
buf = io.BytesIO(); Image.fromarray(atlas_u8, 'RGBA').save(buf, format='PNG')
png_bytes = buf.getvalue()
log('png bytes', len(png_bytes), f'{time.time()-t0:.0f}s')
while len(binbuf) % 4: binbuf.append(0)
img_bv = len(bufferViews)
bufferViews.append({'buffer': 0, 'byteOffset': len(binbuf), 'byteLength': len(png_bytes)})
binbuf.extend(png_bytes)

out_json = {
    'asset': {'version': '2.0', 'generator': 'bestofboth rev1: iter7 geometry + families-colour bake + gated normals + smoothed fampaint regroup'},
    'scene': 0,
    'scenes': [{'nodes': [0]}],
    'nodes': [{'mesh': 0, 'name': 'bestofboth_rev1'}],
    'meshes': [{'primitives': new_prims, 'name': 'bestofboth_rev1'}],
    'materials': materials,
    'textures': [{'source': 0, 'sampler': 0}],
    'images': [{'mimeType': 'image/png', 'bufferView': img_bv}],
    'accessors': accessors,
    'bufferViews': bufferViews,
    'buffers': [{'byteLength': 0}],
}
if 'samplers' in vj and vj['samplers']:
    out_json['samplers'] = [copy.deepcopy(vj['samplers'][0])]
else:
    out_json['textures'] = [{'source': 0}]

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
