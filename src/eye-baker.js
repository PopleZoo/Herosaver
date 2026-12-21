// HeroForge generates the eye iris/sclera procedurally at display time (see
// the eye shader: irisAndDistanceTexture + scleraTexture + iris/sclera color
// uniforms), so the color atlas only stores a flat eyeball. This module
// reproduces that logic at export time and paints the result into the eye
// rects of the saved atlas, so the exported model shows a proper iris.
//
// The iris pattern, pupil and color ramp come straight from HeroForge's own
// textures and uniforms; the limbus and sclera falloffs are approximated
// because the exact shader terms weren't recoverable from the filtered source.

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))
const mix = (a, b, t) => a + (b - a) * t
const mix3 = (a, b, t) => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)]
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}

// v = 0 is the first stored row (HeroForge's eye textures sample that way).
const sample = (img, u, v) => {
  const x = clamp(Math.floor(u * img.width), 0, img.width - 1)
  const y = clamp(Math.floor(v * img.height), 0, img.height - 1)
  const o = (y * img.width + x) * 4
  return [img.data[o] / 255, img.data[o + 1] / 255, img.data[o + 2] / 255, img.data[o + 3] / 255]
}

// ctx: 2D context of the color atlas canvas (stored with v = 0 at the top row,
// so a rect [ox, oy, sx, sy] starts at pixel row oy * height).
// eyes: [{ rect, iris, sclera, uniforms }] where iris/sclera are { width,
// height, data } RGBA pixel dumps and uniforms holds the shader color values.
export const bakeEyesIntoAtlas = (ctx, atlasWidth, atlasHeight, eyes) => {
  for (const { rect, iris, sclera, uniforms: u } of eyes) {
    const [ox, oy, sx, sy] = rect
    const x0 = Math.round(ox * atlasWidth)
    const y0 = Math.round(oy * atlasHeight)
    const w = Math.round(sx * atlasWidth)
    const h = Math.round(sy * atlasHeight)
    if (w <= 0 || h <= 0) continue

    const image = ctx.getImageData(x0, y0, w, h)
    const d = image.data
    const cos = Math.cos(u.irisRotate)
    const sin = Math.sin(u.irisRotate)

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        // The mesh's own UV, recovered from the atlas rect mapping.
        const vUv = [(x + 0.5) / w, (y + 0.5) / h]

        // Sclera (approximated): the sclera texture is dark at the rims and
        // bright in the center, so use it as a 3-stop gradient from
        // sclera0 (rim) through sclera1 to sclera2 (center).
        const scleraTex = sample(sclera, vUv[0], vUv[1])[0]
        let rgb = scleraTex < 0.5
          ? mix3(u.sclera0, u.sclera1, scleraTex * 2)
          : mix3(u.sclera1, u.sclera2, (scleraTex - 0.5) * 2)

        // Iris: same UV math as the shader, but with the iris diameter set to
        // 0.28 of the eyeball (HeroForge's irisSize uniform is 0.24; 0.28
        // reads better against the sclera in exports).
        const irisSize = 0.28
        const du = vUv[0] - 0.5
        const dv = vUv[1] - 0.5
        const iu = (cos * du + sin * dv) / irisSize + 0.5
        const iv = (-sin * du + cos * dv) / irisSize + 0.5

        if (iu > 0 && iu < 1 && iv > 0 && iv < 1) {
          // Top half of the texture is the iris ramp, bottom half the distance field.
          const ramp = sample(iris, iu, iv * 0.5)
          const r = ramp[0]
          const rad = Math.hypot(iu - 0.5, iv - 0.5) * 2 // 0 at the pupil, 1 at the tile edge

          // The shader blends by the ramp's alpha, but that channel doesn't
          // survive the canvas readback (it comes back fully opaque), so the
          // iris mask is approximated radially: solid across the iris, fading
          // out at the limbus.
          const limbusBlend = smoothstep(0.75, 1.0, rad)
          const w0 = clamp(1 - 2 * r, 0, 1)
          const w1 = clamp(1 - Math.abs(-2 * r + 1), 0, 1)
          const w2 = clamp(2 * r - 1, 0, 1)
          const irisRgb = [
            u.iris0[0] * w0 + u.iris1[0] * w1 + u.iris2[0] * w2,
            u.iris0[1] * w0 + u.iris1[1] * w1 + u.iris2[1] * w2,
            u.iris0[2] * w0 + u.iris1[2] * w1 + u.iris2[2] * w2
          ]
          const a = (1 - limbusBlend) * smoothstep(1.0, 0.9, rad)
          rgb = mix3(rgb, irisRgb, a)

          // Pupil disc.
          rgb = mix3(rgb, u.pupil, smoothstep(0.38, 0.3, rad))
        }

        const o = (y * w + x) * 4
        d[o] = Math.round(clamp(rgb[0], 0, 1) * 255)
        d[o + 1] = Math.round(clamp(rgb[1], 0, 1) * 255)
        d[o + 2] = Math.round(clamp(rgb[2], 0, 1) * 255)
        d[o + 3] = 255
      }
    }

    ctx.putImageData(image, x0, y0)
  }
}
