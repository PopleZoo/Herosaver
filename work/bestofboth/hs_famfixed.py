import struct, json, time, re
import numpy as np

def log(*a): print(*a, flush=True)

def load_glb(path):
    d = open(path, 'rb').read()
    clen, _ = struct.unpack('<II', d[12:20])
    j = json.loads(d[20:20+clen])
    off = 20 + clen
    blen, _ = struct.unpack('<II', d[off:off+8])
    return j, d[off+8:off+8+blen]

def acc(j, b, idx):
    a = j['accessors'][idx]; bv = j['bufferViews'][a['bufferView']]
    comp = {5126:'f4',5123:'u2',5125:'u4',5121:'u1'}[a['componentType']]
    n = {'SCALAR':1,'VEC2':2,'VEC3':3,'VEC4':4}[a['type']]
    st = bv.get('byteOffset',0) + a.get('byteOffset',0)
    stride = bv.get('byteStride', 0)
    if stride == 0:
        return np.frombuffer(b, dtype=comp, count=a['count']*n, offset=st).reshape(a['count'], n)
    out = np.empty((a['count'], n), dtype=comp)
    raw = np.frombuffer(b, dtype=np.uint8, offset=st)
    isz = np.dtype(comp).itemsize
    for i in range(a['count']):
        out[i] = np.frombuffer(raw[i*stride:i*stride+isz*n].tobytes(), dtype=comp)
    return out

def closest_on_tri(p, a, b, c):
    ab = b-a; ac = c-a; ap = p-a
    d1 = float(ab @ ap); d2 = float(ac @ ap)
    if d1 <= 0 and d2 <= 0: return float(ap@ap), a.copy(), (1.0,0.0,0.0)
    bp = p-b; d3 = float(ab @ bp); d4 = float(ac @ bp)
    if d3 >= 0 and d4 <= d3: return float(bp@bp), b.copy(), (0.0,1.0,0.0)
    vc = d1*d4 - d3*d2
    if vc <= 0 and d1 >= 0 and d3 <= 0:
        v = d1/(d1-d3) if (d1-d3)!=0 else 0.0
        q = a + v*ab; diff = p-q
        return float(diff@diff), q, (1-v, v, 0.0)
    cp = p-c; d5 = float(ab @ cp); d6 = float(ac @ cp)
    if d6 >= 0 and d5 <= d6: return float(cp@cp), c.copy(), (0.0,0.0,1.0)
    vb = d5*d2 - d1*d6
    if vb <= 0 and d2 >= 0 and d6 <= 0:
        w = d2/(d2-d6) if (d2-d6)!=0 else 0.0
        q = a + w*ac; diff = p-q
        return float(diff@diff), q, (1-w, 0.0, w)
    va = d3*d6 - d5*d4
    if va <= 0 and (d4-d3) >= 0 and (d5-d6) >= 0:
        w = (d4-d3)/((d4-d3)+(d5-d6)) if ((d4-d3)+(d5-d6))!=0 else 0.0
        q = b + w*(c-b); diff = p-q
        return float(diff@diff), q, (0.0, 1-w, w)
    denom = 1.0/(va+vb+vc) if (va+vb+vc)!=0 else 0.0
    v = vb*denom; w = vc*denom
    q = a + ab*v + ac*w; diff = p-q
    return float(diff@diff), q, (1-v-w, v, w)

def base_name(n):
    return re.sub(r'\s*\(\d+\)\s*$', '', n or '').strip()

t0 = time.time()
SRC = r'E:\Saved Heroforge Models\Eloise_Morgan_Bust_families.glb'
REF = r'C:\Users\bailley\Downloads\Eloise_Morgan_Bust_v2_families.glb'
OUT = r'C:\Users\bailley\Downloads\Eloise_Morgan_Bust_families_fixed.glb'
CS = 10.0

# reference (iter7) surface + ear centroids
rj, rb = load_glb(REF)
ref_tris = []; ref_nrms = []
ear_cens = []
for pr in rj['meshes'][0]['primitives']:
    pos = acc(rj, rb, pr['attributes']['POSITION']).astype(np.float64)
    nrm = acc(rj, rb, pr['attributes']['NORMAL']).astype(np.float64)
    idx = acc(rj, rb, pr['indices']).reshape(-1).astype(int) if 'indices' in pr else np.arange(len(pos))
    t = idx.reshape(-1,3)
    ref_tris.append(pos[t]); ref_nrms.append(nrm[t])
    mesh = rj['materials'][pr['material']].get('extras',{}).get('hfMeshName') or ''
    if mesh.startswith('humanEar'):
        ear_cens.append(pos.mean(axis=0))
refP = np.concatenate(ref_tris); refN = np.concatenate(ref_nrms)
ear_cens = np.array(ear_cens)
log('ref tris', len(refP), 'ear centroids', [ [round(float(x),2) for x in c] for c in ear_cens], f'{time.time()-t0:.0f}s')
rcen = refP.mean(axis=1).astype(np.float32)
rcen2 = (rcen.astype(np.float64)**2).sum(axis=1)

j, b = load_glb(SRC)
binbuf = bytearray(b)

# collect families prims' pos/nrm and zone membership per unique position
prim_data = []
uniq_map = {}   # rounded pos -> index
uniq_pos = []
for pi, pr in enumerate(j['meshes'][0]['primitives']):
    pos = acc(j, b, pr['attributes']['POSITION']).astype(np.float64) / CS
    nrm = acc(j, b, pr['attributes']['NORMAL']).astype(np.float64)
    pname = base_name(j['materials'][pr['material']].get('name'))
    prim_data.append((pos, nrm, pname, pr['attributes']['POSITION'], pr['attributes'].get('NORMAL')))
    for p in pos:
        k = tuple(np.round(p,3))
        if k not in uniq_map:
            uniq_map[k] = len(uniq_pos); uniq_pos.append(p)
uniq_pos = np.array(uniq_pos)
log('fam unique verts', len(uniq_pos), f'{time.time()-t0:.0f}s')

# zones per unique vert
plastic_keys = set()
for pi, (pos, nrm, pname, pa, na) in enumerate(prim_data):
    if pname == 'plastic':
        for p in pos: plastic_keys.add(tuple(np.round(p,3)))
def in_zone(p):
    k = tuple(np.round(p,3))
    if k in plastic_keys: return 'plastic'
    if len(ear_cens) and float(np.min(np.linalg.norm(ear_cens - p, axis=1))) < 0.38: return 'ear'
    if p[1] < 0.28: return 'baserim'
    return None
zones = [in_zone(p) for p in uniq_pos]
from collections import Counter
log('zone counts:', Counter(zones))

# project zone verts onto ref surface; feather by distance
new_pos = uniq_pos.copy()
new_nrm = {}  # uniq idx -> transferred normal (gated later per prim copy vs its own orig normal)
proj_dist = np.full(len(uniq_pos), 1e9)
proj_nrm = np.zeros_like(uniq_pos)
zone_idx = [i for i,z in enumerate(zones) if z]
log('zone verts to project:', len(zone_idx))
CH = 256
for s in range(0, len(zone_idx), CH):
    chunk = zone_idx[s:s+CH]
    q = uniq_pos[chunk].astype(np.float64)
    q32 = q.astype(np.float32)
    d2 = (q32.astype(np.float64)**2).sum(axis=1)[:,None] + rcen2[None,:] - 2.0*(q32.astype(np.float64) @ rcen.T.astype(np.float64))
    topk = np.argpartition(d2, 6, axis=1)[:, :6]
    for ri, ui in enumerate(chunk):
        p = q[ri]
        bd = 1e18; bq = None; bw = None; bt = -1
        for ti in topk[ri]:
            dd, qq, w = closest_on_tri(p, refP[ti,0], refP[ti,1], refP[ti,2])
            if dd < bd: bd, bq, bw, bt = dd, qq, w, int(ti)
        dist = float(np.sqrt(bd))
        proj_dist[ui] = dist
        # feather: full <=0.015, taper to 0 at 0.045
        if dist <= 0.015: wgt = 1.0
        elif dist >= 0.045: wgt = 0.0
        else: wgt = 1.0 - (dist-0.015)/0.03
        new_pos[ui] = (1-wgt)*p + wgt*bq
        tn = np.array(bw) @ refN[bt]
        ln = np.linalg.norm(tn)
        proj_nrm[ui] = tn/ln if ln>0 else tn
    if (s//CH) % 20 == 0: log(f'project {s}/{len(zone_idx)} {time.time()-t0:.0f}s')
moved = np.linalg.norm(new_pos-uniq_pos, axis=1)
for zn in ('ear','plastic','baserim'):
    idxs = [i for i,z in enumerate(zones) if z==zn]
    if idxs:
        md = moved[idxs]
        log(f'zone {zn}: n={len(idxs)} move median={np.median(md):.4f} p90={np.percentile(md,90):.4f} max={md.max():.4f} surfDist median={np.median(proj_dist[idxs]):.4f}')

# patch POSITION + NORMAL accessors per prim (only verts whose unique idx changed)
patched_pos = 0; patched_nrm = 0
COS45 = 0.7071068
for pi, (pos, nrm, pname, pa, na) in enumerate(prim_data):
    keys = [tuple(np.round(p,3)) for p in pos]
    uidx = [uniq_map[k] for k in keys]
    if not any(moved[u] > 0 for u in uidx):
        continue
    newp = new_pos[uidx] * CS
    a = j['accessors'][pa]; bv = j['bufferViews'][a['bufferView']]
    stride = bv.get('byteStride', 12)
    base = bv.get('byteOffset',0) + a.get('byteOffset',0)
    raw = newp.astype('<f4').tobytes()
    if stride == 12:
        binbuf[base:base+len(raw)] = raw
    else:
        arr = newp.astype('<f4')
        for vi in range(len(arr)):
            struct.pack_into('<fff', binbuf, base+vi*stride, float(arr[vi,0]), float(arr[vi,1]), float(arr[vi,2]))
    patched_pos += len(pos)
    # normals: gated authored transfer only at moved verts
    if na is not None:
        orig = nrm.copy()
        ol = np.linalg.norm(orig, axis=1, keepdims=True); ol[ol==0]=1; orig_n = orig/ol
        tn = proj_nrm[uidx]
        tl = np.linalg.norm(tn, axis=1, keepdims=True); tl[tl==0]=1; tn = tn/tl
        d = (orig_n*tn).sum(axis=1)
        use = (d >= COS45) & (moved[uidx] > 0)
        if use.any():
            newn = orig.copy(); newn[use] = tn[use]
            aa = j['accessors'][na]; bvv = j['bufferViews'][aa['bufferView']]
            stride2 = bvv.get('byteStride', 12)
            base2 = bvv.get('byteOffset',0) + aa.get('byteOffset',0)
            raw2 = newn.astype('<f4').tobytes()
            if stride2 == 12:
                binbuf[base2:base2+len(raw2)] = raw2
            else:
                arr2 = newn.astype('<f4')
                for vi in range(len(arr2)):
                    struct.pack_into('<fff', binbuf, base2+vi*stride2, float(arr2[vi,0]), float(arr2[vi,1]), float(arr2[vi,2]))
            patched_nrm += int(use.sum())
log(f'patched pos copies={patched_pos} nrm copies={patched_nrm} {time.time()-t0:.0f}s')

json_bytes = json.dumps(j, separators=(',',':')).encode('utf-8')
json_bytes += b' ' * ((4-len(json_bytes)%4)%4)
bin_padded = bytes(binbuf) + b'\x00'*((4-len(binbuf)%4)%4)
total = 12+8+len(json_bytes)+8+len(bin_padded)
with open(OUT,'wb') as f:
    f.write(struct.pack('<III',0x46546C67,2,total))
    f.write(struct.pack('<II',len(json_bytes),0x4E4F534A)); f.write(json_bytes)
    f.write(struct.pack('<II',len(bin_padded),0x004E4942)); f.write(bin_padded)
log('wrote', OUT, total, f'{time.time()-t0:.0f}s')
