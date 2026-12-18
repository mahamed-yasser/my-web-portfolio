// Tests for src/world/time-trial.ts (pure logic, no Three.js / DOM).
// Run: node scripts/test-time-trial.mjs
// Imports the .ts source directly via Node's type stripping
// (default on Node >= 23.6; use --experimental-strip-types on 22.6+).
import assert from 'node:assert/strict'
import { TimeTrial, formatTrialTime } from '../src/world/time-trial.ts'

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log(`ok - ${name}`)
}

const course = () => [
  { x: 0, z: 0, radius: 5 },
  { x: 100, z: 0, radius: 5 },
  { x: 200, z: 0, radius: 5 }
]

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

// Drive a full run of `course()` finishing `seconds` after t=0.
const runCourse = (trial, seconds) => {
  trial.start(0)
  trial.update({ x: 0, z: 0 }, 0)
  trial.update({ x: 100, z: 0 }, (seconds * 1000) / 2)
  return trial.update({ x: 200, z: 0 }, seconds * 1000)
}

check('checkpoints only advance in order and inside radius', () => {
  const trial = new TimeTrial(course())
  assert.equal(trial.state, 'idle')
  assert.equal(trial.totalCheckpoints, 3)
  assert.equal(trial.elapsed(99999), 0)
  assert.deepEqual(trial.nextCheckpoint(), { x: 0, z: 0, radius: 5 })
  assert.equal(trial.distanceToNext({ x: 30, z: 40 }), 50)
  // Not started yet: update is a no-op even inside a checkpoint.
  assert.deepEqual(trial.update({ x: 0, z: 0 }, 0), [])

  trial.start(1000)
  // Standing in checkpoint 2 first does not count.
  assert.deepEqual(trial.update({ x: 100, z: 0 }, 2000), [])
  assert.equal(trial.checkpointIndex, 0)
  // Outside checkpoint 1's radius does not count.
  assert.deepEqual(trial.update({ x: 6, z: 0 }, 2000), [])
  // On the radius edge counts; first checkpoint doubles as the start line.
  assert.deepEqual(trial.update({ x: 5, z: 0 }, 3000), [
    { type: 'checkpoint', index: 0, elapsed: 2 }
  ])
  assert.equal(trial.checkpointIndex, 1)
  assert.deepEqual(trial.nextCheckpoint(), { x: 100, z: 0, radius: 5 })
  assert.equal(trial.distanceToNext({ x: 90, z: 0 }), 10)
  assert.equal(trial.elapsed(11000), 10)
})

check('overlapping checkpoints clear in order within one update', () => {
  const trial = new TimeTrial([
    { x: 0, z: 0, radius: 10 },
    { x: 3, z: 0, radius: 10 },
    { x: 100, z: 0, radius: 5 }
  ])
  trial.start(0)
  assert.deepEqual(trial.update({ x: 0, z: 0 }, 1000), [
    { type: 'checkpoint', index: 0, elapsed: 1 },
    { type: 'checkpoint', index: 1, elapsed: 1 }
  ])
  assert.equal(trial.checkpointIndex, 2)
})

check('finish records best, persists only on a new record', () => {
  const storage = fakeStorage()
  const trial = new TimeTrial(course(), { storage, storageKey: 'test:best' })
  assert.equal(trial.bestTime, null)

  const events = runCourse(trial, 30)
  assert.deepEqual(events, [
    { type: 'checkpoint', index: 2, elapsed: 30 },
    { type: 'finished', elapsed: 30, best: 30, isRecord: true }
  ])
  assert.equal(trial.state, 'finished')
  assert.equal(trial.checkpointIndex, 3)
  assert.equal(trial.lastTime, 30)
  assert.equal(trial.bestTime, 30)
  assert.equal(storage.map.get('test:best'), '30')
  assert.equal(storage.setCalls, 1)
  // Elapsed is frozen after finishing; further updates/rings do nothing.
  assert.equal(trial.elapsed(999999), 30)
  assert.deepEqual(trial.update({ x: 200, z: 0 }, 999999), [])
  assert.deepEqual(trial.recordRing(999999), [])
  assert.equal(trial.nextCheckpoint(), null)
  assert.equal(trial.distanceToNext({ x: 0, z: 0 }), null)

  // Slower run: best kept, storage not rewritten.
  assert.deepEqual(runCourse(trial, 40).at(-1), {
    type: 'finished',
    elapsed: 40,
    best: 30,
    isRecord: false
  })
  assert.equal(trial.lastTime, 40)
  assert.equal(trial.bestTime, 30)
  assert.equal(storage.setCalls, 1)

  // Tying the best is not a record either.
  assert.equal(runCourse(trial, 30).at(-1).isRecord, false)
  assert.equal(storage.setCalls, 1)

  // Faster run: new record, persisted, and read back by a fresh instance.
  assert.deepEqual(runCourse(trial, 25).at(-1), {
    type: 'finished',
    elapsed: 25,
    best: 25,
    isRecord: true
  })
  assert.equal(storage.map.get('test:best'), '25')
  assert.equal(storage.setCalls, 2)
  assert.equal(new TimeTrial(course(), { storage, storageKey: 'test:best' }).bestTime, 25)
})

check('corrupt or throwing storage reads as no best time', () => {
  for (const raw of ['abc', '', '  ', '-3', 'Infinity', '12abc']) {
    const storage = fakeStorage({ k: raw })
    assert.equal(new TimeTrial(course(), { storage, storageKey: 'k' }).bestTime, null, raw)
  }
  const throwing = {
    getItem() {
      throw new Error('denied')
    },
    setItem() {
      throw new Error('quota')
    }
  }
  const trial = new TimeTrial(course(), { storage: throwing, storageKey: 'k' })
  assert.equal(trial.bestTime, null)
  // A throwing setItem must not break finishing; best still tracked in memory.
  assert.equal(runCourse(trial, 20).at(-1).isRecord, true)
  assert.equal(trial.bestTime, 20)
  // No storage at all: in-memory best only.
  const memoryOnly = new TimeTrial(course(), { storage: null })
  runCourse(memoryOnly, 20)
  assert.equal(memoryOnly.bestTime, 20)
})

check('ring bonus deducts from effective time and never goes negative', () => {
  const trial = new TimeTrial(course(), { ringBonusSeconds: 3 })
  assert.deepEqual(trial.recordRing(0), []) // idle: ignored
  trial.start(0)
  assert.deepEqual(trial.recordRing(10000), [
    { type: 'ring-bonus', bonusSeconds: 3, totalBonus: 3 }
  ])
  assert.deepEqual(trial.recordRing(10000), [
    { type: 'ring-bonus', bonusSeconds: 3, totalBonus: 6 }
  ])
  assert.equal(trial.ringsCollected, 2)
  assert.equal(trial.elapsed(10000), 4)

  // Early ring: elapsed clamps at 0, leftover bonus is banked for later.
  const early = new TimeTrial(course(), { ringBonusSeconds: 5 })
  early.start(0)
  early.recordRing(1000)
  assert.equal(early.elapsed(1000), 0)
  assert.equal(early.elapsed(10000), 5)

  // Bonus also applies to the finished/best time.
  const storage = fakeStorage()
  const withRing = new TimeTrial(course(), { storage, storageKey: 'k', ringBonusSeconds: 2 })
  withRing.start(0)
  withRing.recordRing(0)
  withRing.update({ x: 0, z: 0 }, 0)
  withRing.update({ x: 100, z: 0 }, 15000)
  const finished = withRing.update({ x: 200, z: 0 }, 30000).at(-1)
  assert.deepEqual(finished, { type: 'finished', elapsed: 28, best: 28, isRecord: true })
  assert.equal(withRing.ringsCollected, 1)
})

check('cancel aborts the run and restart resets everything', () => {
  const trial = new TimeTrial(course())
  runCourse(trial, 30) // establish a best/last time
  trial.start(100000)
  assert.equal(trial.state, 'running')
  assert.equal(trial.checkpointIndex, 0)
  assert.equal(trial.lastTime, null) // reset for the new run
  trial.update({ x: 0, z: 0 }, 101000)
  trial.recordRing(101000)
  assert.equal(trial.checkpointIndex, 1)
  assert.equal(trial.ringsCollected, 1)

  trial.cancel()
  assert.equal(trial.state, 'idle')
  assert.equal(trial.checkpointIndex, 0)
  assert.equal(trial.ringsCollected, 0)
  assert.equal(trial.elapsed(200000), 0)
  assert.equal(trial.bestTime, 30) // untouched
  assert.deepEqual(trial.update({ x: 0, z: 0 }, 200000), [])
  assert.deepEqual(trial.recordRing(200000), [])

  // Cancel outside a run is a no-op; a fresh start still works after cancel.
  trial.cancel()
  assert.equal(runCourse(trial, 35).at(-1).elapsed, 35)
  trial.cancel() // finished: keeps the result
  assert.equal(trial.state, 'finished')
  assert.equal(trial.lastTime, 35)
})

check('empty course cannot start or record a best', () => {
  const storage = fakeStorage()
  const trial = new TimeTrial([], { storage, storageKey: 'k' })
  trial.start(0)
  assert.equal(trial.state, 'idle')
  assert.deepEqual(trial.update({ x: 0, z: 0 }, 1000), [])
  assert.equal(trial.nextCheckpoint(), null)
  assert.equal(trial.distanceToNext({ x: 0, z: 0 }), null)
  assert.equal(storage.setCalls, 0)
})

check('formatTrialTime renders m:ss.t and placeholders', () => {
  assert.equal(formatTrialTime(null), '--:--.-')
  assert.equal(formatTrialTime(Number.NaN), '--:--.-')
  assert.equal(formatTrialTime(Number.POSITIVE_INFINITY), '--:--.-')
  assert.equal(formatTrialTime(-1), '--:--.-')
  assert.equal(formatTrialTime(0), '0:00.0')
  assert.equal(formatTrialTime(9.94), '0:09.9')
  assert.equal(formatTrialTime(65.24), '1:05.2')
  assert.equal(formatTrialTime(59.96), '1:00.0') // tenths rounding carries
  assert.equal(formatTrialTime(600), '10:00.0')
})

console.log(`\nAll ${passed} time-trial checks passed.`)
