"""Measure clasps-box luminance in renders. Box fractions are defined over the
clasps render (chest plate / clasp area, excluding transparent background).
Writes reports/render_report.json and prints stats.
Usage: python measure_renders.py [box_x0 box_y0 box_x1 box_y1]  (fractions, y from top)
"""
import os, sys, json
import numpy as np
from PIL import Image

BASE = os.path.dirname(os.path.abspath(__file__))
box = [float(x) for x in sys.argv[1:5]] if len(sys.argv) >= 5 else [0.30, 0.55, 0.75, 0.95]
RENDERS = os.path.join(BASE, 'renders')

def stats(path):
    im = np.asarray(Image.open(path).convert('RGBA')).astype(np.float64)
    H, W = im.shape[:2]
    x0, y0 = int(box[0]*W), int(box[1]*H)
    x1, y1 = int(box[2]*W), int(box[3]*H)
    crop = im[y0:y1, x0:x1]
    alpha = crop[:, :, 3]
    mask = alpha > 128
    pix = crop[:, :, :3][mask]
    lum = 0.2126*pix[:, 0] + 0.7152*pix[:, 1] + 0.0722*pix[:, 2]
    return {'file': os.path.basename(path), 'box': box, 'box_pixels': int(mask.sum()),
            'mean_lum': round(float(lum.mean()), 2) if len(lum) else None,
            'p90_lum': round(float(np.percentile(lum, 90)), 2) if len(lum) else None,
            'median_lum': round(float(np.median(lum)), 2) if len(lum) else None}

results = {}
for name in sorted(os.listdir(RENDERS)):
    if name.endswith('_clasps.png'):
        results[name] = stats(os.path.join(RENDERS, name))
        print(results[name], flush=True)
out = {'clasps_box_fractions': box, 'note': 'lum on 0-255 sRGB, buffer alpha>128 only (transparent bg excluded)', 'results': results}
with open(os.path.join(BASE, 'reports', 'render_report.json'), 'w') as f:
    json.dump(out, f, indent=2)
print('wrote reports/render_report.json')
