// Pure time-trial logic: no Three.js, no DOM, no clock of its own.
// The caller supplies every timestamp (e.g. from performance.now()) and
// the car position each frame; this class only tracks progress, timing,
// ring bonuses, and the persisted best time.
//
// Semantics worth knowing when wiring this into the world:
// - Checkpoints must be hit in order; standing inside a later checkpoint
//   early does nothing. The first checkpoint may double as the start line:
//   it counts on the first update() that finds the car inside its radius.
// - One update() can clear several checkpoints if their radii overlap the
//   car at once (events are emitted in order, then 'finished' if the last
//   checkpoint was among them).
// - Ring bonuses are banked in full: elapsed() is
//   max(0, rawSeconds - totalBonus), so a ring collected in the first
//   second still pays out in full later; elapsed just never goes negative.
// - bestTime is read from the optional storage adapter at construction and
//   written back only when a run actually beats it. Without a storage
//   adapter the best time lives in memory only. Corrupt stored values and
//   storage errors (private mode, quota) are treated as "no best time".
// - A trial with zero checkpoints cannot start (start() is a no-op), so a
//   misconfigured course can never record a bogus 0-second best.

export interface TrialCheckpoint {
  x: number
  z: number
  radius: number
}

export type TrialState = 'idle' | 'running' | 'finished'

export type TrialEvent =
  | { type: 'checkpoint'; index: number; elapsed: number }
  | { type: 'finished'; elapsed: number; best: number; isRecord: boolean }
  | { type: 'ring-bonus'; bonusSeconds: number; totalBonus: number }

export interface TimeTrialOptions {
  /** Optional persistence, e.g. window.localStorage. Null/omitted = memory only. */
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
  storageKey?: string
  /** Seconds deducted from the effective time per ring. Default 2. */
  ringBonusSeconds?: number
}

const DEFAULT_STORAGE_KEY = 'time-trial:best'
const DEFAULT_RING_BONUS_SECONDS = 2

export class TimeTrial {
  private readonly checkpoints: TrialCheckpoint[]
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null
  private readonly storageKey: string
  private readonly ringBonusSeconds: number

  private _state: TrialState = 'idle'
  private _checkpointIndex = 0
  private _bestTime: number | null
  private _lastTime: number | null = null
  private _ringsCollected = 0
  private _startMs = 0
  private _totalBonusSeconds = 0

  constructor(checkpoints: readonly TrialCheckpoint[], options: TimeTrialOptions = {}) {
    // Copy so later caller-side mutation cannot move the course mid-run.
    this.checkpoints = checkpoints.map(cp => ({
      x: cp.x,
      z: cp.z,
      radius: Number.isFinite(cp.radius) ? Math.max(0, cp.radius) : 0
    }))
    this.storage = options.storage ?? null
    this.storageKey = options.storageKey ? options.storageKey : DEFAULT_STORAGE_KEY
    this.ringBonusSeconds =
      options.ringBonusSeconds === undefined
        ? DEFAULT_RING_BONUS_SECONDS
        : Number.isFinite(options.ringBonusSeconds) && options.ringBonusSeconds > 0
          ? options.ringBonusSeconds
          : 0
    this._bestTime = this.readBest()
  }

  get state(): TrialState {
    return this._state
  }

  /** Index of the next checkpoint required; equals totalCheckpoints once finished. */
  get checkpointIndex(): number {
    return this._checkpointIndex
  }

  get totalCheckpoints(): number {
    return this.checkpoints.length
  }

  /** Best finished time in seconds, or null if none recorded yet. */
  get bestTime(): number | null {
    return this._bestTime
  }

  /** Time of the most recent finished run in seconds; null before any finish. */
  get lastTime(): number | null {
    return this._lastTime
  }

  get ringsCollected(): number {
    return this._ringsCollected
  }

  /** Resets progress and starts timing. No-op for an empty course. */
  start(nowMs: number): void {
    if (this.checkpoints.length === 0) return
    this._state = 'running'
    this._checkpointIndex = 0
    this._ringsCollected = 0
    this._totalBonusSeconds = 0
    this._lastTime = null
    this._startMs = Number.isFinite(nowMs) ? nowMs : 0
  }

  /** Aborts a running trial back to idle; best/last results are untouched. */
  cancel(): void {
    if (this._state !== 'running') return
    this._state = 'idle'
    this._checkpointIndex = 0
    this._ringsCollected = 0
    this._totalBonusSeconds = 0
  }

  /**
   * Advances the trial if the car is inside the next checkpoint's radius.
   * Returns the events produced by this frame (possibly several, possibly
   * none). Does nothing unless running.
   */
  update(position: { x: number; z: number }, nowMs: number): TrialEvent[] {
    if (this._state !== 'running') return []
    const events: TrialEvent[] = []
    while (this._checkpointIndex < this.checkpoints.length) {
      const checkpoint = this.checkpoints[this._checkpointIndex]
      const distance = distanceTo(position, checkpoint)
      if (distance === null || distance > checkpoint.radius) break
      events.push({ type: 'checkpoint', index: this._checkpointIndex, elapsed: this.elapsed(nowMs) })
      this._checkpointIndex++
      if (this._checkpointIndex === this.checkpoints.length) {
        events.push(this.finish(nowMs))
      }
    }
    return events
  }

  /**
   * Credits one ring bonus. Only counts while running. The timestamp is
   * accepted for symmetry with update()/elapsed(); because bonuses are
   * banked in full (see header), it is not needed to compute the credit.
   */
  recordRing(nowMs: number): TrialEvent[] {
    void nowMs
    if (this._state !== 'running') return []
    this._ringsCollected++
    this._totalBonusSeconds += this.ringBonusSeconds
    return [
      {
        type: 'ring-bonus',
        bonusSeconds: this.ringBonusSeconds,
        totalBonus: this._totalBonusSeconds
      }
    ]
  }

  /**
   * Effective elapsed seconds after ring bonuses. 0 while idle, and frozen
   * at lastTime once finished regardless of the timestamp passed in.
   */
  elapsed(nowMs: number): number {
    if (this._state === 'finished') return this._lastTime ?? 0
    if (this._state !== 'running' || !Number.isFinite(nowMs)) return 0
    return Math.max(0, (nowMs - this._startMs) / 1000 - this._totalBonusSeconds)
  }

  /** The next checkpoint required (the first one while idle), or null when finished/empty. */
  nextCheckpoint(): TrialCheckpoint | null {
    const checkpoint = this.checkpoints[this._checkpointIndex]
    return checkpoint ? { ...checkpoint } : null
  }

  /** Distance to the next checkpoint, or null when there is none / position is invalid. */
  distanceToNext(position: { x: number; z: number }): number | null {
    const checkpoint = this.checkpoints[this._checkpointIndex]
    return checkpoint ? distanceTo(position, checkpoint) : null
  }

  private finish(nowMs: number): TrialEvent {
    const elapsed = this.elapsed(nowMs)
    this._state = 'finished'
    this._lastTime = elapsed
    const isRecord = this._bestTime === null || elapsed < this._bestTime
    if (isRecord) {
      this._bestTime = elapsed
      this.saveBest(elapsed)
    }
    // _bestTime is non-null here: either it already was, or isRecord set it.
    return { type: 'finished', elapsed, best: this._bestTime as number, isRecord }
  }

  private readBest(): number | null {
    if (!this.storage) return null
    try {
      const raw = this.storage.getItem(this.storageKey)
      if (typeof raw !== 'string' || raw.trim() === '') return null
      const value = Number(raw)
      return Number.isFinite(value) && value >= 0 ? value : null
    } catch {
      return null
    }
  }

  private saveBest(seconds: number): void {
    if (!this.storage) return
    try {
      this.storage.setItem(this.storageKey, String(seconds))
    } catch {
      // Persistence is best-effort; the in-memory best still counts.
    }
  }
}

function distanceTo(position: { x: number; z: number }, checkpoint: TrialCheckpoint): number | null {
  if (!Number.isFinite(position.x) || !Number.isFinite(position.z)) return null
  if (!Number.isFinite(checkpoint.x) || !Number.isFinite(checkpoint.z)) return null
  return Math.hypot(position.x - checkpoint.x, position.z - checkpoint.z)
}

/** Formats seconds as m:ss.t (minutes may exceed 59); null/invalid -> '--:--.-'. */
export function formatTrialTime(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '--:--.-'
  // Round via total tenths so 59.96 carries to 1:00.0 instead of 0:60.0.
  const totalTenths = Math.round(seconds * 10)
  const minutes = Math.floor(totalTenths / 600)
  const secs = Math.floor((totalTenths % 600) / 10)
  const tenths = totalTenths % 10
  return `${minutes}:${String(secs).padStart(2, '0')}.${tenths}`
}
