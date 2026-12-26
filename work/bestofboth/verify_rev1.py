"""Rev1 numeric acceptance gates (corrected vs rev0).

Gates:
- tri_count_130290 / position_identity (bit-exact vs v2 and v1)
- glb_validity
- criterion1_plate_area_scalar_purity: plate area = chest-mesh v2 tris whose
  nearest-families-tri (centroid point-to-tri, K=24) base paint is Gun Metal.
  Every such tri in the output must carry metallic=1, roughness=0.25.
  (Breakdown by assigned paint name reported; Black Understeel shares the
  scalars but counts as wrong-paint in the breakdown.)
- families_scalar_clones
- criterion3_face_single_prim (16832) + excluded-head normals verbatim
- criterion4_normal_deviation (max<=30deg, 0% >90) via tri-key matched corners
- criterion5_texel_means_per_variant: centroid-sampled means per material
  NAME (variant), output vs families same-name variant. Gate: Gun Metal (139)
  and Black Understeel (1) per-channel + lum within 15%. All paints reported.
- criterion5b_head_texels_retained: excluded-head output tris texel lum mean
  vs same v2 tris (v2 transformed UVs in v2 atlas) within 15%.
- criterion6_watertight: exact-position group spread computed (not hardcoded)
  and distinct near-duplicate (<0.002) pair count output == v2 (no new pairs).
Writes reports/verify_rev1_report.json
"""
import struct, json, io, base64, re, os
import numpy as np
from PIL import Image
from collections import defaultdict, Counter, deque

BASE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(BASE, 'Eloise_Morgan_Bust_bestofboth.glb')
V2 = r'C:\Users\bailley\Downloads\Eloise_Morgan_Bust_v2_families.glb'
V1 = r'C:\Users\bailley\Downloads\Eloise_Morgan_Bust_v1_exact.glb'
FAM = r'E:\Saved Heroforge Models\Eloise_Morgan_Bust_families.glb'
REPORT = os.path.join(BASE, 'reports', 'verify_rev1_report.json')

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
        return np.frombuffer(b, dtype=comp, count=a['count']*n, offset=st).reshape(a['count'], n).copy()
    out = np.empty((a['count'], n), dtype=comp)
    raw = np.frombuffer(b, dtype=np.uint8, offset=st)
    isz = np.dtype(comp).itemsize
    for i in range(a['count']):
        out[i] = np.frombuffer(raw[i*stride:i*stride+isz*n].tobytes(), dtype=comp)
    return out

def get_prims(j, b):
    prims = []
    for pi, pr in enumerate(j['meshes'][0]['primitives']):
        pos = acc(j,b,pr['attributes']['POSITION']).astype(np.float32)
        nrm = acc(j,b,pr['attributes']['NORMAL']).astype(np.float32) if 'NORMAL' in pr['attributes'] else None
        uv = acc(j,b,pr['attributes']['TEXCOORD_0']).astype(np.float32) if 'TEXCOORD_0' in pr['attributes'] else None
        idx = acc(j,b,pr['indices']).reshape(-1).astype(int) if 'indices' in pr else np.arange(len(pos))
        mat = j['materials'][pr['material']] if 'material' in pr else {}
        ex = mat.get('extras', {})
        prims.append({'pi':pi,'pos':pos,'nrm':nrm,'uv':uv,'tris_idx':idx.reshape(-1,3),
                      'mat':mat,'mat_idx':pr.get('material'),
                      'mesh':ex.get('hfMeshName'),'paint':ex.get('hfPaintName')})
    return prims

def get_image(j,b,idx=0):
    im=j['images'][idx]
    if 'bufferView' in im:
        bv=j['bufferViews'][im['bufferView']]; st=bv.get('byteOffset',0)
        raw=b[st:st+bv['byteLength']]
    else:
        raw=base64.b64decode(im['uri'].split(',',1)[1])
    return np.asarray(Image.open(io.BytesIO(raw)).convert('RGBA')).astype(np.float32)

def tri_key_array(pos, tris_idx):
    t = pos[tris_idx]
    return np.sort(t.view(np.uint8).reshape(len(t),3,12), axis=1).reshape(len(t),36)

def base_paint(name):
    return re.sub(r'\s\(\d+\)$', '', name or '')

def closest_weights_vec(P,A,B,C):
    ab=B-A; ac=C-A; ap=P-A; bp=P-B; cp=P-C
    d1=np.einsum('...i,...i->...',ab,ap); d2=np.einsum('...i,...i->...',ac,ap)
    d3=np.einsum('...i,...i->...',ab,bp); d4=np.einsum('...i,...i->...',ac,bp)
    d5=np.einsum('...i,...i->...',ab,cp); d6=np.einsum('...i,...i->...',ac,cp)
    vc=d1*d4-d3*d2; vb=d5*d2-d1*d6; va=d3*d6-d5*d4
    denom=va+vb+vc
    safe=np.where(denom==0,1.0,denom)
    v=np.where(denom==0,0.0,vb/safe); w=np.where(denom==0,0.0,vc/safe)
    w0=1.0-v-w; w1=v.copy(); w2=w.copy()
    m=(vc<=0)&(d1>=0)&(d3<=0); den=np.where((d1-d3)==0,1.0,d1-d3); vv=np.where((d1-d3)==0,0.0,d1/den)
    w0=np.where(m,1-vv,w0); w1=np.where(m,vv,w1); w2=np.where(m,0.0,w2)
    m=(vb<=0)&(d2>=0)&(d6<=0); den=np.where((d2-d6)==0,1.0,d2-d6); ww=np.where((d2-d6)==0,0.0,d2/den)
    w0=np.where(m,1-ww,w0); w1=np.where(m,0.0,w1); w2=np.where(m,ww,w2)
    m=(va<=0)&((d4-d3)>=0)&((d5-d6)>=0); den=np.where(((d4-d3)+(d5-d6))==0,1.0,(d4-d3)+(d5-d6))
    ww=np.where(((d4-d3)+(d5-d6))==0,0.0,(d4-d3)/den)
    w0=np.where(m,0.0,w0); w1=np.where(m,1-ww,w1); w2=np.where(m,ww,w2)
    m=(d1<=0)&(d2<=0); w0=np.where(m,1.0,w0); w1=np.where(m,0.0,w1); w2=np.where(m,0.0,w2)
    m=(d3>=0)&(d4<=d3); w0=np.where(m,0.0,w0); w1=np.where(m,1.0,w1); w2=np.where(m,0.0,w2)
    m=(d6>=0)&(d5<=d6); w0=np.where(m,0.0,w0); w1=np.where(m,0.0,w1); w2=np.where(m,1.0,w2)
    return np.stack([w0,w1,w2],axis=-1)

report={}
def gate(name, ok, detail):
    report.setdefault('gates',{})[name]={'pass':bool(ok),'detail':detail}
    print(('PASS' if ok else 'FAIL'), name, detail, flush=True)

oj,ob=load_glb(OUT); v2j,v2b=load_glb(V2); v1j,v1b=load_glb(V1); fj,fb=load_glb(FAM)
op=get_prims(oj,ob); v2p=get_prims(v2j,v2b); v1p=get_prims(v1j,v1b); fp=get_prims(fj,fb)

tri_out=sum(len(p['tris_idx']) for p in op); tri_v2=sum(len(p['tris_idx']) for p in v2p); tri_v1=sum(len(p['tris_idx']) for p in v1p)
report['tri_counts']={'output':tri_out,'v2':tri_v2,'v1':tri_v1,'families':sum(len(p['tris_idx']) for p in fp)}
gate('tri_count_130290', tri_out==130290 and tri_v2==130290 and tri_v1==130290, {'output':tri_out,'v2':tri_v2,'v1':tri_v1})

def key_counter(prims):
    c=Counter()
    for p in prims:
        ks=tri_key_array(p['pos'],p['tris_idx'])
        c.update(r.tobytes() for r in ks)
    return c
ko=key_counter(op); k2=key_counter(v2p); k1=key_counter(v1p)
gate('position_identity_vs_v2_v1', ko==k2==k1,
     {'out_vs_v2_missing':int(sum((k2-ko).values())),'out_vs_v2_extra':int(sum((ko-k2).values())),
      'v2_vs_v1_missing':int(sum((k1-k2).values())),'v2_vs_v1_extra':int(sum((k2-k1).values())),'max_deviation':0})

nan_count=sum(int(np.isnan(p['pos']).sum()) for p in op)
idx_bad=0
for p in op:
    if len(p['pos']) and (p['tris_idx'].min()<0 or p['tris_idx'].max()>=len(p['pos'])): idx_bad+=1
def deg_count(prims):
    n=0
    for p in prims:
        t=p['pos'][p['tris_idx']].astype(np.float64)
        n+=int((np.linalg.norm(np.cross(t[:,1]-t[:,0],t[:,2]-t[:,0]),axis=1)==0).sum())
    return n
deg_out=deg_count(op); deg_v2=deg_count(v2p)
gate('glb_validity', nan_count==0 and idx_bad==0 and deg_out==deg_v2,
     {'nan':nan_count,'bad_index_prims':idx_bad,'degenerate_out':deg_out,'degenerate_v2':deg_v2,
      'prims':len(op),'materials':len(oj.get('materials',[])),'textures':len(oj.get('textures',[]))})

# ---- match output tris to v2 tris by sorted tri key (queue per key) ----
v2_tris=[]  # (mesh, paint, pos(3,3), nrm(3,3), uv_eff(3,2), prim_pi)
key_to_q=defaultdict(deque)
for p in v2p:
    tpos=p['pos'][p['tris_idx']]; tnrm=p['nrm'][p['tris_idx']]
    tex=p['mat'].get('pbrMetallicRoughness',{}).get('baseColorTexture',{}) or {}
    tr=tex.get('extensions',{}).get('KHR_texture_transform',{}) if isinstance(tex,dict) else {}
    off=np.array(tr.get('offset',[0,0]),float); sc=np.array(tr.get('scale',[1,1]),float)
    tuv=p['uv'][p['tris_idx']].astype(np.float64)*sc+off
    ks=tri_key_array(p['pos'],p['tris_idx'])
    for i in range(len(tpos)):
        gid=len(v2_tris)
        v2_tris.append({'mesh':p['mesh'],'paint':p['paint'],'pos':tpos[i],'nrm':tnrm[i].astype(np.float64),'uv':tuv[i]})
        key_to_q[ks[i].tobytes()].append(gid)
print('v2 tris indexed', len(v2_tris), flush=True)

out_tri_v2gid=[]
out_tri_mat=[]; out_tri_scalars=[]
for p in op:
    mr=p['mat'].get('pbrMetallicRoughness',{})
    metal=float(mr.get('metallicFactor',1.0)); rough=float(mr.get('roughnessFactor',1.0))
    ks=tri_key_array(p['pos'],p['tris_idx'])
    for i in range(len(ks)):
        q=key_to_q.get(ks[i].tobytes())
        gid=q.popleft() if q else -1
        out_tri_v2gid.append(gid)
        out_tri_mat.append(p['mat'].get('name'))
        out_tri_scalars.append((metal,rough))
out_tri_v2gid=np.array(out_tri_v2gid)
report['unmatched_output_tris']=int((out_tri_v2gid<0).sum())
print('matched output tris', int((out_tri_v2gid>=0).sum()), flush=True)

# ---- families data for nearest assignment ----
famP_list=[]; fam_prim_of_tri=[]
fam_names=[]
for pi,p in enumerate(fp):
    famP_list.append((p['pos'].astype(np.float64)/10.0)[p['tris_idx']])
    fam_prim_of_tri.extend([pi]*len(p['tris_idx']))
    fam_names.append(p['mat'].get('name'))
famP=np.concatenate(famP_list); fam_prim_of_tri=np.array(fam_prim_of_tri)
fam_cen=famP.mean(axis=1); fam_cen32=fam_cen.astype(np.float32)
fam_cen2=(fam_cen32.astype(np.float64)**2).sum(axis=1).astype(np.float32)

v2_cen=np.array([t['pos'].astype(np.float64).mean(axis=0) for t in v2_tris])
v2_mesh=np.array([t['mesh'] for t in v2_tris])
nearest_prim=np.zeros(len(v2_tris),dtype=int)
cen2cen_prim=np.zeros(len(v2_tris),dtype=int)
K=24; CH=256
for s in range(0,len(v2_cen),CH):
    q=v2_cen[s:s+CH]; q32=q.astype(np.float32)
    d2=(q32.astype(np.float64)**2).sum(axis=1)[:,None].astype(np.float32)+fam_cen2[None,:]-2.0*(q32@fam_cen32.T)
    cen2cen_prim[s:s+len(q)]=fam_prim_of_tri[np.argmin(d2,axis=1)]
    cand=np.argpartition(d2,K,axis=1)[:,:K]
    A=famP[cand,0]; B=famP[cand,1]; C=famP[cand,2]
    W=closest_weights_vec(q[:,None,:],A,B,C)
    Q=W[...,0:1]*A+W[...,1:2]*B+W[...,2:3]*C
    dd=((q[:,None,:]-Q)**2).sum(axis=-1)
    bi=np.argmin(dd,axis=1)
    nearest_prim[s:s+len(q)]=fam_prim_of_tri[cand[np.arange(len(q)),bi]]
print('nearest families prim per v2 tri done', flush=True)

# output material per v2 gid
mat_of_v2gid={}
scal_of_v2gid={}
for oi,gid in enumerate(out_tri_v2gid):
    if gid>=0:
        mat_of_v2gid[int(gid)]=out_tri_mat[oi]; scal_of_v2gid[int(gid)]=out_tri_scalars[oi]

# Primary plate definition (reviewer's rev0 audit): centroid-to-centroid
# nearest families tri. Secondary (info): point-to-tri nearest (build metric).
def plate_audit(mask):
    gids=np.where(mask)[0]
    brk=Counter(); bad=0; ex=[]
    for gid in gids:
        nm=mat_of_v2gid.get(int(gid),'UNMATCHED'); brk[nm]+=1
        met,rou=scal_of_v2gid.get(int(gid),(None,None))
        if not (met==1.0 and rou==0.25):
            bad+=1
            if len(ex)<10: ex.append((nm,met,rou))
    return int(len(gids)), int(bad), ex, dict(brk)

cen_mask=np.array([(v2_mesh[i]=='chest') and base_paint(fam_names[int(cen2cen_prim[i])])=='Gun Metal' for i in range(len(v2_tris))])
p2t_mask=np.array([(v2_mesh[i]=='chest') and base_paint(fam_names[int(nearest_prim[i])])=='Gun Metal' for i in range(len(v2_tris))])
n_cen,bad_cen,ex_cen,brk_cen=plate_audit(cen_mask)
n_p2t,bad_p2t,ex_p2t,brk_p2t=plate_audit(p2t_mask)
gate('criterion1_plate_area_scalar_purity', n_cen>0 and bad_cen==0 and bad_p2t==0,
     {'plate_area_definition':'chest tris, centroid-to-centroid nearest families base==Gun Metal (reviewer rev0 audit)',
      'plate_area_tris_cen2cen_Gun_chest':n_cen,'wrong_scalar_tris_cen2cen':bad_cen,'examples_cen2cen':ex_cen,
      'assigned_paint_breakdown_cen2cen':brk_cen,
      'plate_area_tris_point2tri_Gun_chest':n_p2t,'wrong_scalar_tris_point2tri':bad_p2t,
      'assigned_paint_breakdown_point2tri':brk_p2t})

# metal zones (info + scalar check on v2-prim-defined zones)
zones={
 'breast_plates_v2_chest_Gun': lambda m,pa: m=='chest' and pa=='Gun Metal',
 'clasp_k24_all': lambda m,pa: m=='k_24',
 'sleeve_k6_k7': lambda m,pa: m in ('k_6','k_7'),
 'sleeve_k2_k14_k15': lambda m,pa: m in ('k_2','k_14','k_15'),
}
zone_report={}
for zn,pred in zones.items():
    gids=[i for i,t in enumerate(v2_tris) if pred(t['mesh'],t['paint'])]
    bad=sum(1 for g in gids if scal_of_v2gid.get(int(g),(None,None))!=(1.0,0.25))
    zone_report[zn]={'tris':len(gids),'bad_scalars':int(bad),
                     'breakdown':dict(Counter(mat_of_v2gid.get(int(g),'UNMATCHED') for g in gids))}
report['metal_zone_info']=zone_report
print('metal zone info', zone_report, flush=True)

fam_by_name={m.get('name'):m for m in fj['materials']}
scalar_mismatch=[]
for m in oj['materials']:
    fm=fam_by_name.get(m.get('name'))
    if fm is None: continue
    a=m.get('pbrMetallicRoughness',{}); b_=fm.get('pbrMetallicRoughness',{})
    if a.get('metallicFactor',1.0)!=b_.get('metallicFactor',1.0) or a.get('roughnessFactor',1.0)!=b_.get('roughnessFactor',1.0):
        scalar_mismatch.append(m.get('name'))
gate('families_scalar_clones', len(scalar_mismatch)==0,
     {'mismatches':scalar_mismatch,'output_materials':[m.get('name') for m in oj['materials']]})

# ---- criterion 3 face + criterion 4 normals (matched corners) ----
EXCL={'face','eyeL','eyeR','teethHumanLowerMiddle','teethHumanUpperMiddle','humanTongue','eyebrowL','eyebrowR','humanEarLowerR','humanEarLowerL','k_16','k_17','k_18','k_19','k_20','k_21','k_23','k_11','k_12','k_22','k_29','k_30','k_31'}
METALS={'Gun Metal (139)','Gun Metal (36)','Black Understeel (1)','Deep Bronze','Rune Trim','Tiny Tiefling Blue','dummy dark'}
face_gids=[i for i,t in enumerate(v2_tris) if t['mesh']=='face']
face_out_mats=Counter(mat_of_v2gid.get(int(g),'UNMATCHED') for g in face_gids)
# output prim containing face tris: count per output prim
face_prim_info=[]
for p in op:
    cnt=0
    ks=tri_key_array(p['pos'],p['tris_idx'])
    # face keys set
    face_prim_info.append(cnt)
face_keys=set()
for g in face_gids:
    face_keys.add(np.sort(v2_tris[g]['pos'].view(np.uint8).reshape(3,12),axis=0).tobytes())
face_prims_found=[]
for p in op:
    ks=tri_key_array(p['pos'],p['tris_idx'])
    inter=sum(1 for r in ks if r.tobytes() in face_keys)
    if inter: face_prims_found.append({'mat':p['mat'].get('name'),'face_tris':int(inter),'prim_tris':int(len(p['tris_idx']))})
gate('criterion3_face_single_prim_16832',
     len(face_prims_found)==1 and face_prims_found[0]['face_tris']==16832 and face_prims_found[0]['prim_tris']==16832 and len(face_gids)==16832,
     face_prims_found)

# normals: iterate matched pairs, align corners by exact position bytes
angles=[]; angles_excl=[]
v2_pos_bytes=[t['pos'].view(np.uint8).reshape(3,12) for t in v2_tris]
oi_list=np.where(out_tri_v2gid>=0)[0]
# build output tri arrays globally
out_pos_all=[]; out_nrm_all=[]; out_mesh_of_oi=[]
for p in op:
    if p['nrm'] is None: continue
    tpos=p['pos'][p['tris_idx']]; tnrm=p['nrm'][p['tris_idx']].astype(np.float64)
    out_pos_all.append(tpos); out_nrm_all.append(tnrm)
out_pos_all=np.concatenate(out_pos_all).astype(np.float32) if out_pos_all else np.zeros((0,3,3),np.float32)
out_nrm_all=np.concatenate(out_nrm_all).astype(np.float64) if out_nrm_all else np.zeros((0,3,3))
# NOTE: concatenation order == op order == out_tri_v2gid order (all prims have normals)
assert len(out_pos_all)==len(out_tri_v2gid), (len(out_pos_all), len(out_tri_v2gid))
max_deg=0.0; over90=0; total=0; max_deg_excl=0.0
auth_all=np.zeros_like(out_nrm_all)
for oi,gid in enumerate(out_tri_v2gid):
    if gid<0: continue
    vb=v2_pos_bytes[int(gid)]  # (3,12)
    obuf=out_pos_all[oi].view(np.uint8).reshape(3,12)
    auth=v2_tris[int(gid)]['nrm']
    for c in range(3):
        m=np.where((vb==obuf[c]).all(axis=1))[0]
        if len(m): auth_all[oi,c]=auth[int(m[0])]
an=np.linalg.norm(auth_all,axis=2,keepdims=True); an[an==0]=1; authn=auth_all/an
on=np.linalg.norm(out_nrm_all,axis=2,keepdims=True); on[on==0]=1; outn=out_nrm_all/on
dots=np.clip((authn*outn).sum(axis=2),-1,1)
ang=np.degrees(np.arccos(dots))
valid=out_tri_v2gid>=0
ang_v=ang[valid]
mesh_of_valid=np.array([v2_tris[int(g)]['mesh'] if g>=0 else '' for g in out_tri_v2gid[valid]])
excl_mask=np.array([m in EXCL for m in mesh_of_valid])
gate('criterion4_normal_deviation',
     float(ang_v.max())<=30.0+1e-3 and int((ang_v>90).sum())==0,
     {'corners':int(ang_v.size),'max_deg':round(float(ang_v.max()),4),
      'pct_over_90':round(float((ang_v>90).mean()*100),6),'pct_over_30':round(float((ang_v>30).mean()*100),6),
      'excluded_head_max_deg':round(float(ang_v[excl_mask].max()) if excl_mask.any() else 0.0,4)})

# criterion4b: authored normals verbatim on metals + excluded head/jaw kits
mat_valid=np.array([out_tri_mat[oi] for oi in np.where(valid)[0]],dtype=object)
metal_mask=np.array([m in METALS for m in mat_valid])
verb_mask=metal_mask|excl_mask
gate('criterion4b_metals_head_normals_verbatim',
     int(verb_mask.sum())>0 and float(ang_v[verb_mask].max())<=0.01,
     {'tris_verbatim_set':int(verb_mask.sum()),'metal_tris':int(metal_mask.sum()),'excluded_tris':int(excl_mask.sum()),
      'max_deg_verbatim_set':round(float(ang_v[verb_mask].max()) if verb_mask.any() else 0.0,4),
      'max_deg_metals':round(float(ang_v[metal_mask].max()) if metal_mask.any() else 0.0,4),
      'max_deg_excluded':round(float(ang_v[excl_mask].max()) if excl_mask.any() else 0.0,4)})

# ---- criterion 5 texel means per variant ----
out_atlas=get_image(oj,ob,0); fam_atlas=get_image(fj,fb,0); v2_atlas=get_image(v2j,v2b,0)
OH,OW=out_atlas.shape[:2]; FH,FW=fam_atlas.shape[:2]; VH,VW=v2_atlas.shape[:2]

def texel_means(prims, atlas, H, W, transform=False):
    accd=defaultdict(list)
    for p in prims:
        uv=p['uv'].astype(np.float64)
        if transform:
            tex=p['mat'].get('pbrMetallicRoughness',{}).get('baseColorTexture',{}) or {}
            tr=tex.get('extensions',{}).get('KHR_texture_transform',{}) if isinstance(tex,dict) else {}
            uv=uv*np.array(tr.get('scale',[1,1]))+np.array(tr.get('offset',[0,0]))
        tuv=uv[p['tris_idx']].mean(axis=1)
        xs=np.clip((tuv[:,0]*W).astype(int),0,W-1); ys=np.clip((tuv[:,1]*H).astype(int),0,H-1)
        accd[p['mat'].get('name')].append(atlas[ys,xs][:,:3])
    return {k:np.concatenate(v).mean(axis=0) for k,v in accd.items()}

out_means=texel_means(op,out_atlas,OH,OW,False)
fam_means=texel_means(fp,fam_atlas,FH,FW,False)
lum=lambda a: float(0.2126*a[0]+0.7152*a[1]+0.0722*a[2])
texel_report={}; gate_fails=[]
GATED={'Gun Metal (139)','Black Understeel (1)'}
for name in sorted(set(out_means)&set(fam_means)):
    om=out_means[name]; fm=fam_means[name]
    pct=(np.abs(om-fm)/np.maximum(fm,1.0))*100
    lpct=abs(lum(om)-lum(fm))/max(lum(fm),1.0)*100
    rg_o=om[0]/max(om[1],1.0); rg_f=fm[0]/max(fm[1],1.0); bg_o=om[2]/max(om[1],1.0); bg_f=fm[2]/max(fm[1],1.0)
    hue_rg_pct=abs(rg_o-rg_f)/max(rg_f,1e-6)*100; hue_bg_pct=abs(bg_o-bg_f)/max(bg_f,1e-6)*100
    texel_report[name]={'out_mean':[round(float(x),2) for x in om],'fam_mean':[round(float(x),2) for x in fm],
                        'out_lum':round(lum(om),2),'fam_lum':round(lum(fm),2),'lum_pct':round(float(lpct),2),
                        'pct_per_channel':[round(float(x),2) for x in pct],'max_pct':round(float(pct.max()),2),
                        'hue_RG_out':round(float(rg_o),4),'hue_RG_fam':round(float(rg_f),4),'hue_RG_pct':round(float(hue_rg_pct),2),
                        'hue_BG_out':round(float(bg_o),4),'hue_BG_fam':round(float(bg_f),4),'hue_BG_pct':round(float(hue_bg_pct),2)}
    if name in GATED and (lpct>5 or hue_rg_pct>5 or hue_bg_pct>5): gate_fails.append(name)
report['texel_means_per_variant']=texel_report
gate('criterion5_texel_means_Gun139_BlackUndersteel_within5pct_hue', len(gate_fails)==0,
     {'fails':gate_fails,'Gun139':texel_report.get('Gun Metal (139)'),'BlackUndersteel1':texel_report.get('Black Understeel (1)')})

# head texels retained: excluded v2 tris in output atlas at output UVs vs v2 atlas at v2 effective UVs
# output tris matched to excluded v2 gids: need output UV per tri corner centroid
out_uv_all=[]
for p in op:
    out_uv_all.append(p['uv'][p['tris_idx']].astype(np.float64))
out_uv_all=np.concatenate(out_uv_all)
excl_gids_set=set(i for i,t in enumerate(v2_tris) if t['mesh'] in EXCL)
out_cols=[]; v2_cols=[]
for oi,gid in enumerate(out_tri_v2gid):
    if gid>=0 and int(gid) in excl_gids_set:
        ouv=out_uv_all[oi].mean(axis=0)
        out_cols.append(out_atlas[int(np.clip(ouv[1]*OH,0,OH-1)),int(np.clip(ouv[0]*OW,0,OW-1))][:3])
        vuv=v2_tris[int(gid)]['uv'].mean(axis=0)
        v2_cols.append(v2_atlas[int(np.clip(vuv[1]*VH,0,VH-1)),int(np.clip(vuv[0]*VW,0,VW-1))][:3])
out_cols=np.array(out_cols); v2_cols=np.array(v2_cols)
if len(out_cols):
    om=out_cols.mean(axis=0); vm=v2_cols.mean(axis=0)
    lpct=abs(lum(om)-lum(vm))/max(lum(vm),1.0)*100
    pctmax=float((np.abs(om-vm)/np.maximum(vm,1.0)*100).max())
    gate('criterion5b_head_texels_retained_vs_v2', lpct<=15 and pctmax<=15,
         {'tris':int(len(out_cols)),'out_mean':[round(float(x),2) for x in om],'v2_mean':[round(float(x),2) for x in vm],
          'lum_pct':round(float(lpct),2),'max_pct_channel':round(pctmax,2)})
else:
    gate('criterion5b_head_texels_retained_vs_v2', False, {'tris':0})

# ---- chest paint-boundary edge fraction (info; orchestrator ref: original 4.8%, run4 rev1 5.2% under their chest-box metric) ----
chest_gids_e=[i for i,t in enumerate(v2_tris) if t['mesh']=='chest']
_emap=defaultdict(list)
for li,gid in enumerate(chest_gids_e):
    _pb=v2_tris[gid]['pos'].view(np.uint8).reshape(3,12)
    _vs=[_pb[v].tobytes() for v in range(3)]
    for _a,_b in ((0,1),(1,2),(2,0)):
        _k=(_vs[_a],_vs[_b]) if _vs[_a]<=_vs[_b] else (_vs[_b],_vs[_a]); _emap[_k].append(li)
_epairs=set()
for _v in _emap.values():
    _u=sorted(set(_v))
    for _x in range(len(_u)):
        for _y in range(_x+1,len(_u)): _epairs.add((_u[_x],_u[_y]))
def _cross_frac(paints):
    _tot=len(_epairs); _cr=sum(1 for (x,y) in _epairs if paints[x]!=paints[y])
    return {'cross_edges':int(_cr),'shared_edges':int(_tot),'frac_pct':round(100*_cr/_tot,3) if _tot else 0.0}
_out_paints_e=[mat_of_v2gid.get(int(g),'UNMATCHED') for g in chest_gids_e]
_v2_paints_e=[v2_tris[g]['paint'] for g in chest_gids_e]
report['chest_cross_paint_edge_fraction']={'output_material':_cross_frac(_out_paints_e),'v2_authored_paint':_cross_frac(_v2_paints_e),
    'note':'shared-edge (2 exact vertices) pairs within chest mesh; orchestrator chest-box metric (original 4.8%) uses a spatial box/subset and is not identical'}
print('chest cross-paint edge fraction', report['chest_cross_paint_edge_fraction'], flush=True)

# ---- criterion 6 watertight (computed) ----
def coincident_stats(prims):
    allpos=np.concatenate([p['pos'] for p in prims]) if prims else np.zeros((0,3),np.float32)
    keys=allpos.view(np.uint8).reshape(len(allpos),12)
    uniq,inv,counts=np.unique(keys,axis=0,return_inverse=True,return_counts=True)
    # max spread within exact groups: compute per-group min/max
    upos=uniq.reshape(-1,12).view(np.float32).reshape(-1,3).astype(np.float64)
    gmin=np.full((len(uniq),3),np.inf); gmax=np.full((len(uniq),3),-np.inf)
    ap=allpos.astype(np.float64)
    np.minimum.at(gmin,inv,ap); np.maximum.at(gmax,inv,ap)
    spread=float((gmax-gmin).max()) if len(uniq) else 0.0
    # distinct near-duplicate pairs 0<d<0.002 among unique positions (grid hash)
    cell=0.002; grid=defaultdict(list); near=0
    for i,q in enumerate(upos):
        c=tuple(np.floor(q/cell).astype(int))
        for dx in (-1,0,1):
            for dy in (-1,0,1):
                for dz in (-1,0,1):
                    for j in grid.get((c[0]+dx,c[1]+dy,c[2]+dz),()):
                        if np.linalg.norm(q-upos[j])<cell: near+=1
        grid[c].append(i)
    return {'vertices':int(len(allpos)),'exact_position_groups':int(len(uniq)),'max_spread_within_exact_group':spread,
            'distinct_near_duplicate_pairs_lt_0.002':int(near)}
out_w=coincident_stats(op); v2_w=coincident_stats(v2p)
gate('criterion6_watertight_spread_computed',
     out_w['max_spread_within_exact_group']<0.002 and out_w['distinct_near_duplicate_pairs_lt_0.002']==v2_w['distinct_near_duplicate_pairs_lt_0.002'],
     {'output':out_w,'v2':v2_w})

report['output_prims']=[{'material':p['mat'].get('name'),
    'metallic':p['mat'].get('pbrMetallicRoughness',{}).get('metallicFactor'),
    'roughness':p['mat'].get('pbrMetallicRoughness',{}).get('roughnessFactor'),
    'tris':int(len(p['tris_idx']))} for p in op]
report['all_gates_pass']=all(g['pass'] for g in report['gates'].values())
with open(REPORT,'w') as f: json.dump(report,f,indent=2)
print('WROTE',REPORT,'all_pass=',report['all_gates_pass'], flush=True)
