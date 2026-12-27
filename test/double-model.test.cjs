const test = require('node:test')
const assert = require('node:assert/strict')
const { skeletonKeyOf, groupBySkeleton, choosePrimaryGroup, planMerge, collapseRatio } = require('../src/double-model')

const rec = (name, skeletonKey, extra = {}) => ({ name, skeletonKey, ...extra })

test('skeletonKeyOf uses bone0 uuid, parent fallback, then static', () => {
  const mesh = { skeleton: { bones: [{ uuid: 'aaa-111' }] } }
  assert.equal(skeletonKeyOf({ mesh }), 'skel:aaa-111')
  assert.equal(skeletonKeyOf({ skeletonKey: 'skel:bbb-222' }), 'skel:bbb-222')
  const child = { parent: { skeleton: { bones: [{ uuid: 'ccc-333' }] } } }
  assert.equal(skeletonKeyOf(child), 'skel:ccc-333')
  assert.equal(skeletonKeyOf({}), 'static')
  assert.equal(skeletonKeyOf(null), 'static')
})

test('collapseRatio edges: override, distinct ratio, tri fraction, missing data', () => {
  assert.equal(collapseRatio({ collapseRatio: 0.7 }), 0.7)
  assert.equal(collapseRatio({ distinctRatio: 0.35 }), 0.65)
  assert.equal(collapseRatio({ distinctRatio: 1.4 }), 0)
  assert.equal(collapseRatio({ srcTris: 100, keptTris: 40 }), 0.6)
  assert.equal(collapseRatio({ srcTris: 0, keptTris: 0 }), 0)
  assert.equal(collapseRatio({}), 0)
  assert.equal(collapseRatio(null), 0)
})

test('N=1 single skeleton is a no-op', () => {
  const records = [rec('bodyUpper', 'skel:A', { srcTris: 100 }), rec('face', 'skel:A', { srcTris: 50 })]
  const plan = planMerge(records)
  assert.deepEqual(plan.keep, [0, 1])
  assert.deepEqual(plan.drop, [])
  assert.equal(plan.primaryKey, 'skel:A')
})

test('no skeletons (all static) is a no-op', () => {
  const plan = planMerge([rec('base', 'static'), rec('k_1', 'static')])
  assert.deepEqual(plan.keep, [0, 1])
  assert.deepEqual(plan.drop, [])
})

test('N=2 primary is the largest pre-bake face; duplicates drop, uniques keep', () => {
  const records = [
    rec('face', 'skel:B', { srcTris: 4254, keptTris: 4254 }),
    rec('bodyUpper', 'skel:B', { srcTris: 12794, keptTris: 12742, distinctRatio: 0.35 }),
    rec('chest', 'skel:B', { srcTris: 2526, keptTris: 2526, distinctRatio: 0.8 }),
    rec('chestOuter', 'skel:B', { srcTris: 3894, keptTris: 3894, distinctRatio: 0.79 }),
    rec('face', 'skel:A', { srcTris: 16832, keptTris: 16832 }),
    rec('bodyUpper', 'skel:A', { srcTris: 12794, keptTris: 12794, distinctRatio: 0.84 }),
    rec('staticProp', 'static'),
  ]
  const plan = planMerge(records)
  assert.equal(plan.primaryKey, 'skel:A')
  // B face (duplicate) and B bodyUpper (duplicate + collapsed) drop;
  // B chest/chestOuter (unique, healthy) and the static mesh keep.
  assert.deepEqual(plan.drop.map(d => d.index), [0, 1])
  assert.deepEqual(plan.keep, [2, 3, 4, 5, 6])
})

test('N=3 keeps uniques from all models, primary duplicates only', () => {
  const records = [
    rec('face', 'skel:A', { srcTris: 1000 }),
    rec('bodyUpper', 'skel:A', { srcTris: 500 }),
    rec('face', 'skel:B', { srcTris: 900 }),
    rec('coat', 'skel:B', { srcTris: 200, distinctRatio: 0.9 }),
    rec('face', 'skel:C', { srcTris: 800 }),
    rec('hat', 'skel:C', { srcTris: 200, distinctRatio: 0.9 }),
  ]
  const plan = planMerge(records)
  assert.equal(plan.primaryKey, 'skel:A')
  assert.deepEqual(plan.keep, [0, 1, 3, 5])
  assert.deepEqual(plan.drop.map(d => d.index), [2, 4])
})

test('offset duplicates are kept as union models; coincident duplicates drop', () => {
  const records = [
    rec('face', 'skel:A', { srcTris: 16832, cenX: 0, cenZ: 0 }),
    rec('bodyUpper', 'skel:A', { srcTris: 5000, cenX: 0, cenZ: 0 }),
    rec('face', 'skel:B', { srcTris: 9000, cenX: 1.5, cenZ: 0.7 }),
    rec('bodyUpper', 'skel:B', { srcTris: 5000, keptTris: 2000, cenX: 1.5, cenZ: 0.7 }),
    rec('face', 'skel:C', { srcTris: 8000, cenX: 0.05, cenZ: 0.05 }),
    rec('coat', 'skel:B', { srcTris: 200, distinctRatio: 0.9, cenX: 1.5, cenZ: 0.7 }),
  ]
  const plan = planMerge(records)
  assert.equal(plan.primaryKey, 'skel:A')
  // B bodies offset >0.3 from A counterparts: kept (union), even though
  // B bodyUpper is collapsed; C face coincident with A: dropped.
  assert.deepEqual(plan.keep, [0, 1, 2, 3, 5])
  assert.deepEqual(plan.drop.map(d => d.index), [4])
})

test('primary tie-breaks: total tris, then first appearance', () => {
  const tieTotal = [
    rec('face', 'skel:A', { srcTris: 100 }),
    rec('bodyUpper', 'skel:A', { srcTris: 100 }),
    rec('face', 'skel:B', { srcTris: 100 }),
    rec('bodyUpper', 'skel:B', { srcTris: 300 }),
  ]
  assert.equal(planMerge(tieTotal).primaryKey, 'skel:B')
  const tieAll = [
    rec('face', 'skel:A', { srcTris: 100 }),
    rec('face', 'skel:B', { srcTris: 100 }),
  ]
  assert.equal(planMerge(tieAll).primaryKey, 'skel:A')
  const groups = groupBySkeleton(tieAll)
  assert.equal(choosePrimaryGroup(groups), 'skel:A')
})

test('k_ kits and static meshes are kept from later models', () => {
  const records = [
    rec('face', 'skel:A', { srcTris: 1000 }),
    rec('k_4', 'skel:A', { srcTris: 10 }),
    rec('k_4', 'skel:B', { srcTris: 10 }),
    rec('loose', 'static', { srcTris: 5 }),
  ]
  const plan = planMerge(records)
  assert.deepEqual(plan.keep, [0, 1, 2, 3])
  assert.deepEqual(plan.drop, [])
})

test('collapsed non-primary meshes drop; unnamed kept only below threshold', () => {
  const records = [
    rec('face', 'skel:A', { srcTris: 1000 }),
    rec('uniqueCoat', 'skel:B', { srcTris: 500, distinctRatio: 0.3 }),
    rec('mesh_7', 'skel:B', { srcTris: 100, distinctRatio: 0.2 }),
    rec('mesh_8', 'skel:B', { srcTris: 100, distinctRatio: 0.85 }),
    rec('healthyUnique', 'skel:B', { srcTris: 100, distinctRatio: 0.9 }),
  ]
  const plan = planMerge(records)
  assert.deepEqual(plan.keep, [0, 3, 4])
  assert.deepEqual(plan.drop.map(d => d.index), [1, 2])
  assert.match(plan.drop[0].reason, /collapsed/)
})

test('primary group meshes are kept even when their collapse ratio is high', () => {
  const records = [
    rec('face', 'skel:A', { srcTris: 1000, distinctRatio: 0.2 }),
    rec('face', 'skel:B', { srcTris: 100, distinctRatio: 0.9 }),
  ]
  const plan = planMerge(records)
  assert.equal(plan.primaryKey, 'skel:A')
  assert.deepEqual(plan.keep, [0])
  assert.deepEqual(plan.drop.map(d => d.index), [1])
})

test('empty input plans to nothing', () => {
  const plan = planMerge([])
  assert.deepEqual(plan.keep, [])
  assert.equal(plan.primaryKey, null)
})
