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

Go to the target page and use either the on-page Herosaver panel (bottom-right) or the Tampermonkey menu in the toolbar, then click **Save STL**, **Save OBJ**, **Save Textures** or **Save JSON**.

**Save STL** exports the model with the surrounding cube/shell automatically removed. The cube removal runs locally on the exported STL, so no external page is required.  
*Note* - the cube shell is only stripped from the re-exported STL; it is not removed from the live web app preview.

**Save OBJ** exports the model (cube removed) as OBJ + MTL + the baked color atlas PNG (`<name>_colorAtlas.png`). The OBJ keeps the character's UVs and smoothed normals, and the MTL references the atlas, so importing the OBJ in Blender brings the model in with a textured material already assigned. Keep all three files in the same folder. If your browser asks to allow multiple downloads, accept it.

**Save OBJ (colors)** downloads a zip with the OBJ split into one material per baked color group, the MTL, the full atlas, and one PNG per color group (only that group's texels). Handy for assigning a different shader to each color family in Blender.

**Save GLB** exports the model (cube removed) as a single `.glb` (glTF binary) with the base color atlas, a metallic/roughness map repacked from HeroForge's physical atlas, and the sheen map (`KHR_materials_sheen`) - so metals, plastic, flesh and cloth respond like they do in the app. Import it with File → Import → glTF. Alpha/transparency is not carried.

The OBJ export bakes the procedurally generated eye iris/sclera into the eye regions of the atlas (an approximation of the eye shader), so the exported eyes show an iris instead of a flat eyeball.
