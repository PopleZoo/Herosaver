bl_info = {
    'name': 'Herosaver Plugin',
    'author': 'PopleZoo',
    'version': (3, 0, 0),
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

  The look is an EEVEE shader (Shader to RGB) - the operator switches the
  render engine to EEVEE if needed.
"""

import bpy

GROUP_NAME = 'HeroForge Look'

# HeroForge's look constants (from their shipped settings).
CEL_AMBIENT = 0.2
CEL_FADE = 0.05
CEL_DESAT = 0.03

# Per-surface tweaks, keyed by the surface family. The exporter writes the
# family into the material's glTF extras (hfSurface), which Blender imports as
# a material custom property.
SURFACE_SPEC = {
    'metal': 0.6,
    'gem': 1.0,
    'glass': 1.0,
    'eye': 0.4,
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


def build_group():
    existing = bpy.data.node_groups.get(GROUP_NAME)
    if existing:
        return existing

    group = bpy.data.node_groups.new(GROUP_NAME, 'ShaderNodeTree')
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

    # ── Lighting signal ────────────────────────────────────────────────
    # A white diffuse BSDF rendered to RGB gives the raw lighting term
    # (NdotL * light color), which is then banded like HeroForge does.
    diffuse = node('ShaderNodeBsdfDiffuse', -1400, 300)
    diffuse.inputs['Color'].default_value = (1, 1, 1, 1)
    to_rgb = node('ShaderNodeShaderToRGB', -1200, 300)
    links.new(diffuse.outputs[0], to_rgb.inputs[0])
    bw = node('ShaderNodeRGBToBW', -1050, 300)
    links.new(to_rgb.outputs['Color'], bw.inputs['Color'])

    # band = clamp((lighting - (fade - w)) / (2w)) with w = 0.02
    lower = node('ShaderNodeMath', -1200, 100, operation='SUBTRACT')
    upper = node('ShaderNodeMath', -1200, -50, operation='ADD')
    lower.inputs[1].default_value = 0.02
    upper.inputs[1].default_value = 0.02
    links.new(group_in.outputs['Fade'], lower.inputs[0])
    links.new(group_in.outputs['Fade'], upper.inputs[0])

    band = node('ShaderNodeMapRange', -850, 300, clamp=True)
    links.new(bw.outputs['Val'], band.inputs['Value'])
    links.new(lower.outputs[0], band.inputs['From Min'])
    links.new(upper.outputs[0], band.inputs['From Max'])

    # light level = mix(ambient, 1, band)  (HeroForge's floor under the band)
    level = node('ShaderNodeMixRGB', -650, 300, blend_type='MIX')
    level.inputs['Color2'].default_value = (1, 1, 1, 1)
    links.new(band.outputs['Result'], level.inputs['Fac'])
    links.new(group_in.outputs['Ambient'], level.inputs['Color1'])

    # Slight desaturation, like HeroForge's celColorDesat.
    desat = node('ShaderNodeHueSaturation', -450, 300)
    desat.inputs['Saturation'].default_value = 1.0 - CEL_DESAT
    links.new(group_in.outputs['Base Color'], desat.inputs['Color'])

    # albedo * light level
    lit = node('ShaderNodeMixRGB', -200, 300, blend_type='MULTIPLY')
    lit.inputs['Fac'].default_value = 1.0
    links.new(desat.outputs['Color'], lit.inputs['Color1'])
    links.new(level.outputs['Color'], lit.inputs['Color2'])

    # ── Specular band ─────────────────────────────────────────────────
    glossy = node('ShaderNodeBsdfGlossy', -1400, -100)
    links.new(group_in.outputs['Roughness'], glossy.inputs['Roughness'])
    gloss_rgb = node('ShaderNodeShaderToRGB', -1200, -100)
    links.new(glossy.outputs[0], gloss_rgb.inputs[0])
    gloss_bw = node('ShaderNodeRGBToBW', -1050, -100)
    links.new(gloss_rgb.outputs['Color'], gloss_bw.inputs['Color'])

    gloss_band = node('ShaderNodeMapRange', -850, -100, clamp=True)
    gloss_band.inputs['From Min'].default_value = 0.5
    gloss_band.inputs['From Max'].default_value = 0.75
    links.new(gloss_bw.outputs['Val'], gloss_band.inputs['Value'])

    metal_amount = node('ShaderNodeMath', -650, -100, operation='MULTIPLY')
    links.new(gloss_band.outputs['Result'], metal_amount.inputs[0])
    links.new(group_in.outputs['Metallic'], metal_amount.inputs[1])

    spec_amount = node('ShaderNodeMath', -450, -100, operation='MULTIPLY')
    links.new(metal_amount.outputs[0], spec_amount.inputs[0])
    links.new(group_in.outputs['Specular'], spec_amount.inputs[1])

    spec_color = node('ShaderNodeMixRGB', -200, 100, blend_type='ADD')
    spec_color.inputs['Fac'].default_value = 1.0
    links.new(lit.outputs['Color'], spec_color.inputs['Color1'])
    links.new(spec_amount.outputs[0], spec_color.inputs['Color2'])

    # ── Sheen rim ─────────────────────────────────────────────────────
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
    links.new(group_in.outputs['Sheen'], rim_amount.inputs[1])

    rim_add = node('ShaderNodeMixRGB', 0, -100, blend_type='ADD')
    rim_add.inputs['Fac'].default_value = 1.0
    links.new(spec_color.outputs['Color'], rim_add.inputs['Color1'])
    links.new(rim_amount.outputs[0], rim_add.inputs['Color2'])

    # ── Emission and final shader ─────────────────────────────────────
    toon = node('ShaderNodeEmission', 250, 100)
    links.new(rim_add.outputs['Color'], toon.inputs['Color'])

    glow = node('ShaderNodeEmission', 250, -200)
    links.new(group_in.outputs['Emission Color'], glow.inputs['Color'])
    links.new(group_in.outputs['Emission Strength'], glow.inputs['Strength'])

    add = node('ShaderNodeAddShader', 500, 0)
    links.new(toon.outputs['Emission'], add.inputs[0])
    links.new(glow.outputs['Emission'], add.inputs[1])

    transparent = node('ShaderNodeBsdfTransparent', 500, -250)
    alpha_mix = node('ShaderNodeMixShader', 800, 0)
    links.new(group_in.outputs['Alpha'], alpha_mix.inputs['Fac'])
    links.new(transparent.outputs[0], alpha_mix.inputs[1])
    links.new(add.outputs['Shader'], alpha_mix.inputs[2])

    links.new(alpha_mix.outputs['Shader'], group_out.inputs['Shader'])
    return group


def socket_feed(tree, node, name):
    """The socket's incoming link (from_socket) and its default value, if any."""
    if name not in node.inputs:
        return None, None
    sock = node.inputs[name]
    link = next((l.from_socket for l in tree.links if l.to_node == node and l.to_socket == sock), None)
    return link, sock.default_value


def apply_to_material(mat, group):
    if not mat.use_nodes:
        return False
    tree = mat.node_tree
    principled = next((n for n in tree.nodes if n.type == 'BSDF_PRINCIPLED'), None)
    output = next((n for n in tree.nodes if n.type == 'OUTPUT_MATERIAL'), None)
    if not principled or not output:
        return False
    if any(n.type == 'GROUP' and n.node_tree == group for n in tree.nodes):
        return False

    feeds = {}
    for name in ('Base Color', 'Metallic', 'Roughness', 'Sheen Weight', 'Alpha', 'Emission Color', 'Emission Strength'):
        feeds[name] = socket_feed(tree, principled, name)

    group_node = tree.nodes.new('ShaderNodeGroup')
    group_node.node_tree = group
    group_node.location = (principled.location.x, principled.location.y - 260)
    group_node.label = GROUP_NAME

    def feed(group_input, principled_input):
        link, value = feeds[principled_input]
        if link is not None:
            tree.links.new(link, group_node.inputs[group_input])
        elif value is not None:
            group_node.inputs[group_input].default_value = value

    feed('Base Color', 'Base Color')
    feed('Metallic', 'Metallic')
    feed('Roughness', 'Roughness')
    feed('Sheen', 'Sheen Weight')
    feed('Alpha', 'Alpha')
    feed('Emission Color', 'Emission Color')
    feed('Emission Strength', 'Emission Strength')

    group_node.inputs['Ambient'].default_value = CEL_AMBIENT
    group_node.inputs['Fade'].default_value = CEL_FADE
    group_node.inputs['Specular'].default_value = SURFACE_SPEC.get(surface_of(mat), 0.1)

    for link in list(tree.links):
        if link.to_node == output and link.to_socket.name == 'Surface':
            tree.links.remove(link)
    tree.links.new(group_node.outputs['Shader'], output.inputs['Surface'])

    # Alpha needs a blended render method in EEVEE Next.
    alpha_link, alpha_value = feeds['Alpha']
    if hasattr(mat, 'surface_render_method') and (alpha_link is not None or (alpha_value or 1) < 0.999):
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


def use_eevee():
    """Shader to RGB only works in EEVEE - switch if the file is on Cycles."""
    scene = bpy.context.scene
    engines = [i.identifier for i in bpy.types.RenderSettings.bl_rna.properties['engine'].enum_items]
    eevee = next((e for e in engines if 'EEVEE' in e), None)
    if eevee and scene.render.engine != eevee:
        scene.render.engine = eevee


def apply_all():
    use_eevee()
    group = build_group()
    applied = 0
    for mat in used_materials():
        if apply_to_material(mat, group):
            applied += 1
    print(f'[Herosaver Plugin] HeroForge Look applied to {applied} material(s)')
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


def setup_bloom(threshold=0.8, size=7):
    """Bloom pass matching HeroForge's post (renders only)."""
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
    if any(n.type == 'GLARE' for n in tree.nodes):
        return False

    glare = tree.nodes.new('CompositorNodeGlare')
    glare.location = (300, 200)
    # Blender 4.x exposes these as properties, 5.x as sockets - set both.
    try:
        glare.glare_type = 'FOG_GLOW'
        glare.quality = 'HIGH'
        glare.threshold = threshold
        glare.size = size
    except (AttributeError, TypeError):
        pass
    try:
        glare.inputs['Type'].default_value = 'Fog Glow'
        glare.inputs['Quality'].default_value = 'High'
        glare.inputs['Threshold'].default_value = threshold
        glare.inputs['Size'].default_value = size
    except (KeyError, TypeError, AttributeError, ValueError):
        pass

    tree.links.new(render_layers.outputs['Image'], glare.inputs['Image'])
    if output.type == 'GROUP_OUTPUT':
        tree.links.new(glare.outputs['Image'], output.inputs[0])
    else:
        tree.links.new(glare.outputs['Image'], output.inputs['Image'])
    print(f'[Herosaver Plugin] bloom set up (threshold {threshold}, size {size})')
    return True


# ─── Add-on registration ──────────────────────────────────────────────────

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
