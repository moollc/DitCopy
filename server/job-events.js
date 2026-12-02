"use strict";
// What a job keeps in memory. A 130 GB copy of 477 files produced 5,786 events (5.3 MB), and the status endpoint sent all of it
// on every poll, every 0.4 s. Found by the static leak lint (tools/lint.sh) on 25 Nov 2026. The full record stays in the job log
// on disk. In memory, a finished job keeps what reports, checkpoints and resume need (file results, start, done, errors) and only
// the latest of the bulk progress chatter. A running job is not trimmed: the estimator replays its events.

const BULK = new Set(["progress", "phase_progress", "phase", "heartbeat", "speed_sample", "raw"]);

function isErrorEvent(event) {
  const type = event?.type;
  return type === "error" || (type === "file" && event.status === "error");
}

/** The same events, in order, with only the latest `keepLast` of each bulk type. */
function trimBulkEvents(events, keepLast = 50) {
  const seen = new Map();
  const kept = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e && BULK.has(e.type)) {
      const n = (seen.get(e.type) || 0) + 1;
      seen.set(e.type, n);
      if (n > keepLast) continue;
    }
    kept.push(e);
  }
  return kept.reverse();
}

const errorIndexes = new WeakMap();

/** The errors of a job for the page: at most `max` of the latest, and how many there were in all. */
function errorEvents(events, max = 1000) {
  let index = errorIndexes.get(events);
  if (!index || index.max !== max || index.offset > events.length) {
    index = { offset: 0, max, list: [], total: 0 };
    errorIndexes.set(events, index);
  }
  while (index.offset < events.length) {
    const event = events[index.offset++];
    if (!isErrorEvent(event)) continue;
    index.total++;
    if (max > 0) index.list.push(event);
    // Trim in groups so a run with many failures stays linear too.
    if (index.list.length >= max * 2 && max > 0) index.list.splice(0, max);
  }
  return { list: index.list.slice(-max), total: index.total };
}

/** Forgets the oldest jobs that are not active until at most `max` remain. They stay on disk. Returns how many were forgotten. */
function pruneOldest(jobs, max, isActive) {
  if (jobs.size <= max) return 0;
  const idle = [...jobs.values()].filter((j) => !isActive(j)).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  let dropped = 0;
  for (const j of idle) {
    if (jobs.size <= max) break;
    jobs.delete(j.id);
    dropped++;
  }
  return dropped;
}

module.exports = { BULK, isErrorEvent, trimBulkEvents, errorEvents, pruneOldest };
