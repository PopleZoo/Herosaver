// Pixel operations shared by the browser exporter and the synthetic tests.
// Atlas rectangles use the same normalised UV offset/scale emitted by
// HeroForge's atlasLayoutKeys and uvPosScl uniforms.
const parseAtlasLayout = keys => {
  const layout = { rects: {}, width: 0, height: 0 }
  if (typeof keys !== 'string') return layout
  const parts = keys.split('|')
  layout.width = Number(parts[1]) || 0
  layout.height = Number(parts[2]) || 0
  for (let i = 3; i < parts.length; i++) {
    const fields = parts[i].split(',')
    if (fields.length !== 5 || !fields[0]) continue
    const rect = fields.slice(1).map(Number)
    if (rect.every(Number.isFinite)) layout.rects[fields[0]] = rect
  }
  return layout
}

const validRect = rect => Array.isArray(rect) && rect.length >= 4 &&
  rect.slice(0, 4).every(Number.isFinite) && rect[0] >= 0 && rect[1] >= 0 &&
  rect[2] > 0 && rect[3] > 0 && rect[0] + rect[2] <= 1 && rect[1] + rect[3] <= 1

// targets are { key, width, height, pixels }. pixels are read in the same
// WebGL render-target row order as the atlas, so no independent Y flip occurs.
const compositeDecalPixels = ({ data, width, height, targets, rects, additive = false }) => {
  const stats = { discovered: targets.length, matched: 0, unmatched: [], invalid: [], drawn: 0, changedPixels: 0, parts: 0 }
  const changedParts = new Set()
  const changed = new Set()

  for (const target of targets) {
    const suffix = additive ? '_emissive' : '_color'
    if (!target.key.endsWith(suffix)) continue
    const part = target.key.slice(0, -suffix.length)
    const rect = rects[part]
    if (!rect) { stats.unmatched.push(target.key); continue }
    stats.matched++
    if (!validRect(rect) || !target.pixels || !target.width || !target.height || target.pixels.length < target.width * target.height * 4) {
      stats.invalid.push(target.key)
      continue
    }

    const [ox, oy, sx, sy] = rect
    const x0 = Math.max(0, Math.floor(ox * width))
    const y0 = Math.max(0, Math.floor(oy * height))
    const x1 = Math.min(width, Math.ceil((ox + sx) * width))
    const y1 = Math.min(height, Math.ceil((oy + sy) * height))
    const rw = x1 - x0
    const rh = y1 - y0
    if (rw <= 0 || rh <= 0) { stats.invalid.push(target.key); continue }

    let targetChanged = false
    for (let y = y0; y < y1; y++) {
      const syi = Math.min(target.height - 1, Math.floor(((y - y0 + 0.5) / rh) * target.height))
      for (let x = x0; x < x1; x++) {
        const s = (syi * target.width + Math.min(target.width - 1, Math.floor(((x - x0 + 0.5) / rw) * target.width))) * 4
        const a = target.pixels[s + 3] / 255
        if (a <= 0) continue
        const d = (y * width + x) * 4
        const before = [data[d], data[d + 1], data[d + 2], data[d + 3]]
        if (additive) {
          for (let c = 0; c < 3; c++) data[d + c] = Math.min(255, data[d + c] + target.pixels[s + c] * a)
        } else {
          const da = data[d + 3] / 255
          const outA = a + da * (1 - a)
          if (outA > 0) {
            for (let c = 0; c < 3; c++) data[d + c] = (target.pixels[s + c] * a + data[d + c] * da * (1 - a)) / outA
            data[d + 3] = outA * 255
          }
        }
        if (before[0] !== data[d] || before[1] !== data[d + 1] || before[2] !== data[d + 2] || before[3] !== data[d + 3]) {
          changed.add(d)
          targetChanged = true
        }
      }
    }
    if (targetChanged) {
      stats.drawn++
      changedParts.add(part)
    }
  }
  stats.changedPixels = changed.size
  stats.parts = changedParts.size
  return stats
}

module.exports = { parseAtlasLayout, compositeDecalPixels }
