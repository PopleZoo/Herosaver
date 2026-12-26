"""Calibrated studio-HDRI renders for rev1 (orchestrator rig prescription).

- World: Blender bundled studiolights/world/studio.exr, strength 1.0, NO lights.
- Model normalised: uniform scale to v2 height, bbox centre -> canonical centre
  (bbox centre of the v2 donor in Blender coords, measured in-script).
- Cameras (absolute, canonical centre C):
    front:  lens50, target C+(0.11,0.05,0.84), loc C+(8.46,0.05,1.09)
    clasps: lens55, target C+(0.26,0.10,1.34), loc target+(4.9,-0.35,0.30)
    face:   lens50, target C+(0.68,0.18,2.04),
            loc target + normalize(0.36,0.30,0)*2.2 + (0,0,0.3)
- 800x800, Cycles 32 samples + denoise, film transparent.
Usage: blender -b --factory-startup --python render_rev1.py -- [AgX|Standard]
Default view transform AgX (Blender 5 default); pass Standard to calibrate.
"""
import bpy, sys, os, math
from mathutils import Vector

argv = sys.argv[sys.argv.index('--')+1:] if '--' in sys.argv else []
VIEW_TRANSFORM = argv[0] if argv else 'AgX'
BASE = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.join(BASE, 'renders')
STUDIO_EXR = r'C:\Program Files\Blender Foundation\Blender 5.3\5.3\datafiles\studiolights\world\studio.exr'
V2 = r'C:\Users\bailley\Downloads\Eloise_Morgan_Bust_v2_families.glb'
JOBS = [
    ('rev1_candidate', os.path.join(BASE, 'Eloise_Morgan_Bust_bestofboth.glb')),
    ('rev1_families', r'E:\Saved Heroforge Models\Eloise_Morgan_Bust_families.glb'),
    ('rev1_combined7', r'C:\Users\bailley\Downloads\Eloise_Morgan_Bust_combined7_fampaint.glb'),
]
if len(argv) > 1:
    JOBS = [j for j in JOBS if j[0] in argv[1].split(',')]

def clear_scene():
    bpy.ops.object.select_all(action='SELECT')
    bpy.ops.object.delete(use_global=False)
    for block in (bpy.data.meshes, bpy.data.materials, bpy.data.cameras, bpy.data.lights, bpy.data.images):
        for item in list(block):
            block.remove(item)

def setup_world():
    scene = bpy.context.scene
    scene.world = bpy.data.worlds.new('World')
    nt = scene.world.node_tree
    nt.nodes.clear()
    out = nt.nodes.new('ShaderNodeOutputWorld')
    bg = nt.nodes.new('ShaderNodeBackground')
    bg.inputs['Strength'].default_value = 1.0
    tex = nt.nodes.new('ShaderNodeTexEnvironment')
    tex.image = bpy.data.images.load(STUDIO_EXR)
    nt.links.new(tex.outputs[0], bg.inputs['Color'])
    nt.links.new(bg.outputs['Background'], out.inputs['Surface'])
    scene.render.engine = 'CYCLES'
    scene.cycles.samples = 32
    scene.cycles.use_denoising = True
    try:
        scene.cycles.denoiser = 'OPENIMAGEDENOISE'
    except Exception:
        pass
    scene.render.resolution_x = 800
    scene.render.resolution_y = 800
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = True
    vs = scene.view_settings
    vs.view_transform = VIEW_TRANSFORM
    vs.look = 'None'
    vs.exposure = 0.0
    vs.gamma = 1.0

def world_bbox(objs):
    mins = Vector((1e9,1e9,1e9)); maxs = Vector((-1e9,-1e9,-1e9))
    bpy.context.view_layer.update()
    for o in objs:
        if o.type != 'MESH': continue
        m = o.matrix_world
        for corner in o.bound_box:
            w = m @ Vector(corner)
            mins.x = min(mins.x,w.x); mins.y = min(mins.y,w.y); mins.z = min(mins.z,w.z)
            maxs.x = max(maxs.x,w.x); maxs.y = max(maxs.y,w.y); maxs.z = max(maxs.z,w.z)
    return mins, maxs

def import_and_normalise(path, canon_centre, canon_height):
    clear_scene()
    setup_world()
    bpy.ops.import_scene.gltf(filepath=path)
    objs = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    mins, maxs = world_bbox(objs)
    h = maxs.z - mins.z
    s = canon_height / h if h > 0 else 1.0
    for o in objs:
        o.scale = (o.scale.x*s, o.scale.y*s, o.scale.z*s)
    bpy.context.view_layer.update()
    mins, maxs = world_bbox(objs)
    centre = Vector(((mins.x+maxs.x)/2, (mins.y+maxs.y)/2, (mins.z+maxs.z)/2))
    delta = Vector(canon_centre) - centre
    for o in objs:
        o.location = o.location + delta
    bpy.context.view_layer.update()
    return objs

# canonical centre/height from v2 donor
clear_scene(); setup_world()
bpy.ops.import_scene.gltf(filepath=V2)
_objs = [o for o in bpy.context.scene.objects if o.type == 'MESH']
_mins, _maxs = world_bbox(_objs)
CANON_CENTRE = Vector(((_mins.x+_maxs.x)/2, (_mins.y+_maxs.y)/2, (_mins.z+_maxs.z)/2))
CANON_HEIGHT = _maxs.z - _mins.z
print('CANON CENTRE', tuple(CANON_CENTRE), 'HEIGHT', CANON_HEIGHT, flush=True)

FACE_NORMAL = Vector((0.36, 0.30, 0.0)).normalized()

def look_at(cam, target):
    d = target - cam.location
    cam.rotation_euler = d.to_track_quat('-Z','Y').to_euler()

def render_view(view, out_path):
    scene = bpy.context.scene
    cam_data = bpy.data.cameras.new(view)
    cam = bpy.data.objects.new(view, cam_data)
    scene.collection.objects.link(cam)
    scene.camera = cam
    C = CANON_CENTRE
    if view == 'front':
        cam_data.lens = 50.0
        target = C + Vector((0.11,0.05,0.84))
        cam.location = C + Vector((8.46,0.05,1.09))
    elif view == 'clasps':
        cam_data.lens = 55.0
        target = C + Vector((0.26,0.10,1.34))
        cam.location = target + Vector((4.9,-0.35,0.30))
    elif view == 'face':
        cam_data.lens = 50.0
        target = C + Vector((0.68,0.18,2.04))
        cam.location = target + FACE_NORMAL*2.2 + Vector((0,0,0.3))
    else:
        raise ValueError(view)
    print(f'VIEW {view} lens={cam_data.lens} loc={tuple(cam.location)} tgt={tuple(target)}', flush=True)
    look_at(cam, target)
    scene.render.filepath = out_path
    bpy.ops.render.render(write_still=True)
    print('RENDERED', out_path, flush=True)
    bpy.data.objects.remove(cam, do_unlink=True)
    bpy.data.cameras.remove(cam_data)

# no lights: ensure none exist (imported GLBs could carry lights)
for job_label, path in JOBS:
    objs = import_and_normalise(path, CANON_CENTRE, CANON_HEIGHT)
    bpy.ops.object.select_all(action='DESELECT')
    for o in list(bpy.context.scene.objects):
        if o.type == 'LIGHT':
            bpy.data.objects.remove(o, do_unlink=True)
    for view in ('front','clasps','face'):
        render_view(view, os.path.join(OUT_DIR, f'{job_label}_{view}.png'))
print('ALL DONE', flush=True)
