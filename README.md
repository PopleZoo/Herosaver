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

**Save GLB (materials)** exports the model (cube removed) as a `.glb` (glTF binary) split into HeroForge's material families - metal, cloth, skin, hair, leather, gem, bone, ... - each with its own PBR response (metallic/roughness tuned per family) and the shared color atlas. Import it with File → Import → glTF, then each family can get its own shader in Blender.

The GLB export bakes the procedurally generated eye iris/sclera into the eye regions of the atlas (an approximation of the eye shader), so the exported eyes show an iris instead of a flat eyeball.

## Blender add-on (Herosaver Plugin)

HeroForge's look comes from a custom real-time shader that glTF cannot carry, so the exporter and the add-on split the work: the userscript ships everything the data can express (geometry, atlas UVs, per-paint materials, metallic/roughness/sheen, emission, alpha for glass/gems/flames, occlusion), and [`tools/herosaver_plugin.py`](tools/herosaver_plugin.py) rebuilds the stylised shading on top of it in Blender.

Install: **Edit → Preferences → Add-ons → dropdown (top right) → Install from Disk...**, pick `tools/herosaver_plugin.py`, then enable **Herosaver Plugin**.

Workflow:

1. Export with **Save GLB (materials)** and import the file in Blender (File → Import → glTF).
2. 3D viewport sidebar (`N`) → **Herosaver** tab → **Apply Herosaver Paint**: wraps every used material in an editable "Herosaver Paint" node group (noise-distorted UVs for a brush-stroke wobble, painterly hue variation, fresnel rim light) while keeping the GLB's alpha, emission and PBR values.
3. **Setup Painterly Compositor**: adds a Kuwahara filter plus a glare/bloom pass to the compositor, so renders (`F12`) get the painterly finish and glowing parts bloom - the viewport preview is unchanged.
