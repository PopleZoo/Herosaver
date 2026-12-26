"""Measure rev1 calibrated renders: clasps box (250,450,650,800) on *_clasps.png,
front torso box (220,380,580,760) on *_front.png, 800px renders.
Lum on 0-255 sRGB. Reports both alpha>128 stats and simple RGB-mean stats at
alpha>10 (orchestrator comparability: families clasps ~42/93, torso ~40/91).
Writes reports/render_rev1_report.json"""
import os, json
import numpy as np
from PIL import Image

BASE = os.path.dirname(os.path.abspath(__file__))
RENDERS = os.path.join(BASE, 'renders')
BOXES = {'clasps': (250,450,650,800), 'front': (220,380,580,760)}

def _stats_for_mask(crop, thresh):
    mask = crop[:,:,3] > thresh
    pix = crop[:,:,:3][mask]
    if len(pix)==0:
        return {'mean_lum': None, 'p90_lum': None, 'pixels': 0}
    lum = 0.2126*pix[:,0]+0.7152*pix[:,1]+0.0722*pix[:,2]
    return {'mean_lum': round(float(lum.mean()),2), 'p90_lum': round(float(np.percentile(lum,90)),2),
            'median_lum': round(float(np.median(lum)),2), 'pixels': int(len(lum))}

def stats(path, box):
    im = np.asarray(Image.open(path).convert('RGBA')).astype(np.float64)
    x0,y0,x1,y1 = box
    crop = im[y0:y1, x0:x1]
    out = _stats_for_mask(crop, 128)
    out10 = _stats_for_mask(crop, 10)
    out['alpha10_mean_lum'] = out10['mean_lum']; out['alpha10_p90_lum'] = out10['p90_lum']
    out['alpha10_median_lum'] = out10['median_lum']; out['alpha10_pixels'] = out10['pixels']
    return out

results = {}
for name in sorted(os.listdir(RENDERS)):
    if not name.startswith('rev1_') or not name.endswith('.png'): continue
    if '_clasps.png' in name:
        results[name] = {'box': BOXES['clasps'], **stats(os.path.join(RENDERS,name), BOXES['clasps'])}
    elif '_front.png' in name:
        results[name] = {'box': BOXES['front'], **stats(os.path.join(RENDERS,name), BOXES['front'])}
    else:
        continue
    print(results[name], flush=True)

out = {'note': '800px renders; lum 0-255 sRGB; mean_lum/p90_lum at alpha>128, alpha10_* simple RGB-mean stats at alpha>10; clasps box x250-650 y450-800 on clasps render; torso box x220-580 y380-760 on front render',
       'calibration_target': {'families_clasps': '~-42/93', 'families_torso': '~-40/91'},
       'results': results}
with open(os.path.join(BASE,'reports','render_rev1_report.json'),'w') as f:
    json.dump(out,f,indent=2)
print('wrote reports/render_rev1_report.json')
