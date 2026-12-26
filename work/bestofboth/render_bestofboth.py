"""Blender headless renders for bestofboth evidence.

Usage:
  blender -b --factory-startup --python render_bestofboth.py -- <config.json>

Config keys: jobs [{label,path}], views [front|clasps|face], resolution, samples,
world_strength, exposure, hdri_rotation_deg, front_sign (-1: model faces -Y in Blender),
out_dir, lens_mm.
Model is normalised to height 5.5, centred x/y at origin, base z=0 (families is 10x).
"""
import bpy, json, sys, os, math
from mathutils import Vector

argv = sys.argv[sys.argv.index('--')+1:] if '--' in sys.argv else []
cfg_path = argv[0] if argv else os.path.join(os.path.dirname(os.path.abspath(__file__)), 'render_config.json')
with open(cfg_path) as f:
    cfg = json.load(f)

RES = int(cfg.get('resolution', 800))
SAMPLES = int(cfg.get('samples', 32))
WORLD_STRENGTH = float(cfg.get('world_strength', 1.0))
EXPOSURE = float(cfg.get('exposure', 0.0))
HDRI = cfg.get('hdri', r'C:\Users\bailley\Downloads\hangar_interior_4k.exr')
HDRI_ROT = math.radians(float(cfg.get('hdri_rotation_deg', 0.0)))
_fa = cfg.get('front_axis', [1, 0, 0])  # direction model faces in Blender coords (probe: +X)
FRONT_VEC = Vector((float(_fa[0]), float(_fa[1]), float(_fa[2]))).normalized()
FRONT = FRONT_VEC.y if abs(FRONT_VEC.y) > 0.5 else FRONT_VEC.x
OUT_DIR = cfg.get('out_dir') or os.path.join(os.path.dirname(os.path.abspath(__file__)), 'renders')
LENS = float(cfg.get('lens_mm', 50.0))
os.makedirs(OUT_DIR, exist_ok=True)

def clear_scene():
    bpy.ops.object.select_all(action='SELECT')
    bpy.ops.object.delete(use_global=False)
    for block in (bpy.data.meshes, bpy.data.materials, bpy.data.cameras, bpy.data.lights):
        for item in list(block):
            block.remove(item)

RIG = cfg.get('rig', 'hdri')

def make_softboxes():
    """Studio softbox rig: large emissive planes (invisible to camera, visible in reflections)."""
    if cfg.get('softbox_preset') == 'top':
        specs = [
            ((2.5, 0.0, 8.0), (0, 0, 2.6), 7.0, 5.0, 10.0),   # overhead key
            ((6.0, -2.0, 3.0), (0, 0, 2.6), 5.0, 3.0, 4.0),   # front fill
            ((5.0, 4.0, 3.0), (0, 0, 2.6), 5.0, 3.0, 2.5),    # side fill
            ((-5.0, 0.0, 4.5), (0, 0, 2.6), 5.0, 3.0, 3.0),   # rim/back
        ]
    else:
        specs = [
            # (location, look_at_target, width, height, strength)
            ((6.0, -3.0, 6.0), (0, 0, 2.6), 6.0, 4.0, 8.0),    # key
            ((5.0, 4.0, 3.0), (0, 0, 2.6), 5.0, 3.0, 3.0),     # fill
            ((1.0, 0.0, 7.5), (0, 0, 2.6), 5.0, 2.0, 6.0),    # top strip
            ((-5.0, 0.0, 4.5), (0, 0, 2.6), 5.0, 3.0, 4.0),   # rim/back
            ((2.0, -6.0, 1.5), (0, 0, 2.2), 5.0, 2.5, 2.0),   # low front fill
        ]
    for loc, tgt, w, h, strength in specs:
        bpy.ops.mesh.primitive_plane_add(size=2.0, location=loc)
        plane = bpy.context.active_object
        plane.name = 'softbox'
        plane.scale = (w/2.0, h/2.0, 1.0)
        d = Vector(tgt) - Vector(loc)
        plane.rotation_euler = d.to_track_quat('Z', 'Y').to_euler()
        mat = bpy.data.materials.new('softbox_mat')
        mat.use_nodes = True
        nt = mat.node_tree
        nt.nodes.clear()
        em = nt.nodes.new('ShaderNodeEmission')
        em.inputs['Strength'].default_value = strength
        em.inputs['Color'].default_value = (1, 1, 1, 1)
        mo = nt.nodes.new('ShaderNodeOutputMaterial')
        nt.links.new(em.outputs['Emission'], mo.inputs['Surface'])
        plane.data.materials.append(mat)
        plane.visible_camera = False
        plane.visible_shadow = False

def setup_world():
    scene = bpy.context.scene
    scene.world = bpy.data.worlds.new('World')
    scene.world.use_nodes = True
    nt = scene.world.node_tree
    nt.nodes.clear()
    out = nt.nodes.new('ShaderNodeOutputWorld')
    bg = nt.nodes.new('ShaderNodeBackground')
    if RIG == 'softbox':
        bg.inputs['Strength'].default_value = 0.35
        bg.inputs['Color'].default_value = (0.25, 0.26, 0.28, 1)
        nt.links.new(bg.outputs['Background'], out.inputs['Surface'])
        scene.render.engine = 'CYCLES'
        scene.cycles.samples = SAMPLES
        scene.cycles.use_denoising = True
        try:
            scene.cycles.denoiser = 'OPENIMAGEDENOISE'
        except Exception:
            pass
        scene.render.resolution_x = RES
        scene.render.resolution_y = RES
        scene.render.resolution_percentage = 100
        scene.render.film_transparent = True
        vs = scene.view_settings
        vs.view_transform = cfg.get('view_transform', 'Standard')
        vs.look = 'None'
        vs.exposure = EXPOSURE
        vs.gamma = 1.0
        return
    bg.inputs['Strength'].default_value = WORLD_STRENGTH
    tex = nt.nodes.new('ShaderNodeTexEnvironment')
    tex.image = bpy.data.images.load(HDRI)
    mapping = nt.nodes.new('ShaderNodeMapping')
    mapping.inputs['Rotation'].default_value[2] = HDRI_ROT
    coord = nt.nodes.new('ShaderNodeTexCoord')
    nt.links.new(coord.outputs['Generated'], mapping.inputs['Vector'])
    nt.links.new(mapping.outputs['Vector'], tex.inputs['Vector'])
    nt.links.new(tex.outputs[0], bg.inputs['Color'])
    nt.links.new(bg.outputs['Background'], out.inputs['Surface'])
    scene.render.engine = 'CYCLES'
    scene.cycles.samples = SAMPLES
    scene.cycles.use_denoising = True
    try:
        scene.cycles.denoiser = 'OPENIMAGEDENOISE'
    except Exception:
        pass
    scene.render.resolution_x = RES
    scene.render.resolution_y = RES
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = True
    vs = scene.view_settings
    vs.view_transform = cfg.get('view_transform', 'Standard')
    vs.look = 'None'
    vs.exposure = EXPOSURE
    vs.gamma = 1.0

def world_bbox(objs):
    mins = Vector((1e9, 1e9, 1e9)); maxs = Vector((-1e9, -1e9, -1e9))
    bpy.context.view_layer.update()
    for o in objs:
        if o.type != 'MESH':
            continue
        m = o.matrix_world
        for corner in o.bound_box:
            w = m @ Vector(corner)
            mins.x = min(mins.x, w.x); mins.y = min(mins.y, w.y); mins.z = min(mins.z, w.z)
            maxs.x = max(maxs.x, w.x); maxs.y = max(maxs.y, w.y); maxs.z = max(maxs.z, w.z)
    return mins, maxs

def import_and_normalise(path):
    clear_scene()
    setup_world()
    bpy.ops.import_scene.gltf(filepath=path)
    objs = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    mins, maxs = world_bbox(objs)
    height = maxs.z - mins.z
    s = 5.5 / height if height > 0 else 1.0
    for o in objs:
        o.scale = (o.scale.x * s, o.scale.y * s, o.scale.z * s)
    bpy.context.view_layer.update()
    mins, maxs = world_bbox(objs)
    delta = Vector((-(mins.x+maxs.x)/2, -(mins.y+maxs.y)/2, -mins.z))
    for o in objs:
        o.location = o.location + delta
    bpy.context.view_layer.update()
    if RIG == 'softbox':
        make_softboxes()
    return objs

_ffa = cfg.get('face_axis', [0, 1, 0])
FACE_VEC = Vector((float(_ffa[0]), float(_ffa[1]), float(_ffa[2]))).normalized()

def frontmost_point(objs, z0, z1, axis_vec=None):
    if axis_vec is None:
        axis_vec = FRONT_VEC
    """frontmost (in FRONT dir) vertex XZ-region centroid-ish: median x, extreme y, median z in band"""
    pts = []
    for o in objs:
        if o.type != 'MESH':
            continue
        mw = o.matrix_world
        for v in o.data.vertices:
            w = mw @ v.co
            if z0 <= w.z <= z1:
                pts.append(w)
    if not pts:
        return Vector((0, 0, (z0+z1)/2))
    dots = sorted(float(p @ axis_vec) for p in pts)
    xs = sorted(p.x for p in pts)
    ys = sorted(p.y for p in pts)
    zs = sorted(p.z for p in pts)
    d_ext = dots[int(0.98*len(dots))]
    base = Vector((xs[len(xs)//2], ys[len(ys)//2], zs[len(zs)//2]))
    cur = float(base @ axis_vec)
    base = base + axis_vec * (d_ext - cur)
    return base

def look_at(cam_obj, target):
    d = target - cam_obj.location
    cam_obj.rotation_euler = d.to_track_quat('-Z', 'Y').to_euler()

def render_view(objs, view, out_path):
    scene = bpy.context.scene
    cam_data = bpy.data.cameras.new(view)
    cam_data.lens = LENS
    cam = bpy.data.objects.new(view, cam_data)
    scene.collection.objects.link(cam)
    scene.camera = cam
    side = FRONT_VEC.cross(Vector((0, 0, 1)))  # horizontal side axis
    if view == 'front':
        cam.location = FRONT_VEC*10.5 + Vector((0, 0, 3.1))
        look_at(cam, Vector((0, 0, 2.75)))
    elif view == 'clasps':
        t = frontmost_point(objs, 2.9, 3.9)
        t.z = 3.35
        cam.location = t + FRONT_VEC*float(cfg.get('clasps_front_dist', 2.3)) + side*float(cfg.get('clasps_side_dist', 0.7)) + Vector((0, 0, float(cfg.get('clasps_up', 0.5))))
        look_at(cam, t)
    elif view == 'face':
        t = frontmost_point(objs, 4.35, 5.4, FACE_VEC)
        t.z = 4.8
        cam.location = t + FACE_VEC*2.4 + Vector((0, 0, 0.45))
        look_at(cam, t)
    else:
        raise ValueError(view)
    scene.render.filepath = out_path
    bpy.ops.render.render(write_still=True)
    print('RENDERED', out_path, flush=True)
    bpy.data.objects.remove(cam, do_unlink=True)
    bpy.data.cameras.remove(cam_data)

for job in cfg['jobs']:
    objs = import_and_normalise(job['path'])
    for view in cfg.get('views', ['front', 'clasps', 'face']):
        render_view(objs, view, os.path.join(OUT_DIR, f"{job['label']}_{view}.png"))
print('ALL DONE', flush=True)
