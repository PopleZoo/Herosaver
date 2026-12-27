const test = require('node:test')
const assert = require('node:assert/strict')
const { parseAtlasLayout, compositeDecalPixels } = require('../src/decal-compositor')

const target = (key, pixels, width = 1, height = 1) => ({ key, pixels: Uint8Array.from(pixels), width, height })
const blank = (width, height, rgba = [0, 0, 0, 255]) => {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set(rgba, i)
  return data
}
const at = (data, width, x, y) => Array.from(data.slice((y * width + x) * 4, (y * width + x) * 4 + 4))

test('parses normalised atlas rectangles and dimensions', () => {
  const layout = parseAtlasLayout('1699999999999|4|4|face,0.5,0,0.5,0.5|chest,0,0.5,0.5,0.5')
  assert.deepEqual([layout.width, layout.height], [4, 4])
  assert.deepEqual(layout.rects.face, [0.5, 0, 0.5, 0.5])
  assert.deepEqual(layout.rects.chest, [0, 0.5, 0.5, 0.5])
})

test('colour alpha over preserves transparent pixels and blends opaque and partial pixels', () => {
  const data = blank(3, 1, [20, 40, 60, 255])
  const pixels = [
    255, 0, 0, 0,
    255, 0, 0, 255,
    220, 120, 20, 128
  ]
  const stats = compositeDecalPixels({ data, width: 3, height: 1, rects: { face: [0, 0, 1, 1] }, targets: [target('face_color', pixels, 3, 1)] })
  assert.deepEqual(at(data, 3, 0, 0), [20, 40, 60, 255])
  assert.deepEqual(at(data, 3, 1, 0), [255, 0, 0, 255])
  assert.deepEqual(at(data, 3, 2, 0), [120, 80, 40, 255])
  assert.equal(stats.changedPixels, 2)
  assert.equal(stats.parts, 1)
})

test('colour decal stays within its assigned rectangle and maps the full edge span', () => {
  const data = blank(4, 4)
  const pixels = new Uint8Array(2 * 2 * 4)
  for (let i = 0; i < pixels.length; i += 4) pixels.set([90, 80, 70, 255], i)
  compositeDecalPixels({ data, width: 4, height: 4, rects: { face: [0.5, 0.5, 0.5, 0.5] }, targets: [target('face_color', pixels, 2, 2)] })
  assert.deepEqual(at(data, 4, 1, 1), [0, 0, 0, 255])
  assert.deepEqual(at(data, 4, 2, 2), [90, 80, 70, 255])
  assert.deepEqual(at(data, 4, 3, 3), [90, 80, 70, 255])
})

test('additive emissive preserves atlas RGB and alpha, ignores zero, and clamps overlaps', () => {
  const data = blank(1, 1, [200, 10, 50, 255])
  const result = compositeDecalPixels({
    data,
    width: 1,
    height: 1,
    additive: true,
    rects: { chest: [0, 0, 1, 1] },
    targets: [target('chest_emissive', [0, 0, 0, 255]), target('chest_emissive', [100, 80, 250, 128]), target('chest_emissive', [100, 200, 20, 255])]
  })
  assert.deepEqual(at(data, 1, 0, 0), [255, 250, 195, 255])
  assert.equal(result.parts, 1)
  assert.equal(result.drawn, 2)
})

test('emissive placement covers all four atlas boundaries', () => {
  const data = blank(4, 4)
  const rects = { a: [0, 0, 0.25, 0.25], b: [0.75, 0, 0.25, 0.25], c: [0, 0.75, 0.25, 0.25], d: [0.75, 0.75, 0.25, 0.25] }
  const targets = Object.keys(rects).map(key => target(`${key}_emissive`, [100, 0, 0, 255]))
  compositeDecalPixels({ data, width: 4, height: 4, targets, rects, additive: true })
  for (const [x, y] of [[0, 0], [3, 0], [0, 3], [3, 3]]) assert.deepEqual(at(data, 4, x, y), [100, 0, 0, 255])
  assert.deepEqual(at(data, 4, 1, 1), [0, 0, 0, 255])
})

test('unmatched names are case sensitive and invalid rectangles or images do not count as composited', () => {
  const data = blank(2, 2)
  const stats = compositeDecalPixels({
    data,
    width: 2,
    height: 2,
    rects: { Face: [0, 0, 1.1, 1], chest: [0, 0, 1, 1] },
    targets: [target('face_color', [255, 0, 0, 255]), target('chest_color', [], 1, 1)]
  })
  assert.deepEqual(stats.unmatched, ['face_color'])
  assert.deepEqual(stats.invalid, ['chest_color'])
  assert.equal(stats.parts, 0)
  assert.equal(stats.changedPixels, 0)
})

test('invalid atlas fields are ignored instead of producing usable rectangles', () => {
  const layout = parseAtlasLayout('timestamp|0|4|bad,NaN,0,1,1|short,0,0,1|ok,0,0,0.5,0.5')
  assert.equal(layout.width, 0)
  assert.equal(layout.height, 4)
  assert.equal(Object.hasOwn(layout.rects, 'bad'), false)
  assert.equal(Object.hasOwn(layout.rects, 'short'), false)
  assert.deepEqual(layout.rects.ok, [0, 0, 0.5, 0.5])
})

test('multiple parts with exact color and emissive suffixes are tracked independently', () => {
  const data = blank(2, 1)
  const stats = compositeDecalPixels({ data, width: 2, height: 1, rects: { head: [0, 0, 0.5, 1], body: [0.5, 0, 0.5, 1] }, targets: [target('head_color', [10, 20, 30, 255]), target('body_color', [40, 50, 60, 255]), target('body_emissive', [255, 255, 255, 255])] })
  assert.equal(stats.parts, 2)
  assert.equal(stats.drawn, 2)
  assert.deepEqual(at(data, 2, 1, 0), [40, 50, 60, 255])
})
