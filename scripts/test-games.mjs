// Tests for src/world/games.ts (pure logic, no Three.js / DOM).
// Run: node scripts/test-games.mjs
// Imports the .ts source directly via Node's type stripping
// (default on Node >= 23.6; use --experimental-strip-types on 22.6+).
import assert from 'node:assert/strict'
import { CrystalHuntGame, DriftArenaGame } from '../src/world/games.ts'

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log(`ok - ${name}`)
}

const fakeStorage = (initial = {}) => {
  const map = new Map(Object.entries(initial))
  return {
    map,
    setCalls: 0,
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem(key, value) {
      this.setCalls++
      map.set(key, String(value))
    }
  }
}

const throwingStorage = () => ({
  getItem() {
    throw new Error('denied')
  },
  setItem() {
    throw new Error('quota')
  }
})

const arena = () => ({ x: 0, z: 0, radius: 50 })
const inside = { x: 0, z: 0 }

// One second of drifting at the given speed/steering, from a fresh start.
const driftOneSecond = (speed, steeringAbs, pos = inside, drifting = true) => {
  const game = new DriftArenaGame(arena())
  game.start(0)
  game.update(0, pos, speed, drifting, steeringAbs)
  game.update(1000, pos, speed, drifting, steeringAbs)
  return game
}

// ─── Drift Arena ─────────────────────────────────────────────────────────────

check('drift scores only inside the arena, proportional to speed and steering', () => {
  const idle = new DriftArenaGame(arena())
  assert.equal(idle.state, 'idle')
  assert.equal(idle.duration, 45)
  assert.equal(idle.timeLeft(123456), 45) // full clock for the pre-start HUD
  assert.deepEqual(idle.update(0, inside, 60, true, 1), []) // not started

  assert.equal(driftOneSecond(60, 1).score, 60) // 1s * 60 km/h * x1 * full lock
  assert.equal(driftOneSecond(30, 1).score, 30) // half the speed, half the points
  assert.equal(driftOneSecond(60, 0).score, 30) // no steering: half rate
  assert.equal(driftOneSecond(-60, 1).score, 60) // reverse drift uses |speed|
  assert.equal(driftOneSecond(60, 2).score, 60) // steering clamped to 1

  assert.equal(driftOneSecond(60, 1, { x: 51, z: 0 }).score, 0) // outside arena
  assert.equal(driftOneSecond(60, 1, { x: 50, z: 0 }).score, 60) // edge counts
  assert.equal(driftOneSecond(60, 1, inside, false).score, 0) // not drifting
  assert.equal(driftOneSecond(5, 1).score, 0) // below minDriftSpeed (10)

  const game = driftOneSecond(60, 1)
  assert.deepEqual(game.snapshot(1000, inside), {
    state: 'running',
    score: 60,
    combo: 1,
    peakCombo: 1,
    timeLeft: 44,
    elapsed: 1,
    bestScore: null,
    lastScore: null,
    insideArena: true
  })
  assert.equal(game.snapshot(1000).insideArena, null)
  assert.equal(game.isInsideArena({ x: 0, z: -50 }), true)
  assert.equal(game.isInsideArena({ x: Number.NaN, z: 0 }), false)
})

check('combo rises with continuous drift and survives a short stop', () => {
  const game = new DriftArenaGame(arena())
  game.start(0)
  const drift = t => game.update(t, inside, 60, true, 1)
  drift(0)
  assert.deepEqual(drift(1000), [])
  assert.equal(game.score, 60)
  assert.equal(game.combo, 1)
  // The interval crossing the 2s step is scored at the old combo (x1).
  assert.deepEqual(drift(2000), [{ type: 'combo-up', combo: 2 }])
  assert.equal(game.score, 120)
  assert.deepEqual(drift(3000), [])
  assert.equal(game.score, 240) // now scoring at x2
  assert.deepEqual(drift(4000), [{ type: 'combo-up', combo: 3 }])
  assert.equal(game.score, 360)
  assert.equal(game.peakCombo, 3)

  // One second stopped inside the arena: within the 1.5s grace, combo holds.
  assert.deepEqual(game.update(5000, inside, 0, false, 0), [])
  assert.equal(game.combo, 3)
  assert.equal(game.score, 360)
  // Resuming drift keeps the combo (and its progress) alive.
  assert.deepEqual(drift(6000), [])
  assert.equal(game.score, 540) // 60 * x3
  assert.equal(game.combo, 3)
})

check('combo breaks on a long stop and immediately on leaving the arena', () => {
  const game = new DriftArenaGame(arena())
  game.start(0)
  const drift = t => game.update(t, inside, 60, true, 1)
  drift(0)
  drift(1000)
  drift(2000) // combo x2, score 120
  drift(3000) // score 240
  drift(4000) // combo x3, score 360
  drift(5000) // score 540
  drift(6000) // score 720, combo timer 6s -> x4 at the end of this frame
  assert.equal(game.combo, 4)

  // Stopped for 1s: grace. Stopped for 2s total: broken.
  assert.deepEqual(game.update(7000, inside, 0, false, 0), [])
  assert.equal(game.combo, 4)
  assert.deepEqual(game.update(8000, inside, 0, false, 0), [
    { type: 'combo-broken', previousCombo: 4, reason: 'stopped' }
  ])
  assert.equal(game.combo, 1)
  assert.equal(game.score, 720) // banked points are kept
  assert.equal(game.peakCombo, 4)

  // Rebuild to x2, then leave the arena mid-drift: instant break, no points.
  drift(9000) // +60 = 780
  assert.deepEqual(drift(10000), [{ type: 'combo-up', combo: 2 }]) // +60 = 840
  assert.deepEqual(game.update(11000, { x: 80, z: 0 }, 60, true, 1), [
    { type: 'combo-broken', previousCombo: 2, reason: 'left-arena' }
  ])
  assert.equal(game.combo, 1)
  assert.equal(game.score, 840)
  // Leaving again at x1 is silent.
  assert.deepEqual(game.update(12000, { x: 80, z: 0 }, 60, true, 1), [])
})

check('drift timeout finishes the session and persists only record scores', () => {
  const storage = fakeStorage()
  const game = new DriftArenaGame(arena(), { storage, storageKey: 'test:drift' })
  assert.equal(game.bestScore, null)

  game.start(0)
  game.update(0, inside, 60, true, 1)
  // One late frame at the deadline: scoring is capped at the 45s session,
  // all at the combo held when the interval began (x1); combo caps at x5.
  assert.deepEqual(game.update(45000, inside, 60, true, 1), [
    { type: 'combo-up', combo: 5 },
    { type: 'finished', score: 2700, best: 2700, isRecord: true, peakCombo: 5 }
  ])
  assert.equal(game.state, 'finished')
  assert.equal(game.score, 2700)
  assert.equal(game.lastScore, 2700)
  assert.equal(game.bestScore, 2700)
  assert.equal(game.timeLeft(999999), 0)
  assert.equal(game.elapsed(999999), 45)
  assert.equal(storage.map.get('test:drift'), '2700')
  assert.equal(storage.setCalls, 1)
  assert.deepEqual(game.update(46000, inside, 60, true, 1), [])
  assert.deepEqual(game.finish(46000), [])

  // Manual early finish with a lower score: best kept, storage untouched.
  game.start(100000)
  assert.equal(game.lastScore, null)
  game.update(100000, inside, 60, true, 1)
  game.update(101000, inside, 60, true, 1)
  assert.deepEqual(game.finish(101000), [
    { type: 'finished', score: 60, best: 2700, isRecord: false, peakCombo: 1 }
  ])
  assert.equal(game.lastScore, 60)
  assert.equal(game.elapsed(999999), 1) // frozen at the manual finish
  assert.equal(storage.setCalls, 1)

  // Tying the best is not a record; beating it persists and reads back.
  game.start(200000)
  game.update(200000, inside, 60, true, 1)
  assert.equal(game.update(245000, inside, 60, true, 1).at(-1).isRecord, false)
  assert.equal(storage.setCalls, 1)
  game.start(300000)
  game.update(300000, inside, 100, true, 1)
  assert.deepEqual(game.update(345000, inside, 100, true, 1).at(-1), {
    type: 'finished',
    score: 4500,
    best: 4500,
    isRecord: true,
    peakCombo: 5
  })
  assert.equal(storage.map.get('test:drift'), '4500')
  assert.equal(new DriftArenaGame(arena(), { storage, storageKey: 'test:drift' }).bestScore, 4500)

  // A zero score never becomes the best.
  const zeroStorage = fakeStorage()
  const zero = new DriftArenaGame(arena(), { storage: zeroStorage, storageKey: 'k' })
  zero.start(0)
  assert.deepEqual(zero.finish(0), [
    { type: 'finished', score: 0, best: null, isRecord: false, peakCombo: 1 }
  ])
  assert.equal(zero.bestScore, null)
  assert.equal(zeroStorage.setCalls, 0)
})

check('drift cancel aborts the session; invalid arena cannot start', () => {
  const game = new DriftArenaGame(arena())
  game.start(0)
  game.update(0, inside, 60, true, 1)
  game.update(1000, inside, 60, true, 1)
  assert.equal(game.score, 60)
  game.cancel()
  assert.equal(game.state, 'idle')
  assert.equal(game.score, 0)
  assert.equal(game.combo, 1)
  assert.equal(game.timeLeft(5000), 45)
  assert.deepEqual(game.update(2000, inside, 60, true, 1), [])
  game.cancel() // idle: no-op
  assert.equal(driftOneSecond(60, 1).score, 60) // fresh games unaffected
  game.start(10000) // restart after cancel works
  game.update(10000, inside, 60, true, 1)
  game.update(11000, inside, 60, true, 1)
  assert.equal(game.score, 60)

  for (const bad of [
    { x: 0, z: 0, radius: 0 },
    { x: 0, z: 0, radius: -5 },
    { x: Number.NaN, z: 0, radius: 50 }
  ]) {
    const broken = new DriftArenaGame(bad)
    broken.start(0)
    assert.equal(broken.state, 'idle')
    assert.deepEqual(broken.update(1000, inside, 60, true, 1), [])
  }
})

check('drift corrupt or throwing storage reads as no best score', () => {
  for (const raw of ['abc', '', '  ', '-5', '0', 'Infinity', '12abc']) {
    const storage = fakeStorage({ k: raw })
    assert.equal(new DriftArenaGame(arena(), { storage, storageKey: 'k' }).bestScore, null, raw)
  }
  assert.equal(
    new DriftArenaGame(arena(), { storage: fakeStorage({ k: '123.9' }), storageKey: 'k' }).bestScore,
    123
  )
  const game = new DriftArenaGame(arena(), { storage: throwingStorage(), storageKey: 'k' })
  assert.equal(game.bestScore, null)
  game.start(0)
  game.update(0, inside, 60, true, 1)
  game.update(1000, inside, 60, true, 1)
  // A throwing setItem must not break finishing; best still tracked in memory.
  assert.equal(game.finish(1000)[0].isRecord, true)
  assert.equal(game.bestScore, 60)
})

// ─── Crystal Hunt ────────────────────────────────────────────────────────────

const twelveCrystals = () => Array.from({ length: 12 }, (_, i) => ({ x: i * 100, z: 0 }))

check('crystal pickup grants a capped +3s bonus and tracks the nearest', () => {
  const game = new CrystalHuntGame(twelveCrystals())
  assert.equal(game.state, 'idle')
  assert.equal(game.total, 12)
  assert.equal(game.duration, 90)
  assert.equal(game.timeLeft(123456), 90)
  assert.deepEqual(game.nearest({ x: 0, z: 0 }), { index: 0, distance: 0, x: 0, z: 0 })
  assert.deepEqual(game.update(0, { x: 0, z: 0 }), []) // not started

  game.start(0)
  // Collected at t=1s with 89s left: only +1s fits under the 90s cap.
  assert.deepEqual(game.update(1000, { x: 3, z: 0 }), [
    { type: 'collected', index: 0, collected: 1, total: 12, bonusSeconds: 1, timeLeft: 90 }
  ])
  assert.equal(game.isCollected(0), true)
  assert.equal(game.crystals[0].collected, true)
  assert.deepEqual(game.nearest({ x: 3, z: 0 }), { index: 1, distance: 97, x: 100, z: 0 })

  // At t=10s there is room for the full +3s (81s left -> 84s).
  assert.deepEqual(game.update(10000, { x: 100, z: 0 }), [
    { type: 'collected', index: 1, collected: 2, total: 12, bonusSeconds: 3, timeLeft: 84 }
  ])
  // Outside the 4-unit pickup radius nothing happens.
  assert.deepEqual(game.update(11000, { x: 150, z: 0 }), [])
  assert.equal(game.collected, 2)

  assert.deepEqual(game.snapshot(11000, { x: 150, z: 0 }), {
    state: 'running',
    collected: 2,
    total: 12,
    remaining: 10,
    timeLeft: 83,
    elapsed: 11,
    best: null,
    nearestIndex: 2,
    nearestDistance: 50
  })
  assert.equal(game.snapshot(11000).nearestIndex, null)

  // A higher cap lets early pickups bank the full bonus.
  const roomy = new CrystalHuntGame(twelveCrystals(), { maxTimeLeftSeconds: 120 })
  roomy.start(0)
  assert.equal(roomy.update(1000, { x: 0, z: 0 })[0].bonusSeconds, 3)
  assert.equal(roomy.timeLeft(1000), 92)
})

check('collecting all 12 crystals wins and persists the fastest completion', () => {
  const storage = fakeStorage()
  const game = new CrystalHuntGame(twelveCrystals(), { storage, storageKey: 'test:hunt' })
  const collectAll = (startMs, stepMs) => {
    game.start(startMs)
    let events = []
    for (let i = 0; i < 12; i++) {
      events = game.update(startMs + (i + 1) * stepMs, { x: i * 100, z: 0 })
    }
    return events
  }

  const events = collectAll(0, 1000)
  assert.deepEqual(events.at(-2), {
    type: 'collected',
    index: 11,
    collected: 12,
    total: 12,
    bonusSeconds: 1,
    timeLeft: 90
  })
  assert.deepEqual(events.at(-1), {
    type: 'won',
    elapsed: 12,
    collected: 12,
    total: 12,
    best: { collected: 12, total: 12, elapsedSeconds: 12, completed: true },
    isRecord: true
  })
  assert.equal(game.state, 'won')
  assert.equal(game.remaining, 0)
  assert.equal(game.nearest({ x: 0, z: 0 }), null)
  assert.equal(game.timeLeft(999999), 90) // frozen at the win
  assert.equal(game.elapsed(999999), 12)
  assert.deepEqual(JSON.parse(storage.map.get('test:hunt')), {
    collected: 12,
    total: 12,
    elapsedSeconds: 12,
    completed: true
  })
  assert.deepEqual(
    new CrystalHuntGame(twelveCrystals(), { storage, storageKey: 'test:hunt' }).best,
    { collected: 12, total: 12, elapsedSeconds: 12, completed: true }
  )
  assert.deepEqual(game.update(999999, { x: 0, z: 0 }), [])

  // Slower completion: not a record, storage untouched.
  assert.equal(collectAll(100000, 2000).at(-1).isRecord, false)
  assert.equal(game.best.elapsedSeconds, 12)
  assert.equal(storage.setCalls, 1)
  // Faster completion: new record.
  assert.equal(collectAll(200000, 500).at(-1).isRecord, true)
  assert.equal(game.best.elapsedSeconds, 6)
  assert.equal(storage.setCalls, 2)
  assert.deepEqual(game.lastResult, {
    collected: 12,
    total: 12,
    elapsedSeconds: 6,
    completed: true,
    isRecord: true
  })
})

check('timeout loses, and the best ranks completion over most-collected', () => {
  const storage = fakeStorage()
  const spots = [
    { x: 0, z: 0 },
    { x: 100, z: 0 },
    { x: 200, z: 0 }
  ]
  const game = new CrystalHuntGame(spots, { storage, storageKey: 'k' })
  const far = { x: 500, z: 0 }

  // Collect 1 (bonus capped to +1s, deadline 91s), then run out of time.
  game.start(0)
  game.update(1000, spots[0])
  assert.deepEqual(game.update(92000, far), [
    {
      type: 'lost',
      elapsed: 91,
      collected: 1,
      total: 3,
      best: { collected: 1, total: 3, elapsedSeconds: 91, completed: false },
      isRecord: true
    }
  ])
  assert.equal(game.state, 'lost')
  assert.equal(game.timeLeft(999999), 0)
  assert.equal(game.elapsed(999999), 91)

  // Collect 2 before timing out: beats the previous best.
  game.start(100000)
  game.update(101000, spots[0])
  game.update(102000, spots[1])
  assert.equal(game.update(200000, far).at(-1).isRecord, true)
  assert.equal(game.best.collected, 2)

  // Collect only 1 again: not a record.
  game.start(300000)
  game.update(301000, spots[0])
  assert.equal(game.update(400000, far).at(-1).isRecord, false)
  assert.equal(game.best.collected, 2)

  // Completing the hunt always beats an incomplete best.
  game.start(500000)
  game.update(501000, spots[0])
  game.update(502000, spots[1])
  const won = game.update(503000, spots[2]).at(-1)
  assert.equal(won.type, 'won')
  assert.equal(won.isRecord, true)
  assert.deepEqual(game.best, { collected: 3, total: 3, elapsedSeconds: 3, completed: true })

  // Collecting nothing never becomes the best.
  const zeroStorage = fakeStorage()
  const zero = new CrystalHuntGame(spots, { storage: zeroStorage, storageKey: 'k' })
  zero.start(0)
  const lost = zero.update(91000, far).at(-1)
  assert.equal(lost.collected, 0)
  assert.equal(lost.best, null)
  assert.equal(lost.isRecord, false)
  assert.equal(zero.best, null)
  assert.equal(zeroStorage.setCalls, 0)
})

check('deadline is inclusive, late arrivals collect nothing, overlaps collect together', () => {
  const spots = [
    { x: 0, z: 0 },
    { x: 100, z: 0 }
  ]
  // Reaching a crystal exactly as the clock hits zero counts, and its
  // bonus keeps the run alive.
  const game = new CrystalHuntGame(spots)
  game.start(0)
  assert.deepEqual(game.update(90000, spots[0]), [
    { type: 'collected', index: 0, collected: 1, total: 2, bonusSeconds: 3, timeLeft: 3 }
  ])
  assert.equal(game.state, 'running')
  const final = game.update(93000, spots[1])
  assert.equal(final.at(-1).type, 'won')
  assert.equal(final.at(-1).elapsed, 93)

  // One millisecond past the deadline: nothing is collected.
  const late = new CrystalHuntGame(spots)
  late.start(0)
  const events = late.update(90001, spots[0])
  assert.equal(events.at(-1).type, 'lost')
  assert.equal(late.collected, 0)

  // Overlapping pickup radii collect in index order within one update,
  // each bonus capped against the running clock.
  const overlap = new CrystalHuntGame([
    { x: 0, z: 0 },
    { x: 3, z: 0 },
    { x: 100, z: 0 }
  ])
  overlap.start(0)
  assert.deepEqual(overlap.update(5000, { x: 0, z: 0 }), [
    { type: 'collected', index: 0, collected: 1, total: 3, bonusSeconds: 3, timeLeft: 88 },
    { type: 'collected', index: 1, collected: 2, total: 3, bonusSeconds: 2, timeLeft: 90 }
  ])
})

check('crystal cancel resets the hunt; empty or invalid hunts cannot start', () => {
  const storage = fakeStorage()
  const spots = [
    { x: 0, z: 0 },
    { x: 100, z: 0 }
  ]
  const game = new CrystalHuntGame(spots, { storage, storageKey: 'k' })
  game.start(0)
  game.update(1000, spots[0])
  game.update(2000, spots[1]) // win, establishes a best
  assert.equal(game.state, 'won')

  game.start(10000)
  game.update(11000, spots[0])
  assert.equal(game.collected, 1)
  game.cancel()
  assert.equal(game.state, 'idle')
  assert.equal(game.collected, 0)
  assert.deepEqual(
    game.crystals.map(c => c.collected),
    [false, false]
  )
  assert.equal(game.timeLeft(999999), 90)
  assert.equal(game.best.completed, true) // untouched by the cancel
  assert.deepEqual(game.update(12000, spots[0]), [])
  game.cancel() // idle: no-op

  const empty = new CrystalHuntGame([])
  empty.start(0)
  assert.equal(empty.state, 'idle')
  assert.deepEqual(empty.update(1000, { x: 0, z: 0 }), [])
  assert.equal(empty.nearest({ x: 0, z: 0 }), null)

  // Non-finite positions are dropped, so the hunt stays winnable.
  const filtered = new CrystalHuntGame([{ x: Number.NaN, z: 0 }, { x: 0, z: 0 }])
  assert.equal(filtered.total, 1)
  filtered.start(0)
  assert.equal(filtered.update(1000, { x: 0, z: 0 }).at(-1).type, 'won')
})

check('crystal corrupt or throwing storage reads as no best', () => {
  const spots = twelveCrystals()
  const corrupt = [
    'abc',
    '',
    '42',
    '{"collected":99,"total":12,"elapsedSeconds":10,"completed":false}',
    '{"collected":5,"total":9,"elapsedSeconds":10,"completed":false}', // different hunt size
    '{"collected":5,"total":12,"elapsedSeconds":10,"completed":true}', // completed but not all
    '{"collected":5,"total":12,"elapsedSeconds":-1,"completed":false}',
    '{"collected":5,"total":12,"completed":false}',
    'null'
  ]
  for (const raw of corrupt) {
    const storage = fakeStorage({ k: raw })
    assert.equal(new CrystalHuntGame(spots, { storage, storageKey: 'k' }).best, null, raw)
  }
  const valid = fakeStorage({
    k: '{"collected":7,"total":12,"elapsedSeconds":95,"completed":false}'
  })
  assert.deepEqual(new CrystalHuntGame(spots, { storage: valid, storageKey: 'k' }).best, {
    collected: 7,
    total: 12,
    elapsedSeconds: 95,
    completed: false
  })

  const game = new CrystalHuntGame([{ x: 0, z: 0 }], {
    storage: throwingStorage(),
    storageKey: 'k'
  })
  assert.equal(game.best, null)
  game.start(0)
  // A throwing setItem must not break winning; best still tracked in memory.
  assert.equal(game.update(1000, { x: 0, z: 0 }).at(-1).isRecord, true)
  assert.equal(game.best.completed, true)
})

console.log(`\nAll ${passed} games checks passed.`)
