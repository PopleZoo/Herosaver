bl_info = {
    'name': 'Herosaver Plugin',
    'author': 'PopleZoo',
    'version': (2, 1, 0),
    'blender': (4, 2, 0),
    'location': 'View3D > Sidebar > Herosaver',
    'description': 'Painterly shader and Kuwahara compositor pass for Herosaver GLB imports',
    'category': 'Material'
}

"""Painterly treatment for Herosaver GLB imports.

Based on the workflow from Comfee Mug's "Arcane Male Body" tutorial:
  - hand-painted texture as the base
  - noise-distorted UVs so the texture wobbles like brush strokes
  - color ramps shaping the shading response
  - a Kuwahara filter in the compositor for the painterly finish

Install (Blender 4.2+ / 5.x):
  Edit > Preferences > Add-ons > dropdown (top right) > Install from Disk...
  pick this file, then enable "Herosaver Plugin".

Usage:
  1. Import a Herosaver GLB (File > Import > glTF).
  2. 3D viewport sidebar (N) > Herosaver tab:
     - "Apply Herosaver Paint" wraps every material in an editable
       "Herosaver Paint" node group and distorts the texture UVs with noise.
     - "Setup Painterly Compositor" adds a Kuwahara + mix pass to the
       compositor (applies to renders, F12 - not the viewport preview).
"""

import bpy

GROUP_NAME = 'Herosaver Paint'

# Per-family tweaks keyed by words that appear in the material names exported
# by Herosaver (material names are HeroForge paint names).
FAMILY_HINTS = [
    (('metal', 'steel', 'bronze', 'gold', 'silver', 'iron', 'chrome', 'copper'), dict(rim=0.5, sat=1.0, rough=0.25, distort=0.02)),
    (('skin', 'flesh', 'tone'), dict(rim=0.25, sat=1.05, rough=0.55, distort=0.035)),
    (('hair',), dict(rim=0.4, sat=1.1, rough=0.4, distort=0.03)),
    (('leather', 'cloth', 'fabric', 'silk', 'cashmere', 'wool'), dict(rim=0.15, sat=1.05, rough=0.85, distort=0.02)),
]


def family_settings(name):
    lowered = name.lower()
    for words, settings in FAMILY_HINTS:
        if any(w in lowered for w in words):
            return settings
    return dict(rim=0.3, sat=1.05, rough=0.6, distort=0.025)


def build_group():
    existing = bpy.data.node_groups.get(GROUP_NAME)
    if existing:
        return existing

    group = bpy.data.node_groups.new(GROUP_NAME, 'ShaderNodeTree')
    group.interface.new_socket('Base Color', in_out='INPUT', socket_type='NodeSocketColor')
    group.interface.new_socket('Metallic', in_out='INPUT', socket_type='NodeSocketFloat')
    group.interface.new_socket('Roughness', in_out='INPUT', socket_type='NodeSocketFloat')
    group.interface.new_socket('Sheen', in_out='INPUT', socket_type='NodeSocketFloat')
    group.interface.new_socket('Alpha', in_out='INPUT', socket_type='NodeSocketFloat')
    group.interface.new_socket('Emission Color', in_out='INPUT', socket_type='NodeSocketColor')
    group.interface.new_socket('Emission Strength', in_out='INPUT', socket_type='NodeSocketFloat')
    group.interface.new_socket('Rim Strength', in_out='INPUT', socket_type='NodeSocketFloat')
    group.interface.new_socket('Saturation', in_out='INPUT', socket_type='NodeSocketFloat')
    group.interface.new_socket('Shader', in_out='OUTPUT', socket_type='NodeSocketShader')

    nodes = group.nodes
    links = group.links

    def node(kind, x, y, **props):
        n = nodes.new(kind)
        n.location = (x, y)
        for k, v in props.items():
            setattr(n, k, v)
        return n

    group_in = node('NodeGroupInput', -900, 0)
    group_out = node('NodeGroupOutput', 700, 0)

    # Painterly hue variation driven by a noise texture.
    noise = node('ShaderNodeTexNoise', -700, 300, noise_dimensions='3D')
    noise.inputs['Scale'].default_value = 7.0
    noise.inputs['Detail'].default_value = 3.0

    hue_shift = node('ShaderNodeMapRange', -500, 300)
    hue_shift.inputs['From Min'].default_value = 0.0
    hue_shift.inputs['From Max'].default_value = 1.0
    hue_shift.inputs['To Min'].default_value = 0.485
    hue_shift.inputs['To Max'].default_value = 0.515
    links.new(noise.outputs['Fac'], hue_shift.inputs['Value'])

    hsv = node('ShaderNodeHueSaturation', -300, 200)
    hsv.inputs['Saturation'].default_value = 1.05
    links.new(group_in.outputs['Saturation'], hsv.inputs['Saturation'])
    links.new(hue_shift.outputs['Result'], hsv.inputs['Hue'])
    links.new(group_in.outputs['Base Color'], hsv.inputs['Color'])

    # Brush-texture bump.
    bump = node('ShaderNodeBump', -300, -100)
    bump.inputs['Strength'].default_value = 0.08
    bump.inputs['Distance'].default_value = 0.02
    links.new(noise.outputs['Fac'], bump.inputs['Height'])

    principled = node('ShaderNodeBsdfPrincipled', 0, 100)
    links.new(hsv.outputs['Color'], principled.inputs['Base Color'])
    links.new(group_in.outputs['Metallic'], principled.inputs['Metallic'])
    links.new(group_in.outputs['Roughness'], principled.inputs['Roughness'])
    links.new(bump.outputs['Normal'], principled.inputs['Normal'])
    if 'Sheen Weight' in principled.inputs:
        links.new(group_in.outputs['Sheen'], principled.inputs['Sheen Weight'])
    # Keep the GLB's transparency and glow - dropping them turned glass, gems
    # and glowing paints into plain opaque materials.
    if 'Alpha' in principled.inputs:
        links.new(group_in.outputs['Alpha'], principled.inputs['Alpha'])
    if 'Emission Color' in principled.inputs:
        links.new(group_in.outputs['Emission Color'], principled.inputs['Emission Color'])
    if 'Emission Strength' in principled.inputs:
        links.new(group_in.outputs['Emission Strength'], principled.inputs['Emission Strength'])

    # Fresnel rim light.
    layer = node('ShaderNodeLayerWeight', -700, -400)
    layer.inputs['Blend'].default_value = 0.3

    rim_ramp = node('ShaderNodeValToRGB', -500, -400)
    rim_ramp.color_ramp.elements[0].position = 0.55
    rim_ramp.color_ramp.elements[0].color = (0, 0, 0, 1)
    rim_ramp.color_ramp.elements[1].position = 0.9
    rim_ramp.color_ramp.elements[1].color = (1, 0.93, 0.85, 1)
    links.new(layer.outputs['Facing'], rim_ramp.inputs['Fac'])

    rim_strength = node('ShaderNodeMath', -300, -400, operation='MULTIPLY')
    links.new(rim_ramp.outputs['Color'], rim_strength.inputs[0])
    links.new(group_in.outputs['Rim Strength'], rim_strength.inputs[1])

    rim_emission = node('ShaderNodeEmission', 0, -300)
    links.new(rim_strength.outputs['Value'], rim_emission.inputs['Strength'])
    rim_emission.inputs['Color'].default_value = (1, 0.93, 0.85, 1)

    add = node('ShaderNodeAddShader', 400, 0)
    links.new(principled.outputs['BSDF'], add.inputs[0])
    links.new(rim_emission.outputs['Emission'], add.inputs[1])

    links.new(add.outputs['Shader'], group_out.inputs['Shader'])

    return group


def add_uv_distortion(tree, texture, amount, scale):
    """Wobble the texture lookup with noise (the tutorial's brush-stroke UVs)."""
    texcoord = tree.nodes.new('ShaderNodeTexCoord')
    texcoord.location = (texture.location.x - 700, texture.location.y)

    noise = tree.nodes.new('ShaderNodeTexNoise')
    noise.location = (texture.location.x - 700, texture.location.y - 200)
    noise.inputs['Scale'].default_value = scale
    noise.inputs['Detail'].default_value = 4.0

    subtract = tree.nodes.new('ShaderNodeVectorMath')
    subtract.operation = 'SUBTRACT'
    subtract.location = (texture.location.x - 500, texture.location.y - 200)
    subtract.inputs[1].default_value = (0.5, 0.5, 0.5)

    multiply = tree.nodes.new('ShaderNodeVectorMath')
    multiply.operation = 'MULTIPLY'
    multiply.location = (texture.location.x - 350, texture.location.y - 200)
    multiply.inputs[1].default_value = (amount, amount, 0.0)

    add = tree.nodes.new('ShaderNodeVectorMath')
    add.operation = 'ADD'
    add.location = (texture.location.x - 200, texture.location.y)

    tree.links.new(noise.outputs['Color'], subtract.inputs[0])
    tree.links.new(subtract.outputs['Vector'], multiply.inputs[0])
    tree.links.new(texcoord.outputs['UV'], add.inputs[0])
    tree.links.new(multiply.outputs['Vector'], add.inputs[1])
    tree.links.new(add.outputs['Vector'], texture.inputs['Vector'])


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

    base = None
    for link in tree.links:
        if link.to_node == principled and link.to_socket.name == 'Base Color':
            base = link.from_socket
            break

    alpha_link, alpha_value = socket_feed(tree, principled, 'Alpha')
    emit_link, emit_value = socket_feed(tree, principled, 'Emission Color')
    strength_link, strength_value = socket_feed(tree, principled, 'Emission Strength')

    settings = family_settings(mat.name)

    # Distort the UVs feeding the base color texture.
    if base and base.node.type == 'TEX_IMAGE' and not any(
        n.type == 'VECT_MATH' and n.operation == 'ADD' and n.inputs[0].links and n.inputs[0].links[0].from_node.type == 'TEX_COORD'
        for n in tree.nodes
    ):
        add_uv_distortion(tree, base.node, settings['distort'], 9.0)

    group_node = tree.nodes.new('ShaderNodeGroup')
    group_node.node_tree = group
    group_node.location = (principled.location.x, principled.location.y - 260)
    group_node.label = GROUP_NAME

    if base:
        tree.links.new(base, group_node.inputs['Base Color'])
    else:
        group_node.inputs['Base Color'].default_value = principled.inputs['Base Color'].default_value
    group_node.inputs['Metallic'].default_value = principled.inputs['Metallic'].default_value
    group_node.inputs['Roughness'].default_value = min(settings['rough'], max(principled.inputs['Roughness'].default_value, 0.05))
    group_node.inputs['Sheen'].default_value = principled.inputs['Sheen Weight'].default_value if 'Sheen Weight' in principled.inputs else 0
    group_node.inputs['Rim Strength'].default_value = settings['rim']
    group_node.inputs['Saturation'].default_value = settings['sat']

    def feed(group_input, link, value):
        if link is not None:
            tree.links.new(link, group_node.inputs[group_input])
        elif value is not None:
            group_node.inputs[group_input].default_value = value

    feed('Alpha', alpha_link, alpha_value)
    feed('Emission Color', emit_link, emit_value)
    feed('Emission Strength', strength_link, strength_value)

    for link in list(tree.links):
        if link.to_node == output and link.to_socket.name == 'Surface':
            tree.links.remove(link)
    tree.links.new(group_node.outputs['Shader'], output.inputs['Surface'])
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


def apply_all():
    group = build_group()
    applied = 0
    for mat in used_materials():
        if apply_to_material(mat, group):
            applied += 1
    print(f'[Herosaver Plugin] applied to {applied} material(s)')
    return applied


def setup_compositor(mix=0.65, size=6):
    """Kuwahara + mix + glare pass for the painterly finish (renders only).

    Blender 5.x compositing lives in scene.compositing_node_group (a node
    tree) with a NodeGroupOutput as the final output - the old
    scene.node_tree / Composite node no longer exists.
    """
    scene = bpy.context.scene
    tree = scene.compositing_node_group
    if tree is None:
        tree = bpy.data.node_groups.new('Compositor', 'CompositorNodeTree')
        scene.compositing_node_group = tree

    render_layers = next((n for n in tree.nodes if n.type == 'R_LAYERS'), None)
    if not render_layers:
        render_layers = tree.nodes.new('CompositorNodeRLayers')
    output = next((n for n in tree.nodes if n.type == 'GROUP_OUTPUT'), None)
    if not output:
        output = tree.nodes.new('NodeGroupOutput')
    if any(n.type == 'KUWAHARA' for n in tree.nodes):
        return False

    kuwahara = tree.nodes.new('CompositorNodeKuwahara')
    kuwahara.location = (-200, 200)
    try:
        kuwahara.inputs['Size'].default_value = size
    except (KeyError, TypeError, AttributeError):
        pass

    mix_node = tree.nodes.new('ShaderNodeMixRGB')
    mix_node.location = (100, 200)
    mix_node.inputs['Factor'].default_value = mix

    tree.links.new(render_layers.outputs['Image'], kuwahara.inputs['Image'])
    tree.links.new(render_layers.outputs['Image'], mix_node.inputs['Color1'])
    tree.links.new(kuwahara.outputs['Image'], mix_node.inputs['Color2'])

    # Bloom on top: glowing parts are only vivid with a glare pass.
    glare = tree.nodes.new('CompositorNodeGlare')
    glare.location = (300, 200)
    try:
        glare.inputs['Type'].default_value = 'Fog Glow'
        glare.inputs['Quality'].default_value = 'High'
        glare.inputs['Threshold'].default_value = 1.0
        glare.inputs['Size'].default_value = 8
    except (KeyError, TypeError, AttributeError, ValueError):
        pass

    tree.links.new(mix_node.outputs['Color'], glare.inputs['Image'])
    tree.links.new(glare.outputs['Image'], output.inputs[0])
    print(f'[Herosaver Plugin] compositor set up (Kuwahara size {size}, mix {mix}, glare)')
    return True


# ─── Add-on registration ──────────────────────────────────────────────────

class HEROSAVER_OT_apply_paint(bpy.types.Operator):
    bl_idname = 'herosaver.apply_paint'
    bl_label = 'Apply Herosaver Paint'
    bl_description = 'Wrap every material in a painterly shader with noise-distorted UVs'
    bl_options = {'REGISTER', 'UNDO'}

    def execute(self, context):
        count = apply_all()
        self.report({'INFO'}, f'Herosaver Paint applied to {count} material(s)')
        return {'FINISHED'}


class HEROSAVER_OT_setup_compositor(bpy.types.Operator):
    bl_idname = 'herosaver.setup_compositor'
    bl_label = 'Setup Painterly Compositor'
    bl_description = 'Add a Kuwahara + mix pass to the compositor (applies to renders, not the viewport)'
    bl_options = {'REGISTER', 'UNDO'}

    def execute(self, context):
        changed = setup_compositor()
        self.report({'INFO'}, 'Compositor updated' if changed else 'Kuwahara pass already present')
        return {'FINISHED'}


class HEROSAVER_PT_panel(bpy.types.Panel):
    bl_label = 'Herosaver Plugin'
    bl_idname = 'HEROSAVER_PT_panel'
    bl_space_type = 'VIEW_3D'
    bl_region_type = 'UI'
    bl_category = 'Herosaver'

    def draw(self, context):
        layout = self.layout
        layout.operator('herosaver.apply_paint', text='Apply Herosaver Paint')
        layout.operator('herosaver.setup_compositor', text='Setup Painterly Compositor')


CLASSES = (HEROSAVER_OT_apply_paint, HEROSAVER_OT_setup_compositor, HEROSAVER_PT_panel)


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
    setup_compositor()
