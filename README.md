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

Go to the target page and use either the on-page Herosaver panel (bottom-right) or the Tampermonkey menu in the toolbar, then click **Save STL**, **Save GLB (exact)**, **Save GLB (direct)**, **Save Textures** or **Save JSON**.

**Save STL** exports the model with the surrounding cube/shell automatically removed. The cube removal runs locally on the exported STL, so no external page is required.  
*Note* - the cube shell is only stripped from the re-exported STL; it is not removed from the live web app preview.

**Save GLB (direct)** exports the model (cube removed) as a `.glb` (glTF binary) directly from HeroForge's meshes: one primitive per mesh with its original index buffer, authored normals and UVs preserved (skinning/morphs and the current pose baked in), and a per-part material whose textures are cropped from HeroForge's baked atlases (color, metallic/roughness repacked to glTF packing, emissive, occlusion) plus the paint's own PBR scalars and surface family (`hfSurface` extras). No subdivision or part offsetting is applied — the geometry is the preview geometry. Import it with File → Import → glTF, then each part can get its own shader in Blender.

The GLB export bakes the procedurally generated eye iris/sclera into the eye regions of the atlas (an approximation of the eye shader), so the exported eyes show an iris instead of a flat eyeball.

**Save GLB (exact)** (panel/menu button, also `saveGlbExact()` in the dev console) serializes the preview scene as-is (shared atlases sampled via `KHR_texture_transform`, no crops or paint splitting) and downloads a `*_exact.glb`.

## Bridge (agent debugging)

`tools/bridge-server.js` + `tools/herosaver-bridge.user.js` form a loopback-only debugging bridge: the userscript polls a local Node server and executes queued commands in the HeroForge page context (inspect `CK` scene/bake/uniforms, arm network logging, run arbitrary snippets, trigger exports). Start it with `node tools/bridge-server.js`, install the bridge userscript in Tampermonkey, open the character editor, then queue commands with curl, e.g. `curl -X POST http://127.0.0.1:8765/command -H "content-type: application/json" -d '{"action":"status"}'` and poll `/result?id=…`. Actions: `status`, `meshes`, `uniforms`, `bake`, `decals`, `netlog`, `exportDirect`, `exportExact`, plus arbitrary `{code}` snippets. The server executes whatever local processes ask it to run in your logged-in tab — stop it (Ctrl+C) when done.
