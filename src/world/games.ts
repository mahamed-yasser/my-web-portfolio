// Pure mini-game logic: no Three.js, no DOM, no clock of its own.
// The caller supplies every timestamp (e.g. from performance.now()) and
// the car position each frame; these classes only track scoring, timing,
// combos/collections, and the persisted best result. Same pattern as
// time-trial.ts, so both games are unit-testable under plain Node.
//
// Shared semantics worth knowing when wiring these into the world:
// - update() is expected once per rendered frame. Scoring integrates over
//   the interval since the previous update using THIS frame's inputs
//   (position / drifting / speed), so long gaps between updates are
//   approximated with the latest frame's state, capped at the session end.
// - Best results are read from the optional storage adapter at
//   construction and written back only when a run actually beats them.
//   Without a storage adapter the best lives in memory only. Corrupt
//   stored values and storage errors (private mode, quota) are treated
//   as "no best yet".
// - A misconfigured game cannot start (start() is a no-op): a drift arena
//   with a non-positive radius / non-finite centre, or a crystal hunt
//   with zero valid crystal positions, can never record a bogus best.

/** Plain 2D world position (Three.js x/z plane). */
export interface GameVec2 {
  x: number
  z: number
}

/** Optional persistence adapter, e.g. window.localStorage. */
export type GameStorage = Pick<Storage, 'getItem' | 'setItem'>

// ─── Drift Arena ─────────────────────────────────────────────────────────────
//
// 45-second session inside a circular arena. Points accrue only while the
// car is drifting INSIDE the arena, proportional to speed and steering:
//
//   points += dtSeconds * |speed| * combo * pointsPerSpeedSecond
//             * (0.5 + 0.5 * clamp(|steering|, 0, 1))
//
// Pass speed in km/h (car.speedKmh) and steering as the absolute value of
// the normalised steering input (Math.abs(car.steeringInput), 0..1); with
// the defaults a full-lock drift at 80 km/h scores 80 pts/s at combo x1.
//
// Combo: starts at x1 and rises by 1 per comboStepSeconds of continuous
// scoring drift, up to maxCombo. The interval that crosses a step is still
// scored at the old combo; the new combo applies from the next update.
// Stopping the drift (or dropping below minDriftSpeed) inside the arena
// starts a grace countdown: resume drifting within comboGraceSeconds and
// the combo survives, otherwise it breaks back to x1. Leaving the arena
// breaks the combo immediately. A 'combo-broken' event fires only when a
// combo above x1 is lost; partial progress toward the next step is reset
// silently.

export interface DriftArena {
  x: number
  z: number
  radius: number
}

export type DriftArenaState = 'idle' | 'running' | 'finished'

export type DriftArenaEvent =
  | { type: 'combo-up'; combo: number }
  | { type: 'combo-broken'; previousCombo: number; reason: 'stopped' | 'left-arena' }
  | {
      type: 'finished'
      score: number
      best: number | null
      isRecord: boolean
      peakCombo: number
    }

/** HUD-ready snapshot; insideArena is null when no position was supplied. */
export interface DriftArenaSnapshot {
  state: DriftArenaState
  score: number
  combo: number
  peakCombo: number
  timeLeft: number
  elapsed: number
  bestScore: number | null
  lastScore: number | null
  insideArena: boolean | null
}

export interface DriftArenaOptions {
  /** Optional persistence, e.g. window.localStorage. Null/omitted = memory only. */
  storage?: GameStorage | null
  storageKey?: string
  /** Session length in seconds. Default 45. */
  durationSeconds?: number
  /** Minimum |speed| (km/h) for a drift to score. Default 10. */
  minDriftSpeed?: number
  /** Points per second per unit of speed at combo x1, full steering. Default 1. */
  pointsPerSpeedSecond?: number
  /** Seconds of continuous scoring drift per +1 combo step. Default 2. */
  comboStepSeconds?: number
  /** Combo cap. Default 5. */
  maxCombo?: number
  /** Seconds the combo survives a stopped drift inside the arena. Default 1.5. */
  comboGraceSeconds?: number
}

export const DRIFT_ARENA_DURATION_SECONDS = 45

const DEFAULT_DRIFT_STORAGE_KEY = 'drift-arena:best'

export class DriftArenaGame {
  private readonly _arena: DriftArena
  private readonly storage: GameStorage | null
  private readonly storageKey: string
  private readonly durationSeconds: number
  private readonly minDriftSpeed: number
  private readonly pointsPerSpeedSecond: number
  private readonly comboStepSeconds: number
  private readonly maxCombo: number
  private readonly comboGraceSeconds: number

  private _state: DriftArenaState = 'idle'
  private _score = 0
  private _combo = 1
  private _peakCombo = 1
  private _bestScore: number | null
  private _lastScore: number | null = null
  private _startMs = 0
  private _lastUpdateMs = 0
  private _comboTimerSeconds = 0
  private _graceTimerSeconds = 0
  private _finalElapsedSeconds = 0

  constructor(arena: DriftArena, options: DriftArenaOptions = {}) {
    // Copy so later caller-side mutation cannot move the arena mid-run.
    this._arena = {
      x: arena.x,
      z: arena.z,
      radius: Number.isFinite(arena.radius) ? Math.max(0, arena.radius) : 0
    }
    this.storage = options.storage ?? null
    this.storageKey = options.storageKey ? options.storageKey : DEFAULT_DRIFT_STORAGE_KEY
    this.durationSeconds = positiveOr(options.durationSeconds, DRIFT_ARENA_DURATION_SECONDS)
    this.minDriftSpeed = nonNegativeOr(options.minDriftSpeed, 10)
    this.pointsPerSpeedSecond = nonNegativeOr(options.pointsPerSpeedSecond, 1)
    this.comboStepSeconds = positiveOr(options.comboStepSeconds, 2)
    this.maxCombo = Math.max(1, Math.floor(positiveOr(options.maxCombo, 5)))
    this.comboGraceSeconds = nonNegativeOr(options.comboGraceSeconds, 1.5)
    this._bestScore = this.readBest()
  }

  get state(): DriftArenaState {
    return this._state
  }

  /** The arena (a copy; mutating it does not affect the game). */
  get arena(): DriftArena {
    return { ...this._arena }
  }

  get duration(): number {
    return this.durationSeconds
  }

  /** Current score, floored to whole points for the HUD. */
  get score(): number {
    return Math.floor(this._score)
  }

  /** Current combo multiplier (1..maxCombo). */
  get combo(): number {
    return this._combo
  }

  /** Highest combo reached this session (1 before any session). */
  get peakCombo(): number {
    return this._peakCombo
  }

  /** Best finished score, or null if none recorded yet. */
  get bestScore(): number | null {
    return this._bestScore
  }

  /** Score of the most recent finished session; null before any finish. */
  get lastScore(): number | null {
    return this._lastScore
  }

  /** True when the position is inside (or on the edge of) the arena. */
  isInsideArena(position: GameVec2): boolean {
    const distance = distanceTo(position, this._arena)
    return distance !== null && distance <= this._arena.radius
  }

  /** Resets score/combo and starts the session. No-op for an invalid arena. */
  start(nowMs: number): void {
    if (!this.isPlayable()) return
    this._state = 'running'
    this._score = 0
    this._combo = 1
    this._peakCombo = 1
    this._comboTimerSeconds = 0
    this._graceTimerSeconds = 0
    this._lastScore = null
    this._finalElapsedSeconds = 0
    this._startMs = Number.isFinite(nowMs) ? nowMs : 0
    this._lastUpdateMs = this._startMs
  }

  /** Aborts a running session back to idle; best/last results are untouched. */
  cancel(): void {
    if (this._state !== 'running') return
    this._state = 'idle'
    this._score = 0
    this._combo = 1
    this._peakCombo = 1
    this._comboTimerSeconds = 0
    this._graceTimerSeconds = 0
  }

  /**
   * Ends a running session early (e.g. a "finish" button), recording the
   * score/best exactly like a timeout. Returns the 'finished' event, or []
   * when not running. Does not score the interval since the last update;
   * call update() first if that interval should count.
   */
  finish(nowMs: number): DriftArenaEvent[] {
    if (this._state !== 'running') return []
    return [this.finishSession(nowMs)]
  }

  /**
   * Advances the session by one frame. `speed` is signed or absolute km/h
   * (its magnitude is used), `drifting` is the car's drift flag, and
   * `steeringAbs` is |steering| normalised to 0..1 (clamped). Returns the
   * events produced by this frame. Does nothing unless running.
   */
  update(
    nowMs: number,
    carPos: GameVec2,
    speed: number,
    drifting: boolean,
    steeringAbs: number
  ): DriftArenaEvent[] {
    if (this._state !== 'running' || !Number.isFinite(nowMs)) return []
    const events: DriftArenaEvent[] = []
    const endMs = this._startMs + this.durationSeconds * 1000
    // Score at most up to the session end, even if this frame arrives late.
    const effectiveNowMs = Math.min(nowMs, endMs)
    const dtSeconds = Math.max(0, (effectiveNowMs - this._lastUpdateMs) / 1000)
    this._lastUpdateMs = Math.max(this._lastUpdateMs, effectiveNowMs)

    const speedAbs = Number.isFinite(speed) ? Math.abs(speed) : 0
    const inside = this.isInsideArena(carPos)
    const scoring = inside && drifting && speedAbs >= this.minDriftSpeed

    if (scoring) {
      const steeringFactor = 0.5 + 0.5 * clamp01(Number.isFinite(steeringAbs) ? Math.abs(steeringAbs) : 0)
      this._score += dtSeconds * speedAbs * this._combo * this.pointsPerSpeedSecond * steeringFactor
      this._graceTimerSeconds = 0
      this._comboTimerSeconds += dtSeconds
      const earnedCombo = Math.min(
        this.maxCombo,
        1 + Math.floor(this._comboTimerSeconds / this.comboStepSeconds)
      )
      if (earnedCombo > this._combo) {
        this._combo = earnedCombo
        this._peakCombo = Math.max(this._peakCombo, earnedCombo)
        events.push({ type: 'combo-up', combo: earnedCombo })
      }
    } else if (!inside) {
      // Leaving the arena (or an invalid position) breaks the combo at once.
      this.breakCombo(events, 'left-arena')
    } else if (this._combo > 1 || this._comboTimerSeconds > 0) {
      // Inside but not drifting: the combo survives a short stop only.
      this._graceTimerSeconds += dtSeconds
      if (this._graceTimerSeconds > this.comboGraceSeconds) {
        this.breakCombo(events, 'stopped')
      }
    }

    if (nowMs >= endMs) events.push(this.finishSession(endMs))
    return events
  }

  /**
   * Seconds left in the session: the full duration while idle (for a
   * pre-start HUD), counting down while running, 0 once finished.
   */
  timeLeft(nowMs: number): number {
    if (this._state === 'finished') return 0
    if (this._state !== 'running') return this.durationSeconds
    const now = Number.isFinite(nowMs) ? nowMs : this._lastUpdateMs
    return Math.max(0, this.durationSeconds - (now - this._startMs) / 1000)
  }

  /** Elapsed session seconds; 0 while idle, frozen once finished. */
  elapsed(nowMs: number): number {
    if (this._state === 'finished') return this._finalElapsedSeconds
    if (this._state !== 'running') return 0
    const now = Number.isFinite(nowMs) ? nowMs : this._lastUpdateMs
    return Math.min(this.durationSeconds, Math.max(0, (now - this._startMs) / 1000))
  }

  /** Everything the HUD needs in one object. */
  snapshot(nowMs: number, carPos?: GameVec2): DriftArenaSnapshot {
    return {
      state: this._state,
      score: this.score,
      combo: this._combo,
      peakCombo: this._peakCombo,
      timeLeft: this.timeLeft(nowMs),
      elapsed: this.elapsed(nowMs),
      bestScore: this._bestScore,
      lastScore: this._lastScore,
      insideArena: carPos ? this.isInsideArena(carPos) : null
    }
  }

  private isPlayable(): boolean {
    return (
      Number.isFinite(this._arena.x) &&
      Number.isFinite(this._arena.z) &&
      this._arena.radius > 0
    )
  }

  private breakCombo(events: DriftArenaEvent[], reason: 'stopped' | 'left-arena'): void {
    if (this._combo > 1) {
      events.push({ type: 'combo-broken', previousCombo: this._combo, reason })
    }
    this._combo = 1
    this._comboTimerSeconds = 0
    this._graceTimerSeconds = 0
  }

  private finishSession(nowMs: number): DriftArenaEvent {
    const score = this.score
    this._state = 'finished'
    this._lastScore = score
    this._finalElapsedSeconds = Math.min(
      this.durationSeconds,
      Math.max(0, ((Number.isFinite(nowMs) ? nowMs : this._lastUpdateMs) - this._startMs) / 1000)
    )
    // A zero score never becomes the best; it would block nothing and mean
    // nothing on the HUD.
    const isRecord = score > 0 && (this._bestScore === null || score > this._bestScore)
    if (isRecord) {
      this._bestScore = score
      this.saveBest(score)
    }
    return {
      type: 'finished',
      score,
      best: this._bestScore,
      isRecord,
      peakCombo: this._peakCombo
    }
  }

  private readBest(): number | null {
    if (!this.storage) return null
    try {
      const raw = this.storage.getItem(this.storageKey)
      if (typeof raw !== 'string' || raw.trim() === '') return null
      const value = Number(raw)
      return Number.isFinite(value) && value > 0 ? Math.floor(value) : null
    } catch {
      return null
    }
  }

  private saveBest(score: number): void {
    if (!this.storage) return
    try {
      this.storage.setItem(this.storageKey, String(score))
    } catch {
      // Persistence is best-effort; the in-memory best still counts.
    }
  }
}

// ─── Crystal Hunt ────────────────────────────────────────────────────────────
//
// Collect every crystal (12 by design; the positions are supplied by the
// caller) before the 90-second clock runs out. Driving within
// collectRadius of a crystal collects it and adds bonusSeconds (+3) to the
// clock, capped so timeLeft never exceeds maxTimeLeftSeconds (default: the
// 90-second duration itself, so early pickups bank less than the full +3).
// The deadline is inclusive: a crystal reached exactly as the clock hits
// zero still counts, and its bonus can keep the run alive. One update can
// collect several crystals whose radii overlap the car at once.
//
// Best result ranking: a completed hunt always beats an incomplete one;
// between completions the fastest elapsed time wins; between incomplete
// runs more crystals wins, then the shorter elapsed time. The best is
// persisted as JSON; a stored best for a different crystal total is
// ignored, since the two hunts are not comparable.

export type CrystalHuntState = 'idle' | 'running' | 'won' | 'lost'

export interface CrystalHuntBest {
  collected: number
  total: number
  /** Real elapsed seconds of that run (bonuses extend the clock, they do not subtract). */
  elapsedSeconds: number
  completed: boolean
}

export interface CrystalHuntResult extends CrystalHuntBest {
  isRecord: boolean
}

export type CrystalHuntEvent =
  | {
      type: 'collected'
      index: number
      collected: number
      total: number
      /** Bonus actually applied after the timeLeft cap (may be < bonusSeconds). */
      bonusSeconds: number
      timeLeft: number
    }
  | { type: 'won'; elapsed: number; collected: number; total: number; best: CrystalHuntBest | null; isRecord: boolean }
  | { type: 'lost'; elapsed: number; collected: number; total: number; best: CrystalHuntBest | null; isRecord: boolean }

export interface NearestCrystal {
  index: number
  distance: number
  x: number
  z: number
}

/** HUD-ready snapshot; nearest* are null when no position was supplied or none remain. */
export interface CrystalHuntSnapshot {
  state: CrystalHuntState
  collected: number
  total: number
  remaining: number
  timeLeft: number
  elapsed: number
  best: CrystalHuntBest | null
  nearestIndex: number | null
  nearestDistance: number | null
}

export interface CrystalHuntOptions {
  /** Optional persistence, e.g. window.localStorage. Null/omitted = memory only. */
  storage?: GameStorage | null
  storageKey?: string
  /** Starting clock in seconds. Default 90. */
  durationSeconds?: number
  /** Pickup radius in world units. Default 4. */
  collectRadius?: number
  /** Seconds added to the clock per crystal. Default 3. */
  bonusSeconds?: number
  /**
   * Cap on timeLeft after bonuses. Default: durationSeconds. Values below
   * the duration are raised to it (the starting clock is never over cap).
   */
  maxTimeLeftSeconds?: number
}

export const CRYSTAL_HUNT_DURATION_SECONDS = 90
export const CRYSTAL_HUNT_CRYSTAL_COUNT = 12
export const CRYSTAL_HUNT_BONUS_SECONDS = 3

const DEFAULT_CRYSTAL_STORAGE_KEY = 'crystal-hunt:best'

export class CrystalHuntGame {
  private readonly positions: GameVec2[]
  private readonly storage: GameStorage | null
  private readonly storageKey: string
  private readonly durationSeconds: number
  private readonly collectRadius: number
  private readonly bonusSeconds: number
  private readonly maxTimeLeftSeconds: number

  private _state: CrystalHuntState = 'idle'
  private _collectedFlags: boolean[]
  private _collected = 0
  private _best: CrystalHuntBest | null
  private _lastResult: CrystalHuntResult | null = null
  private _startMs = 0
  private _endMs = 0
  private _lastUpdateMs = 0
  private _finalElapsedSeconds = 0
  private _finalTimeLeftSeconds: number

  constructor(crystals: readonly GameVec2[], options: CrystalHuntOptions = {}) {
    // Copy, dropping non-finite positions: an unreachable crystal would
    // make the hunt unwinnable, so it simply does not exist.
    this.positions = crystals
      .filter(c => Number.isFinite(c.x) && Number.isFinite(c.z))
      .map(c => ({ x: c.x, z: c.z }))
    this._collectedFlags = this.positions.map(() => false)
    this.storage = options.storage ?? null
    this.storageKey = options.storageKey ? options.storageKey : DEFAULT_CRYSTAL_STORAGE_KEY
    this.durationSeconds = positiveOr(options.durationSeconds, CRYSTAL_HUNT_DURATION_SECONDS)
    this.collectRadius = nonNegativeOr(options.collectRadius, 4)
    this.bonusSeconds = nonNegativeOr(options.bonusSeconds, CRYSTAL_HUNT_BONUS_SECONDS)
    this.maxTimeLeftSeconds = Math.max(
      this.durationSeconds,
      positiveOr(options.maxTimeLeftSeconds, this.durationSeconds)
    )
    this._finalTimeLeftSeconds = this.durationSeconds
    this._best = this.readBest()
  }

  get state(): CrystalHuntState {
    return this._state
  }

  get collected(): number {
    return this._collected
  }

  get total(): number {
    return this.positions.length
  }

  get remaining(): number {
    return this.positions.length - this._collected
  }

  get duration(): number {
    return this.durationSeconds
  }

  /** Best recorded hunt (a copy), or null if none recorded yet. */
  get best(): CrystalHuntBest | null {
    return this._best ? { ...this._best } : null
  }

  /** Result of the most recent won/lost hunt (a copy); null before any. */
  get lastResult(): CrystalHuntResult | null {
    return this._lastResult ? { ...this._lastResult } : null
  }

  /** Crystal positions with collected flags (copies), for showing/hiding meshes. */
  get crystals(): { x: number; z: number; collected: boolean }[] {
    return this.positions.map((c, i) => ({ x: c.x, z: c.z, collected: this._collectedFlags[i] }))
  }

  isCollected(index: number): boolean {
    return this._collectedFlags[index] ?? false
  }

  /** Nearest uncollected crystal to the car, or null when none remain / position invalid. */
  nearest(carPos: GameVec2): NearestCrystal | null {
    let best: NearestCrystal | null = null
    for (let i = 0; i < this.positions.length; i++) {
      if (this._collectedFlags[i]) continue
      const distance = distanceTo(carPos, this.positions[i])
      if (distance === null) return null
      if (best === null || distance < best.distance) {
        best = { index: i, distance, x: this.positions[i].x, z: this.positions[i].z }
      }
    }
    return best
  }

  /** Resets collections and starts the clock. No-op with zero valid crystals. */
  start(nowMs: number): void {
    if (this.positions.length === 0) return
    this._state = 'running'
    this._collectedFlags = this.positions.map(() => false)
    this._collected = 0
    this._lastResult = null
    this._finalElapsedSeconds = 0
    this._finalTimeLeftSeconds = this.durationSeconds
    this._startMs = Number.isFinite(nowMs) ? nowMs : 0
    this._endMs = this._startMs + this.durationSeconds * 1000
    this._lastUpdateMs = this._startMs
  }

  /** Aborts a running hunt back to idle; best/last results are untouched. */
  cancel(): void {
    if (this._state !== 'running') return
    this._state = 'idle'
    this._collectedFlags = this.positions.map(() => false)
    this._collected = 0
  }

  /**
   * Advances the hunt by one frame: collects every crystal within
   * collectRadius of the car (in index order, each adding its capped time
   * bonus), then resolves win/lose. Returns the events produced. Does
   * nothing unless running; arriving after the deadline collects nothing.
   */
  update(nowMs: number, carPos: GameVec2): CrystalHuntEvent[] {
    if (this._state !== 'running' || !Number.isFinite(nowMs)) return []
    this._lastUpdateMs = Math.max(this._lastUpdateMs, nowMs)
    if (nowMs > this._endMs) return [this.endHunt(false, this._endMs)]

    const events: CrystalHuntEvent[] = []
    for (let i = 0; i < this.positions.length; i++) {
      if (this._collectedFlags[i]) continue
      const distance = distanceTo(carPos, this.positions[i])
      if (distance === null || distance > this.collectRadius) continue
      this._collectedFlags[i] = true
      this._collected++
      const timeLeftBefore = Math.max(0, (this._endMs - nowMs) / 1000)
      const appliedBonus = Math.min(this.bonusSeconds, Math.max(0, this.maxTimeLeftSeconds - timeLeftBefore))
      this._endMs += appliedBonus * 1000
      events.push({
        type: 'collected',
        index: i,
        collected: this._collected,
        total: this.positions.length,
        bonusSeconds: appliedBonus,
        timeLeft: this.timeLeft(nowMs)
      })
    }

    if (this._collected === this.positions.length) {
      events.push(this.endHunt(true, nowMs))
    } else if (nowMs >= this._endMs) {
      // Clock hit zero this frame and no (uncapped) bonus saved the run.
      events.push(this.endHunt(false, this._endMs))
    }
    return events
  }

  /**
   * Seconds left on the clock: the full duration while idle (for a
   * pre-start HUD), counting down while running, frozen once won/lost.
   */
  timeLeft(nowMs: number): number {
    if (this._state === 'won' || this._state === 'lost') return this._finalTimeLeftSeconds
    if (this._state !== 'running') return this.durationSeconds
    const now = Number.isFinite(nowMs) ? nowMs : this._lastUpdateMs
    return Math.max(0, (this._endMs - now) / 1000)
  }

  /** Elapsed hunt seconds; 0 while idle, frozen once won/lost. */
  elapsed(nowMs: number): number {
    if (this._state === 'won' || this._state === 'lost') return this._finalElapsedSeconds
    if (this._state !== 'running' || !Number.isFinite(nowMs)) return 0
    return Math.max(0, (nowMs - this._startMs) / 1000)
  }

  /** Everything the HUD needs in one object. */
  snapshot(nowMs: number, carPos?: GameVec2): CrystalHuntSnapshot {
    const nearest = carPos ? this.nearest(carPos) : null
    return {
      state: this._state,
      collected: this._collected,
      total: this.positions.length,
      remaining: this.remaining,
      timeLeft: this.timeLeft(nowMs),
      elapsed: this.elapsed(nowMs),
      best: this.best,
      nearestIndex: nearest ? nearest.index : null,
      nearestDistance: nearest ? nearest.distance : null
    }
  }

  private endHunt(completed: boolean, endMs: number): CrystalHuntEvent {
    const elapsedSeconds = Math.max(0, (endMs - this._startMs) / 1000)
    this._state = completed ? 'won' : 'lost'
    this._finalElapsedSeconds = elapsedSeconds
    this._finalTimeLeftSeconds = completed ? Math.max(0, (this._endMs - endMs) / 1000) : 0
    const result: CrystalHuntBest = {
      collected: this._collected,
      total: this.positions.length,
      elapsedSeconds,
      completed
    }
    // A hunt that collected nothing never becomes the best.
    const isRecord =
      (completed || result.collected > 0) &&
      (this._best === null || isBetterHunt(result, this._best))
    if (isRecord) {
      this._best = result
      this.saveBest(result)
    }
    this._lastResult = { ...result, isRecord }
    return {
      type: completed ? 'won' : 'lost',
      elapsed: elapsedSeconds,
      collected: result.collected,
      total: result.total,
      best: this.best,
      isRecord
    }
  }

  private readBest(): CrystalHuntBest | null {
    if (!this.storage) return null
    try {
      const raw = this.storage.getItem(this.storageKey)
      if (typeof raw !== 'string' || raw.trim() === '') return null
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed !== 'object' || parsed === null) return null
      const { collected, total, elapsedSeconds, completed } = parsed as Record<string, unknown>
      if (
        typeof collected !== 'number' ||
        typeof total !== 'number' ||
        typeof elapsedSeconds !== 'number' ||
        typeof completed !== 'boolean'
      ) {
        return null
      }
      if (!Number.isInteger(collected) || !Number.isInteger(total)) return null
      if (total !== this.positions.length || collected < 0 || collected > total) return null
      if (!Number.isFinite(elapsedSeconds) || elapsedSeconds < 0) return null
      if (completed && collected !== total) return null
      return { collected, total, elapsedSeconds, completed }
    } catch {
      return null
    }
  }

  private saveBest(best: CrystalHuntBest): void {
    if (!this.storage) return
    try {
      this.storage.setItem(this.storageKey, JSON.stringify(best))
    } catch {
      // Persistence is best-effort; the in-memory best still counts.
    }
  }
}

/** Ranking: completed > incomplete; then fastest (completed) / most collected, then fastest. */
function isBetterHunt(candidate: CrystalHuntBest, current: CrystalHuntBest): boolean {
  if (candidate.completed !== current.completed) return candidate.completed
  if (candidate.completed) return candidate.elapsedSeconds < current.elapsedSeconds
  if (candidate.collected !== current.collected) return candidate.collected > current.collected
  return candidate.elapsedSeconds < current.elapsedSeconds
}

function distanceTo(position: GameVec2, target: GameVec2): number | null {
  if (!Number.isFinite(position.x) || !Number.isFinite(position.z)) return null
  if (!Number.isFinite(target.x) || !Number.isFinite(target.z)) return null
  return Math.hypot(position.x - target.x, position.z - target.z)
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback
}

function nonNegativeOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback
}
