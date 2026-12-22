bl_info = {
    'name': 'Arcane Paint (Herosaver)',
    'author': 'PopleZoo',
    'version': (1, 0, 0),
    'blender': (4, 2, 0),
    'location': 'View3D > Sidebar > Herosaver',
    'description': 'Wraps Herosaver GLB materials in an Arcane-style painterly shader',
    'category': 'Material'
}

"""Arcane-style painterly shader for Herosaver GLB imports.

Install (Blender 4.2+ / 5.x):
  Edit > Preferences > Add-ons > dropdown (top right) > Install from Disk...
  pick this file, then enable "Arcane Paint (Herosaver)".

Usage:
  1. Import a Herosaver GLB (File > Import > glTF).
  2. Open the 3D viewport sidebar (N) > Herosaver tab > Apply Arcane Paint.

It can also still be run directly from the Scripting workspace (Run Script).

Every material that uses an image texture gets wrapped in an "Arcane Paint"
node group: the texture is kept as base color, with a subtle painterly hue
variation, a brush-like bump, a fresnel rim light, and the material's imported
metallic/roughness/sheen values preserved. The group is a normal node you can
open and tweak.
"""

import bpy

GROUP_NAME = 'Arcane Paint'

# Per-family tweaks keyed by words that appear in the material names exported
# by Herosaver (material names are HeroForge paint names).
FAMILY_HINTS = [
    (('metal', 'steel', 'bronze', 'gold', 'silver', 'iron', 'chrome', 'copper'), dict(rim=0.5, sat=1.0, rough=0.25)),
    (('skin', 'flesh', 'tone'), dict(rim=0.25, sat=1.05, rough=0.55)),
    (('hair',), dict(rim=0.4, sat=1.1, rough=0.4)),
    (('leather', 'cloth', 'fabric', 'silk', 'cashmere', 'wool'), dict(rim=0.15, sat=1.05, rough=0.85)),
]


def family_settings(name):
    lowered = name.lower()
    for words, settings in FAMILY_HINTS:
        if any(w in lowered for w in words):
            return settings
    return dict(rim=0.3, sat=1.05, rough=0.6)


def build_group():
    existing = bpy.data.node_groups.get(GROUP_NAME)
    if existing:
        return existing

    group = bpy.data.node_groups.new(GROUP_NAME, 'ShaderNodeTree')
    group.interface.new_socket('Base Color', in_out='INPUT', socket_type='NodeSocketColor')
    group.interface.new_socket('Metallic', in_out='INPUT', socket_type='NodeSocketFloat')
    group.interface.new_socket('Roughness', in_out='INPUT', socket_type='NodeSocketFloat')
    group.interface.new_socket('Sheen', in_out='INPUT', socket_type='NodeSocketFloat')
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

    settings = family_settings(mat.name)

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

    for link in list(tree.links):
        if link.to_node == output and link.to_socket.name == 'Surface':
            tree.links.remove(link)
    tree.links.new(group_node.outputs['Shader'], output.inputs['Surface'])
    return True


def apply_all():
    group = build_group()
    applied = 0
    for mat in bpy.data.materials:
        if apply_to_material(mat, group):
            applied += 1
    print(f'[Arcane Paint] applied to {applied} material(s)')
    return applied


# ─── Add-on registration ──────────────────────────────────────────────────

class ARCANE_OT_apply_paint(bpy.types.Operator):
    bl_idname = 'arcane.apply_paint'
    bl_label = 'Apply Arcane Paint'
    bl_description = 'Wrap every material in an Arcane-style painterly shader'
    bl_options = {'REGISTER', 'UNDO'}

    def execute(self, context):
        count = apply_all()
        self.report({'INFO'}, f'Arcane Paint applied to {count} material(s)')
        return {'FINISHED'}


class ARCANE_PT_panel(bpy.types.Panel):
    bl_label = 'Arcane Paint'
    bl_idname = 'ARCANE_PT_panel'
    bl_space_type = 'VIEW_3D'
    bl_region_type = 'UI'
    bl_category = 'Herosaver'

    def draw(self, context):
        self.layout.operator('arcane.apply_paint', text='Apply Arcane Paint')


CLASSES = (ARCANE_OT_apply_paint, ARCANE_PT_panel)


def register():
    for cls in CLASSES:
        bpy.utils.register_class(cls)


def unregister():
    for cls in reversed(CLASSES):
        bpy.utils.unregister_class(cls)


if __name__ == '__main__':
    # Running from the Scripting workspace: apply immediately.
    if 'register' in globals() and hasattr(bpy.types, 'Operator'):
        try:
            register()
        except ValueError:
            pass
    apply_all()
