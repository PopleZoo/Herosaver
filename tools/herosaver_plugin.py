bl_info = {
    'name': 'Herosaver Plugin',
    'author': 'PopleZoo',
    'version': (3, 5, 0),
    'blender': (4, 2, 0),
    'location': 'View3D > Sidebar > Herosaver',
    'description': 'Replicates the HeroForge character-preview look for Herosaver GLB imports',
    'category': 'Material'
}

"""HeroForge look for Herosaver GLB imports.

HeroForge's character preview uses a two-tone cel shader (numbers read from
their shipped bundle):
  - hard terminator band around NdotL 0.05, feathered by pixel width
  - ambient floor of 0.2 under the band (celAmbient)
  - 3% color desaturation, brightness 1
  - emissive parts glow, followed by bloom in the compositor
On top of that, this add-on keeps the data the Herosaver exporter puts in the
GLB: per-paint metallic/roughness/sheen, alpha (glass, gems, flames), emission
and the baked AO.

The band is computed from the surface normal against a light direction
(HeroForge bands the sun's NdotL, never the ambient light), so a bright HDRI
world does not wash the cel bands out. The light direction is seeded from the
scene's sun lamp when there is one.

Install (Blender 4.2+ / 5.x):
  Edit > Preferences > Add-ons > dropdown (top right) > Install from Disk...
  pick this file, then enable "Herosaver Plugin".

Usage:
  1. Import a Herosaver GLB (File > Import > glTF).
  2. 3D viewport sidebar (N) > Herosaver tab:
     - "Apply HeroForge Look" swaps each used material for an editable
       "HeroForge Look" node group (two-tone banding, ambient floor, specular
       band, sheen rim, emission and alpha kept).
     - "Setup HeroForge Bloom" adds the bloom/glare pass to the compositor
       (applies to renders, F12 - not the viewport preview).
"""

import bpy
from mathutils import Vector

GROUP_NAME = 'HeroForge Look'
# Bumped whenever the group's node wiring changes: an older group in the .blend
# is then parked as "(legacy)" and its users migrated on the next Apply.
GROUP_VERSION = 19
GROUP_REQUIRED_INPUTS = {
    'Base Color', 'Metallic', 'Roughness', 'Sheen', 'Alpha',
    'Emission Color', 'Emission Strength', 'Ambient', 'Fade', 'Specular',
    'Metal', 'Light Direction', 'Glow Position', 'Glow Color', 'Glass'
}

# HeroForge's look constants (from their shipped settings).
# Tuned against hf_target.png: a high ambient floor + capped lit level keeps
# the shadow side soft instead of crushed black (the stock 0.25 made the
# preview far more contrasty than HeroForge's bright environment-lit look).
CEL_AMBIENT = 0.7  # celAmbient 0.2 x environment light, lifted to HeroForge's soft preview level
CEL_FADE = 0.05
CEL_DESAT = 0.22
# Lit-band ceiling (the level node mixes Ambient -> LIT_LEVEL across the band).
LIT_LEVEL = 0.85
# Saturation applied after the bands (HeroForge keeps colours muted).
VIVID_SAT = 0.9
# Skin shadow floor is scaled by this: pale skin at full ambient washes out.
SKIN_AMBIENT = 0.65

# Polished-metal response: the base color is darkened so the specular band
# reads as a highlight instead of blending into a matte albedo.
METAL_BASE = 0.55
# Fresnel edge added on metal silhouettes/creases (the band alone barely
# catches boxy parts, the reference shows bright edges on the hammer frame).
METAL_EDGE = 0.35

# Emission is normalized in apply_to_material to EMISSION_TARGET total
# (the importer already applied the exporter's KHR strength - 4 in older
# GLBs, 2.5 in newer ones - and stacking another boost blew glow out to
# flat neon). The target sits just above the bloom threshold so glow halos
# softly without clipping to mint-white under the tonemap.
EMISSION_TARGET = 0.88
GLOW_BOOST = 1.0
GLOW_SAT = 1.4
GLOW_HUE = 0.46

# Glow spill: the shader output is pure emission, so scene lights never tint
# the body. A proximity tint computed from the glow light's position brings
# the green spill back onto the arm, sleeve, vest and pants near the hammer.
SPILL_RADIUS = 28.0
SPILL_STRENGTH = 0.08

# Glass paints (see paint_alpha): the alpha channel of the color atlas is the
# physical transparency of the paint. Below this mean alpha a paint is glass.
GLASS_PAINT_ALPHA = 0.5
# Opaque families never become glass from atlas alpha alone: their atlas
# alpha includes empty rect padding, and misclassifying e.g. a cloth collar
# as glass tints it green and makes it translucent (the "missing neck" bug
# on direct imports). Metal stays eligible (the hammer plate is tagged
# metal but painted with a glass alpha mask).
OPAQUE_SURFACES = {'cloth', 'leather', 'skin', 'hair', 'fur', 'bone', 'teeth', 'eye', 'eyes', 'wood', 'stone', 'paper'}
# Glass look: opacity floor for a glass paint and the tint its white texture
# picks up (HeroForge renders glass as pale green).
GLASS_ALPHA = 0.6
GLASS_TINT = (0.3, 0.4, 0.28)

# Key-light direction (towards the light) when the scene has no sun lamp.
# Tuned to hf_target.png: from the hammer side and slightly above, so
# front-facing planes sit in the ambient band like the HeroForge preview.
DEFAULT_LIGHT_DIR = (-0.052, 0.883, 0.467)

# Per-surface tweaks, keyed by the surface family. The exporter writes the
# family into the material's glTF extras (hfSurface), which Blender imports as
# a material custom property.
SURFACE_SPEC = {
    'metal': 0.35,
    'gem': 1.0,
    'glass': 1.0,
    'eye': 0.4,
    'eyes': 0.4,
    'teeth': 0.15,
    'bone': 0.1,
    'skin': 0.04,
    'flame': 0.0,
    'cloth': 0.0,
    'fur': 0.0,
}

# Fallback when the GLB has no hfSurface property: guess from the paint name.
NAME_HINTS = [
    (('metal', 'steel', 'bronze', 'gold', 'silver', 'iron', 'chrome', 'copper'), 'metal'),
    (('gem', 'crystal', 'diamond', 'ruby', 'emerald', 'sapphire'), 'gem'),
    (('glass', 'potion'), 'glass'),
    (('skin', 'flesh', 'tone'), 'skin'),
    (('leather', 'cloth', 'fabric', 'silk', 'cashmere', 'wool'), 'cloth'),
    (('hair',), 'fur'),
]


def surface_of(mat):
    surface = mat.get('hfSurface')
    if surface:
        return surface
    lowered = mat.name.lower()
    for words, family in NAME_HINTS:
        if any(w in lowered for w in words):
            return family
    return 'generic'


_PIXELS = {}
_PAINT_ALPHA = {}


def _image_pixels(image):
    """The image's RGBA floats, read once (cached by image name)."""
    cached = _PIXELS.get(image.name)
    if cached is None:
        from array import array
        width, height = image.size
        data = array('f', [0.0]) * (width * height * 4)
        image.pixels.foreach_get(data)
        cached = (width, height, data)
        _PIXELS[image.name] = cached
    return cached


def _base_image(mat):
    """The image feeding the Principled's Base Color, if any."""
    principled = next((n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED'), None)
    if not principled or not principled.inputs['Base Color'].is_linked:
        return None
    source = principled.inputs['Base Color'].links[0].from_node
    return source.image if source.type == 'TEX_IMAGE' else None


def _collect_paint_alpha():
    """Mean atlas alpha per material, sampled at the faces that use it."""
    sums = {}
    for obj in bpy.context.scene.objects:
        if obj.type != 'MESH' or not obj.material_slots:
            continue
        mesh = obj.data
        uv = mesh.uv_layers.active
        if not uv:
            continue
        uv_data = uv.data
        for poly in mesh.polygons:
            if poly.material_index >= len(obj.material_slots):
                continue
            mat = obj.material_slots[poly.material_index].material
            if not mat or not mat.use_nodes:
                continue
            image = _base_image(mat)
            if image is None or not image.size[0]:
                continue
            width, height, data = _image_pixels(image)
            u, v = uv_data[poly.loop_indices[0]].uv
            x = int(u * width) % width
            y = int(v * height) % height
            total, count = sums.get(mat.name, (0.0, 0))
            sums[mat.name] = (total + data[(y * width + x) * 4 + 3], count + 1)
    for name, (total, count) in sums.items():
        _PAINT_ALPHA[name] = total / count


def paint_alpha(mat):
    """Mean alpha of the base-color texture under this material's faces.

    HeroForge writes the physical transparency of a paint into the atlas
    alpha channel. The GLB's hfSurface extras do not always agree with it
    (the hammer's glass plate is tagged 'metal'), so the paint itself is the
    more reliable family signal: a mean alpha well below 1 means glass.
    """
    if not _PAINT_ALPHA:
        _collect_paint_alpha()
    return _PAINT_ALPHA.get(mat.name, 1.0)


def build_group():
    group = bpy.data.node_groups.get(GROUP_NAME)
    if group:
        group_input = next((n for n in group.nodes if n.type == 'GROUP_INPUT'), None)
        available_inputs = {socket.name for socket in group_input.outputs} if group_input else set()
        if group.get('hfVersion') == GROUP_VERSION and GROUP_REQUIRED_INPUTS.issubset(available_inputs):
            return group
        # Older version of the group. It is still referenced by group nodes
        # in user materials, and mutating its sockets would break their
        # links - park it under a legacy name and build a fresh group; the
        # nodes get migrated in apply_to_material.
        group.name = GROUP_NAME + ' (legacy)'
    group = bpy.data.node_groups.new(GROUP_NAME, 'ShaderNodeTree')
    group['hfVersion'] = GROUP_VERSION
    inputs = [
        ('Base Color', 'NodeSocketColor'),
        ('Metallic', 'NodeSocketFloat'),
        ('Roughness', 'NodeSocketFloat'),
        ('Sheen', 'NodeSocketFloat'),
        ('Alpha', 'NodeSocketFloat'),
        ('Emission Color', 'NodeSocketColor'),
        ('Emission Strength', 'NodeSocketFloat'),
        ('Ambient', 'NodeSocketFloat'),
        ('Fade', 'NodeSocketFloat'),
        ('Specular', 'NodeSocketFloat'),
        ('Metal', 'NodeSocketFloat'),
        ('Light Direction', 'NodeSocketVector'),
        ('Glow Position', 'NodeSocketVector'),
        ('Glow Color', 'NodeSocketColor'),
        ('Glass', 'NodeSocketFloat'),
    ]
    for name, kind in inputs:
        group.interface.new_socket(name, in_out='INPUT', socket_type=kind)
    group.interface.new_socket('Shader', in_out='OUTPUT', socket_type='NodeSocketShader')

    nodes = group.nodes
    links = group.links

    def node(kind, x, y, **props):
        n = nodes.new(kind)
        n.location = (x, y)
        for k, v in props.items():
            setattr(n, k, v)
        return n

    group_in = node('NodeGroupInput', -1600, 0)
    group_out = node('NodeGroupOutput', 1200, 0)

    geom = node('ShaderNodeNewGeometry', -1400, 300)
    normal = geom.outputs['Normal']
    incoming = geom.outputs['Incoming']

    # ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ Lighting band ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡
    # HeroForge: band(smoothstep) on max(0, dot(normal, lightDir)) - the
    # ambient light never enters the band, so bright environments keep the
    # two-tone look.
    ndotl = node('ShaderNodeVectorMath', -1200, 300, operation='DOT_PRODUCT')
    links.new(normal, ndotl.inputs[0])
    links.new(group_in.outputs['Light Direction'], ndotl.inputs[1])
    clamp0 = node('ShaderNodeMath', -1050, 300, operation='MAXIMUM')
    clamp0.inputs[1].default_value = 0.0
    links.new(ndotl.outputs['Value'], clamp0.inputs[0])

    # band = clamp((lighting - (fade - w)) / (2w)) with w = 0.02
    lower = node('ShaderNodeMath', -1200, 100, operation='SUBTRACT')
    upper = node('ShaderNodeMath', -1200, -50, operation='ADD')
    lower.inputs[1].default_value = 0.12
    upper.inputs[1].default_value = 0.12
    links.new(group_in.outputs['Fade'], lower.inputs[0])
    links.new(group_in.outputs['Fade'], upper.inputs[0])

    band = node('ShaderNodeMapRange', -850, 300, clamp=True)
    links.new(clamp0.outputs[0], band.inputs['Value'])
    links.new(lower.outputs[0], band.inputs['From Min'])
    links.new(upper.outputs[0], band.inputs['From Max'])

    # light level = mix(ambient, 1, band)  (HeroForge's floor under the band)
    level = node('ShaderNodeMixRGB', -650, 300, blend_type='MIX')
    level.inputs['Color2'].default_value = (LIT_LEVEL, LIT_LEVEL, LIT_LEVEL, 1)
    links.new(band.outputs['Result'], level.inputs['Fac'])
    links.new(group_in.outputs['Ambient'], level.inputs['Color1'])

    # Slight desaturation, like HeroForge's celColorDesat.
    desat = node('ShaderNodeHueSaturation', -450, 300)
    desat.inputs['Saturation'].default_value = 1.0 - CEL_DESAT
    links.new(group_in.outputs['Base Color'], desat.inputs['Color'])

    # Glass paints are tinted: their atlas is white, HeroForge renders the
    # glass green. Glass=0 leaves the color untouched.
    glass_mix = node('ShaderNodeMixRGB', -450, 500, blend_type='MIX')
    glass_mix.inputs['Color1'].default_value = (1, 1, 1, 1)
    glass_mix.inputs['Color2'].default_value = (*GLASS_TINT, 1)
    links.new(group_in.outputs['Glass'], glass_mix.inputs['Fac'])

    tinted = node('ShaderNodeMixRGB', -300, 400, blend_type='MULTIPLY')
    tinted.inputs['Fac'].default_value = 1.0
    links.new(desat.outputs['Color'], tinted.inputs['Color1'])
    links.new(glass_mix.outputs['Color'], tinted.inputs['Color2'])

    # albedo * light level
    lit = node('ShaderNodeMixRGB', -200, 300, blend_type='MULTIPLY')
    lit.inputs['Fac'].default_value = 1.0
    links.new(tinted.outputs['Color'], lit.inputs['Color1'])
    links.new(level.outputs['Color'], lit.inputs['Color2'])

    # ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ Metal response ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡
    # The metal family (hfSurface 'metal') gets its own mask: the exported
    # paint metallic values are low (0.2), so the Principled Metallic alone
    # would keep steel as matte as cloth. 'Metal' is 1 for that family.
    metal = group_in.outputs['Metal']

    # Base darkening: lit color * mix(1, METAL_BASE, metal).
    metal_base = node('ShaderNodeMapRange', -450, -550, clamp=True)
    metal_base.inputs['To Min'].default_value = 1.0
    metal_base.inputs['To Max'].default_value = METAL_BASE
    links.new(metal, metal_base.inputs['Value'])

    # Fake environment on metal: up-facing faces catch the sky, undersides go
    # dark - flat steel faces otherwise have no value variation at all.
    nz = node('ShaderNodeSeparateXYZ', -800, -550)
    links.new(normal, nz.inputs[0])
    env = node('ShaderNodeMapRange', -600, -550, clamp=True)
    env.inputs['From Min'].default_value = -1.0
    env.inputs['From Max'].default_value = 1.0
    env.inputs['To Min'].default_value = 0.45
    env.inputs['To Max'].default_value = 1.35
    links.new(nz.outputs['Z'], env.inputs['Value'])

    env_mix = node('ShaderNodeMix', -450, -700, data_type='FLOAT')
    links.new(metal, env_mix.inputs['Factor'])
    env_mix.inputs['A'].default_value = 1.0
    links.new(env.outputs['Result'], env_mix.inputs['B'])

    dark_factor = node('ShaderNodeMath', -300, -550, operation='MULTIPLY')
    links.new(metal_base.outputs['Result'], dark_factor.inputs[0])
    links.new(env_mix.outputs['Result'], dark_factor.inputs[1])

    metal_tint = node('ShaderNodeMixRGB', -200, 250, blend_type='MULTIPLY')
    metal_tint.inputs['Fac'].default_value = 1.0
    links.new(lit.outputs['Color'], metal_tint.inputs['Color1'])
    links.new(dark_factor.outputs[0], metal_tint.inputs['Color2'])

    # ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ Specular band ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡
    # Blinn-style: reflect the light direction and compare with the view.
    neg_light = node('ShaderNodeVectorMath', -1200, -100, operation='SCALE')
    links.new(group_in.outputs['Light Direction'], neg_light.inputs[0])
    neg_light.inputs['Scale'].default_value = -1.0

    reflected = node('ShaderNodeVectorMath', -1050, -100, operation='REFLECT')
    links.new(neg_light.outputs['Vector'], reflected.inputs[0])
    links.new(normal, reflected.inputs[1])

    spec_dot = node('ShaderNodeVectorMath', -900, -100, operation='DOT_PRODUCT')
    links.new(reflected.outputs['Vector'], spec_dot.inputs[0])
    links.new(incoming, spec_dot.inputs[1])

    spec_pos = node('ShaderNodeMath', -750, -100, operation='MAXIMUM')
    spec_pos.inputs[1].default_value = 0.0
    links.new(spec_dot.outputs['Value'], spec_pos.inputs[0])

    # Tighter band for the metal family: a crisp glint instead of a wash.
    metal_band = node('ShaderNodeMapRange', -600, -300, clamp=True)
    metal_band.inputs['From Min'].default_value = 0.88
    metal_band.inputs['From Max'].default_value = 0.97
    links.new(spec_pos.outputs[0], metal_band.inputs['Value'])

    metal_banded = node('ShaderNodeMath', -450, -300, operation='MULTIPLY')
    links.new(metal_band.outputs['Result'], metal_banded.inputs[0])
    links.new(metal, metal_banded.inputs[1])

    spec_band = node('ShaderNodeMapRange', -600, -100, clamp=True)
    spec_band.inputs['From Min'].default_value = 0.84
    spec_band.inputs['From Max'].default_value = 0.93
    links.new(spec_pos.outputs[0], spec_band.inputs['Value'])

    metal_amount = node('ShaderNodeMath', -450, -100, operation='MULTIPLY')
    links.new(spec_band.outputs['Result'], metal_amount.inputs[0])
    links.new(group_in.outputs['Metallic'], metal_amount.inputs[1])

    spec_mix = node('ShaderNodeMath', -350, -150, operation='MAXIMUM')
    links.new(metal_amount.outputs[0], spec_mix.inputs[0])
    links.new(metal_banded.outputs[0], spec_mix.inputs[1])

    spec_amount = node('ShaderNodeMath', -300, -100, operation='MULTIPLY')
    links.new(spec_mix.outputs[0], spec_amount.inputs[0])
    links.new(group_in.outputs['Specular'], spec_amount.inputs[1])

    spec_color = node('ShaderNodeMixRGB', -200, 100, blend_type='ADD')
    spec_color.inputs['Fac'].default_value = 1.0
    links.new(metal_tint.outputs['Color'], spec_color.inputs['Color1'])
    links.new(spec_amount.outputs[0], spec_color.inputs['Color2'])

    # ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ Sheen rim ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡
    facing = node('ShaderNodeLayerWeight', -850, -350)
    facing.inputs['Blend'].default_value = 0.3
    rim_ramp = node('ShaderNodeValToRGB', -650, -350)
    rim_ramp.color_ramp.elements[0].position = 0.55
    rim_ramp.color_ramp.elements[0].color = (0, 0, 0, 1)
    rim_ramp.color_ramp.elements[1].position = 0.9
    rim_ramp.color_ramp.elements[1].color = (1, 1, 1, 1)
    links.new(facing.outputs['Facing'], rim_ramp.inputs['Fac'])

    rim_amount = node('ShaderNodeMath', -450, -350, operation='MULTIPLY')
    links.new(rim_ramp.outputs['Color'], rim_amount.inputs[0])
    # Glass adds its own rim so its edges catch light even with no sheen.
    glass_rim = node('ShaderNodeMath', -650, -450, operation='MULTIPLY')
    glass_rim.inputs[1].default_value = 0.5
    links.new(group_in.outputs['Glass'], glass_rim.inputs[0])
    sheen_total = node('ShaderNodeMath', -550, -420, operation='ADD')
    links.new(group_in.outputs['Sheen'], sheen_total.inputs[0])
    links.new(glass_rim.outputs[0], sheen_total.inputs[1])
    links.new(sheen_total.outputs[0], rim_amount.inputs[1])

    rim_add = node('ShaderNodeMixRGB', 0, -100, blend_type='ADD')
    rim_add.inputs['Fac'].default_value = 1.0
    links.new(spec_color.outputs['Color'], rim_add.inputs['Color1'])
    links.new(rim_amount.outputs[0], rim_add.inputs['Color2'])

    # ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ Metal fresnel edge ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡
    edge_ramp = node('ShaderNodeValToRGB', -450, -700)
    edge_ramp.color_ramp.elements[0].position = 0.55
    edge_ramp.color_ramp.elements[0].color = (0, 0, 0, 1)
    edge_ramp.color_ramp.elements[1].position = 0.9
    edge_ramp.color_ramp.elements[1].color = (1, 1, 1, 1)
    links.new(facing.outputs['Facing'], edge_ramp.inputs['Fac'])

    edge_metal = node('ShaderNodeMath', -300, -700, operation='MULTIPLY')
    links.new(edge_ramp.outputs['Color'], edge_metal.inputs[0])
    links.new(metal, edge_metal.inputs[1])

    edge_scale = node('ShaderNodeMath', -150, -700, operation='MULTIPLY')
    edge_scale.inputs[1].default_value = METAL_EDGE
    links.new(edge_metal.outputs[0], edge_scale.inputs[0])

    edge_add = node('ShaderNodeMixRGB', 80, -150, blend_type='ADD')
    edge_add.inputs['Fac'].default_value = 1.0
    links.new(rim_add.outputs['Color'], edge_add.inputs['Color1'])
    links.new(edge_scale.outputs[0], edge_add.inputs['Color2'])

    # ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ Emission and final shader ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡
    # Saturation boost: the tonemap compresses paint colors, HeroForge's
    # preview keeps them vivid.
    vivid = node('ShaderNodeHueSaturation', 130, 100)
    vivid.inputs['Saturation'].default_value = VIVID_SAT
    links.new(edge_add.outputs['Color'], vivid.inputs['Color'])

    toon = node('ShaderNodeEmission', 250, 100)
    links.new(vivid.outputs['Color'], toon.inputs['Color'])

    # AgX desaturates bright emission heavily, so the glow color is pushed a
    # little before it hits the tonemap - HeroForge's glow stays saturated.
    glow_sat = node('ShaderNodeHueSaturation', 0, -250)
    glow_sat.inputs['Saturation'].default_value = GLOW_SAT
    # The exported glow is cyan-ish; the reference glow is green, so the hue
    # is rotated slightly toward green.
    glow_sat.inputs['Hue'].default_value = GLOW_HUE
    links.new(group_in.outputs['Emission Color'], glow_sat.inputs['Color'])

    glow = node('ShaderNodeEmission', 250, -200)
    links.new(glow_sat.outputs['Color'], glow.inputs['Color'])
    glow_boost = node('ShaderNodeMath', 130, -350, operation='MULTIPLY')
    glow_boost.inputs[1].default_value = GLOW_BOOST
    links.new(group_in.outputs['Emission Strength'], glow_boost.inputs[0])
    links.new(glow_boost.outputs[0], glow.inputs['Strength'])

    # Transparency applies to the surface, not to the glow: a glowing glass
    # part is see-through AND fully bright, so the emission is added after the
    # alpha mix (otherwise a 0.06 alpha would dim the glow to 6%).
    # Glass paints get an opacity floor: the raw atlas alpha is a mask, not
    # the final opacity, and a 6% glass would be invisible.
    alpha_curve = node('ShaderNodeMapRange', 400, -350, clamp=True)
    links.new(group_in.outputs['Glass'], alpha_curve.inputs['Value'])
    links.new(group_in.outputs['Alpha'], alpha_curve.inputs['To Min'])
    alpha_curve.inputs['To Max'].default_value = GLASS_ALPHA

    # The dark texels of a glass paint are its inked markings, not glass:
    # keep them opaque so the pattern reads through the pane.
    lum = node('ShaderNodeRGBToBW', 200, -550)
    links.new(desat.outputs['Color'], lum.inputs['Color'])
    ink = node('ShaderNodeMath', 350, -550, operation='SUBTRACT')
    ink.inputs[0].default_value = 1.0
    links.new(lum.outputs['Val'], ink.inputs[1])
    ink_glass = node('ShaderNodeMath', 450, -550, operation='MULTIPLY')
    links.new(ink.outputs[0], ink_glass.inputs[0])
    links.new(group_in.outputs['Glass'], ink_glass.inputs[1])
    inv_alpha = node('ShaderNodeMath', 550, -550, operation='SUBTRACT')
    inv_alpha.inputs[0].default_value = 1.0
    links.new(alpha_curve.outputs['Result'], inv_alpha.inputs[1])
    ink_fac = node('ShaderNodeMath', 650, -550, operation='MULTIPLY')
    links.new(ink_glass.outputs[0], ink_fac.inputs[0])
    links.new(inv_alpha.outputs[0], ink_fac.inputs[1])
    alpha_final = node('ShaderNodeMath', 750, -350, operation='ADD')
    links.new(alpha_curve.outputs['Result'], alpha_final.inputs[0])
    links.new(ink_fac.outputs[0], alpha_final.inputs[1])

    transparent = node('ShaderNodeBsdfTransparent', 500, -250)
    alpha_mix = node('ShaderNodeMixShader', 800, 150)
    links.new(alpha_final.outputs[0], alpha_mix.inputs['Fac'])
    links.new(transparent.outputs[0], alpha_mix.inputs[1])
    links.new(toon.outputs['Emission'], alpha_mix.inputs[2])

    add = node('ShaderNodeAddShader', 1000, 0)
    links.new(alpha_mix.outputs['Shader'], add.inputs[0])
    links.new(glow.outputs['Emission'], add.inputs[1])

    # ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ Glow light spill ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡
    # Distance to the glow light, smooth falloff, wrapped facing term: the
    # surfaces nearest the hammer (arm, sleeve, vest, pants) pick up the glow
    # color like real light spill. Driven by the scene's point light, so the
    # tint follows whatever color/position that light has.
    to_glow = node('ShaderNodeVectorMath', -400, -600, operation='SUBTRACT')
    links.new(group_in.outputs['Glow Position'], to_glow.inputs[0])
    links.new(geom.outputs['Position'], to_glow.inputs[1])

    dist = node('ShaderNodeVectorMath', -250, -600, operation='LENGTH')
    links.new(to_glow.outputs['Vector'], dist.inputs[0])

    falloff = node('ShaderNodeMapRange', -100, -600, clamp=True)
    falloff.inputs['From Min'].default_value = 0.0
    falloff.inputs['From Max'].default_value = SPILL_RADIUS
    falloff.inputs['To Min'].default_value = 1.0
    falloff.inputs['To Max'].default_value = 0.0
    links.new(dist.outputs['Value'], falloff.inputs['Value'])

    falloff_sq = node('ShaderNodeMath', 50, -600, operation='MULTIPLY')
    links.new(falloff.outputs['Result'], falloff_sq.inputs[0])
    links.new(falloff.outputs['Result'], falloff_sq.inputs[1])

    to_dir = node('ShaderNodeVectorMath', -250, -750, operation='NORMALIZE')
    links.new(to_glow.outputs['Vector'], to_dir.inputs[0])

    facing = node('ShaderNodeVectorMath', -100, -750, operation='DOT_PRODUCT')
    links.new(normal, facing.inputs[0])
    links.new(to_dir.outputs['Vector'], facing.inputs[1])

    facing_pos = node('ShaderNodeMath', 50, -750, operation='MAXIMUM')
    facing_pos.inputs[1].default_value = 0.0
    links.new(facing.outputs['Value'], facing_pos.inputs[0])

    # 0.25 + 0.75 * facing: a little wrap so silhouettes don't cut hard.
    facing_wrap = node('ShaderNodeMath', 200, -750, operation='MULTIPLY_ADD')
    links.new(facing_pos.outputs[0], facing_wrap.inputs[0])
    facing_wrap.inputs[1].default_value = 0.75
    facing_wrap.inputs[2].default_value = 0.25

    amount = node('ShaderNodeMath', 350, -650, operation='MULTIPLY')
    links.new(falloff_sq.outputs[0], amount.inputs[0])
    links.new(facing_wrap.outputs[0], amount.inputs[1])

    amount_scaled = node('ShaderNodeMath', 500, -650, operation='MULTIPLY')
    links.new(amount.outputs[0], amount_scaled.inputs[0])
    amount_scaled.inputs[1].default_value = SPILL_STRENGTH

    spill_tint = node('ShaderNodeMixRGB', 650, -650, blend_type='MULTIPLY')
    spill_tint.inputs['Fac'].default_value = 1.0
    links.new(group_in.outputs['Glow Color'], spill_tint.inputs['Color1'])
    links.new(amount_scaled.outputs[0], spill_tint.inputs['Color2'])

    spill = node('ShaderNodeEmission', 800, -600)
    links.new(spill_tint.outputs['Color'], spill.inputs['Color'])

    spill_add = node('ShaderNodeAddShader', 1100, -100)
    links.new(add.outputs['Shader'], spill_add.inputs[0])
    links.new(spill.outputs['Emission'], spill_add.inputs[1])

    links.new(spill_add.outputs['Shader'], group_out.inputs['Shader'])
    return group


def socket_feed(tree, node, name):
    """The socket's incoming link (from_socket) and its default value, if any."""
    if name not in node.inputs:
        return None, None
    sock = node.inputs[name]
    link = next((l.from_socket for l in tree.links if l.to_node == node and l.to_socket == sock), None)
    return link, sock.default_value


def sun_direction():
    """Towards the first sun lamp in the scene, else the default key light."""
    for obj in bpy.context.scene.objects:
        if obj.type == 'LIGHT' and obj.data.type == 'SUN':
            return tuple((obj.matrix_world.to_3x3() @ Vector((0, 0, 1))).normalized())
    return DEFAULT_LIGHT_DIR


def migrate_legacy_groups(tree, group):
    """Replace nodes using an older 'HeroForge Look' with the current group.

    Copies input links (and plain values) by socket name and moves the shader
    output links over, so a material painted with an old version keeps
    working instead of going black.
    """
    legacy = [
        n for n in tree.nodes
        if n.type == 'GROUP' and n.node_tree and n.node_tree != group
        and n.node_tree.name.startswith(GROUP_NAME)
    ]
    for old in legacy:
        new = tree.nodes.new('ShaderNodeGroup')
        new.node_tree = group
        new.location = old.location
        new.label = GROUP_NAME
        for sock in old.inputs:
            if sock.name not in new.inputs:
                continue
            target = new.inputs[sock.name]
            if sock.is_linked:
                for link in sock.links:
                    tree.links.new(link.from_socket, target)
            elif hasattr(sock, 'default_value'):
                try:
                    target.default_value = sock.default_value
                except (TypeError, ValueError):
                    pass
        for link in list(old.outputs[0].links):
            tree.links.new(new.outputs[0], link.to_socket)
        tree.nodes.remove(old)
    return bool(legacy)


# Group input <- Principled input.
MAPPING = (
    ('Base Color', 'Base Color'),
    ('Metallic', 'Metallic'),
    ('Roughness', 'Roughness'),
    ('Sheen', 'Sheen Weight'),
    ('Alpha', 'Alpha'),
    ('Emission Color', 'Emission Color'),
    ('Emission Strength', 'Emission Strength'),
)


def sync_inputs(tree, target, feeds):
    """Feed the group node from the Principled: link when the source is
    linked, plain value otherwise. Existing links on the target are kept."""
    for group_input, principled_input in MAPPING:
        if group_input not in target.inputs:
            continue
        socket = target.inputs[group_input]
        if socket.is_linked:
            continue
        link, value = feeds[principled_input]
        if link is not None:
            tree.links.new(link, socket)
        elif value is not None:
            try:
                socket.default_value = value
            except (TypeError, ValueError):
                pass


def set_group_input(node, name, value):
    """Set an exposed control when present; legacy groups may lack newer sockets."""
    socket = node.inputs.get(name)
    if socket is not None:
        socket.default_value = value


def neutral_emission(color):
    """A near-gray emission color is importer noise, not glow.

    HeroForge's glowing paints are saturated (green glass, flames, eyes); the
    neutral gray emissive paints (the hammer face among them) render as a
    white blowout. They are dropped so only colored glow reaches the bloom.
    """
    rgb = tuple(color)[:3]
    return max(rgb) - min(rgb) < 0.08 and max(rgb) < 0.85


def apply_to_material(mat, group, light_dir=DEFAULT_LIGHT_DIR,
                      glow_pos=(0.0, 0.0, 0.0), glow_color=(0.0, 0.0, 0.0, 1.0)):
    if not mat.use_nodes:
        return False
    tree = mat.node_tree
    principled = next((n for n in tree.nodes if n.type == 'BSDF_PRINCIPLED'), None)
    output = next((n for n in tree.nodes if n.type == 'OUTPUT_MATERIAL'), None)
    if not principled or not output:
        return False

    migrate_legacy_groups(tree, group)

    feeds = {}
    for name in ('Base Color', 'Metallic', 'Roughness', 'Sheen Weight', 'Alpha', 'Emission Color', 'Emission Strength'):
        feeds[name] = socket_feed(tree, principled, name)
    emission_color = feeds['Emission Color']
    emission_strength = feeds['Emission Strength']
    if (emission_color[0] is None and emission_strength[0] is None
            and emission_color[1] is not None and emission_strength[1]
            and neutral_emission(emission_color[1])):
        feeds['Emission Strength'] = (None, 0.0)

    # Normalize total emission: the importer already folded the exporter's
    # KHR strength into this value (4 in older GLBs, 2.5 in newer), so
    # divide it back out via hfEmissiveStrength and retarget to a constant.
    link, value = feeds['Emission Strength']
    if link is None and value:
        hf_strength = mat.get('hfEmissiveStrength')
        try:
            hf_strength = float(hf_strength) if hf_strength is not None else None
        except (TypeError, ValueError):
            hf_strength = None
        feeds['Emission Strength'] = (None, value / hf_strength * EMISSION_TARGET if hf_strength else value * EMISSION_TARGET)

    ambient = CEL_AMBIENT * (SKIN_AMBIENT if surface_of(mat) == 'skin' else 1.0)

    existing = next((n for n in tree.nodes if n.type == 'GROUP' and n.node_tree == group), None)

    # Glass: the paint's own alpha decides (except opaque families, see
    # OPAQUE_SURFACES). The hammer's plate is tagged 'metal' by the exporter
    # but painted with a glass alpha mask, and metal stays eligible.
    glass_amount = 1.0 if (paint_alpha(mat) < GLASS_PAINT_ALPHA
                           and surface_of(mat) not in OPAQUE_SURFACES) else 0.0
    transparent = glass_amount > 0 or surface_of(mat) in ('glass', 'gem', 'flame')

    if existing:
        # Already painted: refresh the look settings (the group may have been
        # rebuilt with new inputs since it was applied).
        set_group_input(existing, 'Ambient', ambient)
        set_group_input(existing, 'Fade', CEL_FADE)
        set_group_input(existing, 'Specular', SURFACE_SPEC.get(surface_of(mat), 0.1))
        set_group_input(existing, 'Metal', 1.0 if surface_of(mat) == 'metal' else 0.0)
        set_group_input(existing, 'Light Direction', light_dir)
        set_group_input(existing, 'Glow Position', glow_pos)
        set_group_input(existing, 'Glow Color', glow_color)
        set_group_input(existing, 'Glass', glass_amount)
        # Repair links and values severed by the older in-place rebuild, and
        # reconnect the output to the material if needed.
        sync_inputs(tree, existing, feeds)
        if not existing.outputs[0].is_linked:
            tree.links.new(existing.outputs[0], output.inputs['Surface'])
        if hasattr(mat, 'surface_render_method') and transparent:
            mat.surface_render_method = 'BLENDED'
        return False

    group_node = tree.nodes.new('ShaderNodeGroup')
    group_node.node_tree = group
    group_node.location = (principled.location.x, principled.location.y - 260)
    group_node.label = GROUP_NAME

    sync_inputs(tree, group_node, feeds)

    set_group_input(group_node, 'Ambient', ambient)
    set_group_input(group_node, 'Fade', CEL_FADE)
    set_group_input(group_node, 'Specular', SURFACE_SPEC.get(surface_of(mat), 0.1))
    set_group_input(group_node, 'Metal', 1.0 if surface_of(mat) == 'metal' else 0.0)
    set_group_input(group_node, 'Light Direction', light_dir)
    set_group_input(group_node, 'Glow Position', glow_pos)
    set_group_input(group_node, 'Glow Color', glow_color)
    set_group_input(group_node, 'Glass', glass_amount)

    for link in list(tree.links):
        if link.to_node == output and link.to_socket.name == 'Surface':
            tree.links.remove(link)
    tree.links.new(group_node.outputs['Shader'], output.inputs['Surface'])

    # The color atlas carries per-texel opacity in its alpha channel (HeroForge
    # uses it as part of the physical alpha). Only transparent surfaces get it:
    # on opaque paints the atlas alpha is empty padding and would punch holes
    # in clothing.
    if transparent and 'Base Color' in feeds and feeds['Base Color'][0] is not None:
        source = feeds['Base Color'][0].node
        if source.type == 'TEX_IMAGE' and 'Alpha' in source.outputs:
            alpha_input = group_node.inputs['Alpha']
            mul = tree.nodes.new('ShaderNodeMath')
            mul.name = 'HF Alpha Tex Mul'
            mul.operation = 'MULTIPLY'
            mul.location = (group_node.location.x - 220, group_node.location.y - 420)
            if alpha_input.is_linked:
                tree.links.new(alpha_input.links[0].from_socket, mul.inputs[0])
            else:
                mul.inputs[0].default_value = alpha_input.default_value
            tree.links.new(source.outputs['Alpha'], mul.inputs[1])
            for link in list(alpha_input.links):
                tree.links.remove(link)
            tree.links.new(mul.outputs[0], alpha_input)

    # Alpha needs a blended render method in EEVEE Next - but only truly
    # transparent surfaces: marking everything blended makes the empty atlas
    # regions of opaque clothes see-through.
    if hasattr(mat, 'surface_render_method') and transparent:
        mat.surface_render_method = 'BLENDED'
    return True


def used_materials():
    used = set()
    for obj in bpy.context.scene.objects:
        if obj.type != 'MESH':
            continue
        for slot in obj.material_slots:
            if slot.material:
                used.add(slot.material)
    return used


def show_material_preview():
    """Switch Solid-shaded 3D viewports to Material Preview.

    Shader nodes are not evaluated in Solid mode, so the look would otherwise
    be invisible right after applying it. Every window is scanned, not just
    the active screen (Scripting workspace, floating windows, ...).
    """
    screens = []
    window_manager = getattr(bpy.context, 'window_manager', None)
    if window_manager:
        for window in window_manager.windows:
            if window.screen and window.screen not in screens:
                screens.append(window.screen)
    screen = getattr(bpy.context, 'screen', None)
    if screen and screen not in screens:
        screens.append(screen)
    for scr in getattr(bpy.data, 'screens', []):
        if scr not in screens:
            screens.append(scr)

    seen = 0
    changed = 0
    for scr in screens:
        for area in scr.areas:
            if area.type != 'VIEW_3D':
                continue
            for space in area.spaces:
                if space.type != 'VIEW_3D':
                    continue
                seen += 1
                if space.shading.type in ('SOLID', 'WIREFRAME'):
                    space.shading.type = 'MATERIAL'
                    changed += 1
    print(f'[Herosaver Plugin] viewports seen {seen}, switched to Material Preview {changed}')


def use_hf_view_transform():
    """HeroForge's preview is vivid - AgX mutes the paint colors badly."""
    settings = bpy.context.scene.view_settings
    # HeroForge's preview exposure is brighter than Blender's default; the
    # lift also softens the cel contrast together with CEL_AMBIENT/LIT_LEVEL.
    settings.exposure = 0.6
    for name in ('Khronos PBR Neutral', 'Filmic', 'Standard'):
        try:
            settings.view_transform = name
        except TypeError:
            continue
        print(f'[Herosaver Plugin] view transform: {name}')
        return name
    return settings.view_transform


def glow_source():
    """The light that drives the green glow: HF_Glow, else the strongest point lamp."""
    lights = [o for o in bpy.context.scene.objects if o.type == 'LIGHT' and o.data.type == 'POINT']
    if not lights:
        return None
    return next((o for o in lights if o.name.startswith('HF_Glow')),
                max(lights, key=lambda o: o.data.energy))


def apply_all():
    _PAINT_ALPHA.clear()
    group = build_group()
    light_dir = sun_direction()
    glow = glow_source()
    glow_pos = tuple(glow.matrix_world.translation) if glow else (0.0, 0.0, 0.0)
    glow_color = tuple(glow.data.color) + (1.0,) if glow else (0.0, 0.0, 0.0, 1.0)
    applied = 0
    for mat in used_materials():
        if apply_to_material(mat, group, light_dir, glow_pos, glow_color):
            applied += 1
    use_hf_view_transform()
    show_material_preview()
    print(f'[Herosaver Plugin] HeroForge Look applied to {applied} material(s)')
    # Diagnostic: a painted material whose Base Color is not linked would show
    # as flat white, so say it out loud instead of leaving it to guesswork.
    unlinked = []
    for mat in used_materials():
        for n in mat.node_tree.nodes if mat.use_nodes else []:
            if n.type == 'GROUP' and n.node_tree == group and not n.inputs['Base Color'].is_linked:
                unlinked.append(mat.name)
    if unlinked:
        print(f'[Herosaver Plugin] {len(unlinked)} material(s) without a base color link: {", ".join(unlinked[:8])}')
    return applied


def compositor_tree(scene):
    """The compositor node tree for both Blender 4.x and 5.x APIs."""
    tree = getattr(scene, 'compositing_node_group', None)
    if tree is None and hasattr(scene, 'node_tree'):
        scene.use_nodes = True
        tree = scene.node_tree
    if tree is None:
        tree = bpy.data.node_groups.new('Compositor', 'CompositorNodeTree')
        scene.compositing_node_group = tree
    return tree


def setup_bloom(threshold=0.55, size=7.0, strength=0.55):
    """Bloom pass matching HeroForge's post (renders only).

    HeroForge's bloom is capped (bloomMaxBrightness 0.66): the glow adds color
    around emissive parts instead of blowing them out to white. The threshold
    stays above normal lit diffuse (~1) so only actual emissive glow blooms;
    at 0.3 the glare pass smeared every brightly lit surface.
    """
    tree = compositor_tree(bpy.context.scene)

    render_layers = next((n for n in tree.nodes if n.type == 'R_LAYERS'), None)
    if not render_layers:
        render_layers = tree.nodes.new('CompositorNodeRLayers')
    output = next((n for n in tree.nodes if n.type in ('GROUP_OUTPUT', 'COMPOSITE')), None)
    if not output:
        try:
            output = tree.nodes.new('NodeGroupOutput')
        except RuntimeError:
            output = tree.nodes.new('CompositorNodeComposite')
    # Blender 5.x composites a node group through its interface: a Group
    # Output without an output socket in the interface is ignored and the
    # bloom silently disappears from renders.
    if output.type == 'GROUP_OUTPUT' and not any(
            getattr(s, 'in_out', '') == 'OUTPUT' for s in tree.interface.items_tree):
        tree.interface.new_socket('Image', in_out='OUTPUT', socket_type='NodeSocketColor')
    if any(n.type == 'GLARE' for n in tree.nodes):
        return False

    glare = tree.nodes.new('CompositorNodeGlare')
    glare.location = (300, 200)
    # Blender 4.x exposes these as properties, 5.x as sockets - set both.
    try:
        glare.glare_type = 'FOG_GLOW'
        glare.quality = 'HIGH'
        glare.threshold = threshold
        glare.size = int(round(size))
    except (AttributeError, TypeError):
        pass
    try:
        glare.inputs['Type'].default_value = 'Fog Glow'
        glare.inputs['Quality'].default_value = 'High'
        glare.inputs['Threshold'].default_value = threshold
        glare.inputs['Strength'].default_value = strength
        glare.inputs['Size'].default_value = size
        glare.inputs['Saturation'].default_value = 1.1
        glare.inputs['Smoothness'].default_value = 0.5
    except (KeyError, TypeError, AttributeError, ValueError):
        pass

    tree.links.new(render_layers.outputs['Image'], glare.inputs['Image'])
    if output.type == 'GROUP_OUTPUT':
        tree.links.new(glare.outputs['Image'], output.inputs[0])
    else:
        tree.links.new(glare.outputs['Image'], output.inputs['Image'])
    print(f'[Herosaver Plugin] bloom set up (threshold {threshold}, size {size})')
    return True


# ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ Add-on registration ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡ÃŽâ€œÃƒÂ¶Ãƒâ€¡

class HEROSAVER_OT_apply_look(bpy.types.Operator):
    bl_idname = 'herosaver.apply_look'
    bl_label = 'Apply HeroForge Look'
    bl_description = 'Rebuild each material as a two-tone cel shader matching the HeroForge preview'
    bl_options = {'REGISTER', 'UNDO'}

    def execute(self, context):
        count = apply_all()
        self.report({'INFO'}, f'HeroForge Look applied to {count} material(s)')
        return {'FINISHED'}


class HEROSAVER_OT_setup_bloom(bpy.types.Operator):
    bl_idname = 'herosaver.setup_bloom'
    bl_label = 'Setup HeroForge Bloom'
    bl_description = 'Add the bloom/glare pass to the compositor (applies to renders, not the viewport)'
    bl_options = {'REGISTER', 'UNDO'}

    def execute(self, context):
        changed = setup_bloom()
        self.report({'INFO'}, 'Bloom added' if changed else 'Bloom pass already present')
        return {'FINISHED'}


class HEROSAVER_PT_panel(bpy.types.Panel):
    bl_label = 'Herosaver Plugin'
    bl_idname = 'HEROSAVER_PT_panel'
    bl_space_type = 'VIEW_3D'
    bl_region_type = 'UI'
    bl_category = 'Herosaver'

    def draw(self, context):
        layout = self.layout
        layout.operator('herosaver.apply_look', text='Apply HeroForge Look')
        layout.operator('herosaver.setup_bloom', text='Setup HeroForge Bloom')


CLASSES = (HEROSAVER_OT_apply_look, HEROSAVER_OT_setup_bloom, HEROSAVER_PT_panel)


def register():
    for cls in CLASSES:
        bpy.utils.register_class(cls)


def unregister():
    for cls in reversed(CLASSES):
        bpy.utils.unregister_class(cls)


if __name__ == '__main__':
    # Running from the Scripting workspace: apply immediately.
    try:
        register()
    except ValueError:
        pass
    apply_all()
    setup_bloom()
