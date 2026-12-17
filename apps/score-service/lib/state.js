// Canonical MatchState model + derivations + manual actions + delayed timeline.
// Producers: mapping module (feed), manual REST, mock/replay sources.
// Consumers: HTTP SSE (overlay, status page), drawtext file.

import { deepClone } from './util.js';

export const SET_TARGET_REGULATION = 25;
export const SET_TARGET_DECIDER = 15;
export const SETS_TO_WIN = 3;

export function emptyState(matchId = null) {
  return {
    match: {
      id: matchId,
      status: 'unknown',        // pre-match | live | finished | unknown (derived unless metadata says)
      mode: 'none',             // nevobo | manual | mock | replay
      // Manual override: true while the operator owns the score — source
      // events are ignored until the resume-feed action clears it.
      manualOverride: false,
      scheduledAt: null,
      startedAt: null,
      venue: null,
      feedOk: false,
      feedLastEventAt: null,
    },
    teams: {
      a: { name: 'Team A', short: 'A', logo: null },
      b: { name: 'Team B', short: 'B', logo: null },
    },
    sets: [],
    serving: null,              // 'a' | 'b' | null
    timeouts: { a: 0, b: 0, active: null },
    updatedAt: null,
  };
}

/**
 * Is a volleyball set finished?
 * Sets 1-4 to 25 with 2-point margin; decider (5th) to 15 with 2-point margin.
 */
export function setComplete(a, b, setIndex) {
  const target = setIndex === 4 ? SET_TARGET_DECIDER : SET_TARGET_REGULATION;
  return (a >= target || b >= target) && Math.abs(a - b) >= 2;
}

/**
 * Derive everything derivable. Mutates state in place and returns it.
 * Derived: per-set `complete`, current-set index is implicit (last entry),
 * sets-won fallback, match.startedAt, match.status (unless already set by feed/metadata).
 */
export function derive(state) {
  state.sets.forEach((s, i) => {
    // `manuallyClosed` survives derive(): a volunteer may close a set before
    // the score math says so (e.g. retired opponent); feed updates reset it.
    s.complete = s.manuallyClosed === true || setComplete(s.a, s.b, i);
  });

  const wonA = state.sets.filter((s) => s.complete && s.a > s.b).length;
  const wonB = state.sets.filter((s) => s.complete && s.b > s.a).length;
  state.setsWon = { a: wonA, b: wonB };
  // If the feed carries only `stand` (sets won) and no per-set detail, honour it.
  if (state._stand && state.sets.length === 0) state.setsWon = { ...state._stand };

  if (state.match.startedAt === null && state.sets.length > 0) {
    state.match.startedAt = state.updatedAt;
  }
  // Match status: 'finished' is sticky (explicit values win); 'pre-match'
  // yields to live as soon as sets arrive — otherwise a scheduled match that
  // starts delivering scores would be labelled pre-match forever.
  if (state.match.status !== 'finished') {
    if (state.sets.length > 0) {
      state.match.status = (wonA >= SETS_TO_WIN || wonB >= SETS_TO_WIN) ? 'finished' : 'live';
    } else if (state.match.status !== 'live') {
      state.match.status = state.match.scheduledAt ? 'pre-match' : 'unknown';
    }
  }
  return state;
}

/**
 * Apply a normalised livescore event (output of mapping/nevobo.js mapLivescoreEvent).
 * Returns {changed, state}. `changed` is false when nothing visible moved.
 */
export function applyLivescore(state, ev) {
  const before = JSON.stringify({ sets: state.sets, status: state.match.status });
  if (Array.isArray(ev.sets) && ev.sets.length) {
    // `sets` is authoritative: per-set scores, last entry = in-progress set.
    state.sets = ev.sets.map((pair) => ({
      a: Number(pair[0]) || 0,
      b: Number(pair[1]) || 0,
      complete: false, // recomputed by derive()
    }));
    state._stand = null;
  } else if (Array.isArray(ev.stand) && ev.stand.length === 2) {
    // Fallback when an event carries only `stand` (sets won).
    state._stand = { a: Number(ev.stand[0]) || 0, b: Number(ev.stand[1]) || 0 };
  }
  state.updatedAt = ev.at || new Date().toISOString();
  state.match.feedLastEventAt = state.updatedAt;
  state.match.feedOk = true;
  derive(state);
  const after = JSON.stringify({ sets: state.sets, status: state.match.status });
  return { changed: before !== after, state };
}

/** Apply normalised metadata (mapping/nevobo.js mapMetadata). */
export function applyMetadata(state, meta) {
  if (meta.teams?.a) Object.assign(state.teams.a, meta.teams.a);
  if (meta.teams?.b) Object.assign(state.teams.b, meta.teams.b);
  if (meta.scheduledAt) state.match.scheduledAt = meta.scheduledAt;
  if (meta.venue) state.match.venue = meta.venue;
  if (meta.statusText === 'pre-match' || meta.statusText === 'finished') {
    state.match.status = meta.statusText;
  }
  derive(state);
  return state;
}

// ---------------------------------------------------------------------------
// Manual actions (always available, even mid-match against a live feed)
// ---------------------------------------------------------------------------

export function manualAction(state, action, ts = new Date().toISOString()) {
  const hist = (state._history ||= []);
  const push = (fn) => {
    hist.push({ ts, undo: snapshotUndo(state) });
    if (hist.length > 100) hist.shift();
    fn();
    state.updatedAt = ts;
    derive(state);
  };
  const current = () => {
    if (state.sets.length === 0) state.sets.push({ a: 0, b: 0, complete: false });
    return state.sets[state.sets.length - 1];
  };
  switch (action?.type) {
    case 'point': {
      const team = action.team === 'b' ? 'b' : 'a';
      push(() => { current()[team] += 1; state.serving = team; });
      break;
    }
    case 'undo': {
      const last = hist.pop();
      if (last) restoreUndo(state, last.undo);
      state.updatedAt = ts;
      derive(state);
      break;
    }
    case 'serve': {
      push(() => { state.serving = action.team === 'b' ? 'b' : 'a'; });
      break;
    }
    case 'timeout': {
      push(() => {
        state.timeouts.active = { team: action.team, since: ts };
        state.timeouts[action.team] += 1;
      });
      break;
    }
    case 'timeout-end': {
      push(() => { state.timeouts.active = null; });
      break;
    }
    case 'next-set': {
      push(() => {
        const cur = current();
        if (!cur.complete) { cur.complete = true; cur.manuallyClosed = true; }
        state.sets.push({ a: 0, b: 0, complete: false });
      });
      break;
    }
    case 'correct-set': {
      push(() => {
        const i = Math.min(Number(action.setIndex) || state.sets.length - 1, state.sets.length - 1);
        if (i >= 0) {
          if (action.a !== undefined) state.sets[i].a = Number(action.a) || 0;
          if (action.b !== undefined) state.sets[i].b = Number(action.b) || 0;
        }
      });
      break;
    }
    case 'reset': {
      push(() => {
        const mode = state.match.mode;
        Object.assign(state, emptyState(state.match.id));
        state.match.mode = mode;
      });
      break;
    }
    default:
      throw new Error(`unknown manual action: ${action?.type}`);
  }
  return state;
}

function snapshotUndo(state) {
  return {
    sets: deepClone(state.sets),
    serving: state.serving,
    timeouts: deepClone(state.timeouts),
  };
}
function restoreUndo(state, snap) {
  state.sets = snap.sets;
  state.serving = snap.serving;
  state.timeouts = snap.timeouts;
}

// ---------------------------------------------------------------------------
// Delayed timeline: overlay can lag the live state by N seconds so the
// scoreboard does not spoil the action ahead of the video latency.
// ---------------------------------------------------------------------------

export class DelayedTimeline {
  constructor(pruneSec = 900) {
    this.snapshots = []; // [{at: epochMs, state}]
    this.pruneMs = pruneSec * 1000;
  }

  push(state, at = Date.now()) {
    this.snapshots.push({ at, state: deepClone(state) });
    const cutoff = at - this.pruneMs;
    while (this.snapshots.length && this.snapshots[0].at < cutoff) this.snapshots.shift();
  }

  /** Newest snapshot with at <= timeMs, or null. */
  at(timeMs) {
    let best = null;
    for (const s of this.snapshots) {
      if (s.at <= timeMs) best = s;
      else break;
    }
    return best?.state ?? null;
  }

  clear() { this.snapshots.length = 0; }
}
