# Herosaver

Methodology to Save Configuration and STLs from websites using the THREE.JS framework for academic and educational purposes.

Please **Always** think about the **developers** of such websites and try to **support them whenever possible**, as without them, there would be no such tools.

This is based on some ideas from [TeaWithLucas](https://github.com/TeaWithLucas), and refined by [reformagus](https://github.com/reformagus/Herosaver).


## Tampermonkey

Install [Tampermonkey](https://www.tampermonkey.net/) (Chrome, Firefox, Edge, Safari) or any compatible userscript manager, then:

### One-click install

With Tampermonkey installed, click the link below. Tampermonkey will detect the `.user.js` file and open its install screen automatically:

**[➜ Install Herosaver userscript](https://raw.githubusercontent.com/PopleZoo/Herosaver/master/dist/herosaver.user.js)**

It is restricted to HeroForge (`@match *://*.heroforge.com/*`). After installing, you can edit the `@match` line in the Tampermonkey dashboard if you need to use it on another site.

### Manual install

Alternatively, open the Tampermonkey dashboard, click **Create a new script**, and paste the contents of [`dist/herosaver.user.js`](dist/herosaver.user.js), then save (`Ctrl/Cmd + S`).

### Usage

Go to the target page and use either the on-page Herosaver panel (bottom-right) or the Tampermonkey menu in the toolbar, then click **Save STL**, **Save GLB (materials)**, **Save Textures** or **Save JSON**.

**Save STL** exports the model with the surrounding cube/shell automatically removed. The cube removal runs locally on the exported STL, so no external page is required.  
*Note* - the cube shell is only stripped from the re-exported STL; it is not removed from the live web app preview.

**Save GLB (materials)** exports the model (cube removed) as a `.glb` (glTF binary) directly from HeroForge's meshes: one primitive per mesh with its original index buffer, authored normals and UVs preserved (skinning/morphs and the current pose baked in), and a per-part material whose textures are cropped from HeroForge's baked atlases (color, metallic/roughness repacked to glTF packing, emissive, occlusion) plus the paint's own PBR scalars and surface family (`hfSurface` extras). No subdivision or part offsetting is applied — the geometry is the preview geometry. Import it with File → Import → glTF, then each part can get its own shader in Blender.

The GLB export bakes the procedurally generated eye iris/sclera into the eye regions of the atlas (an approximation of the eye shader), so the exported eyes show an iris instead of a flat eyeball.

## Blender add-on (Herosaver Plugin)

HeroForge's preview look comes from a custom real-time shader that glTF cannot carry, so the exporter and the add-on split the work: the userscript ships everything the data can express (geometry, atlas UVs, per-paint materials, metallic/roughness/sheen, emission, alpha for glass/gems/flames, occlusion, surface family) and [`tools/herosaver_plugin.py`](tools/herosaver_plugin.py) rebuilds HeroForge's actual shading model in Blender:

- two-tone cel banding with HeroForge's own constants (terminator at 0.05, ambient floor from celAmbient 0.2 × environment light, 3% desaturation),
- a specular band scaled by metallic and the surface family (`hfSurface` from the GLB's material extras),
- sheen rim, emission and alpha kept from the GLB,
- HeroForge-style bloom in the compositor.

Install: **Edit → Preferences → Add-ons → dropdown (top right) → Install from Disk...**, pick `tools/herosaver_plugin.py`, then enable **Herosaver Plugin**.

Workflow:

1. Export with **Save GLB (materials)** and import the file in Blender (File → Import → glTF).
2. 3D viewport sidebar (`N`) → **Herosaver** tab → **Apply HeroForge Look**: swaps each used material for an editable "HeroForge Look" node group. The band is computed from the surface normal against a key-light direction (seeded from the scene's sun lamp), so a bright HDRI world does not wash the cel bands out.
3. **Setup HeroForge Bloom**: adds the bloom/glare pass to the compositor, so renders (`F12`) get HeroForge's bloom on glowing parts - the viewport preview is unchanged.
