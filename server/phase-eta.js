"use strict";

const PHASES = {
  copying: ["work_copy_bytes", "work_copy_files"],
  reading_source: ["work_read_bytes", "work_read_files"],
  rechecking_source: ["work_recheck_bytes", "work_recheck_files"],
  resume_validation: ["work_resume_bytes", "work_resume_files"],
  verifying_destination: ["work_verify_bytes", "work_verify_files"],
};
const WARMUP_BYTES = 1024 ** 3;
const WARMUP_MS = 10000;
const EMA_MS = 45000;
const STREAMS = new WeakMap(); // leak-ok: estimator state lives only as long as the job
const KEYS = ["bytes", "files", "elapsedMs", "largeBytes", "largeFiles", "largeElapsedMs"];
const number = value => Number.isFinite(value) ? Math.max(0, value) : 0;
const counters = sample => Object.fromEntries(KEYS.map(key => [key, number(sample?.[key])]));
const smooth = (prior, sample, ms) => prior == null ? sample : prior + (sample - prior) * -Math.expm1(-ms / EMA_MS);

function newPass(event) {
  return {
    phases: Object.fromEntries(Object.entries(PHASES)
      .filter(([phase]) => phase !== "resume_validation" || event.work_resume_files > 0)
      .map(([phase, [bytes, files]]) => [phase, {
        planned: { bytes: number(event[bytes]), files: number(event[files]), small: number(event.work_small_files_by_phase?.[phase]) },
        done: counters(),
        additional: { bytes: 0, files: 0, small: 0 },
        unreadBytes: 0,
        origin: counters(),
        last: null,
        streamBps: null,
        smallBps: null,
        fileSeconds: null,
        sampledMs: 0,
      }])),
    lastMovement: number(event.elapsedMonotonicMs),
    waiting: false,
    phase: null,
  };
}

function relearn(pass) {
  for (const data of Object.values(pass.phases)) {
    data.origin = data.done;
    data.last = null;
    data.streamBps = null;
    data.smallBps = null;
    data.fileSeconds = null;
    data.sampledMs = 0;
  }
}

function samplePhase(data, done) {
  if (!data.last) {
    // Establish a fresh baseline after the cache burst. Bytes and elapsed time
    // before this snapshot are deliberately absent from either rate.
    if (done.bytes - data.origin.bytes >= WARMUP_BYTES || done.elapsedMs - data.origin.elapsedMs >= WARMUP_MS) {
      data.last = done;
    }
    return;
  }
  const delta = Object.fromEntries(KEYS.map(key => [key, done[key] - data.last[key]]));
  if (delta.bytes < 0 || delta.largeBytes < 0) {
    data.last = done;
    return;
  }
  if (delta.elapsedMs < 1000 || (delta.bytes === 0 && delta.files === 0)) return;
  data.last = done;
  data.sampledMs += delta.elapsedMs;

  if (delta.largeBytes > 0 && delta.largeElapsedMs > 0) {
    const bps = delta.largeBytes * 1000 / delta.largeElapsedMs;
    data.streamBps = smooth(data.streamBps, bps, delta.largeElapsedMs);
  }
  const smallMs = delta.elapsedMs - delta.largeElapsedMs;
  const smallBytes = delta.bytes - delta.largeBytes;
  const smallFiles = delta.files - delta.largeFiles;
  if (smallMs <= 0 || smallFiles <= 0 || smallBytes < 0) return;
  const seconds = smallMs / 1000;
  // Observe file overhead separately from streaming. When only small files
  // have been observed, split their measured time between the two terms so
  // a uniform workload still projects the observed throughput once.
  const transferSeconds = data.streamBps
    ? Math.min(seconds * 0.95, smallBytes / data.streamBps)
    : smallBytes ? seconds / 2 : 0;
  if (transferSeconds > 0) data.smallBps = smooth(data.smallBps, smallBytes / transferSeconds, smallMs);
  data.fileSeconds = smooth(data.fileSeconds, (seconds - transferSeconds) / smallFiles, smallMs);
}

function ingest(pass, event) {
  const t = number(event.elapsedMonotonicMs);
  if (event.type === "estimator_reset") {
    relearn(pass);
    pass.lastMovement = t;
    pass.waiting = false;
  }
  const updates = Object.entries(event.workTimingByPhase || {})
    .filter(([phase]) => Object.hasOwn(pass.phases, phase))
    .map(([phase, value]) => ({ phase, value, data: pass.phases[phase], done: counters(value) }));
  const movements = updates.filter(({ data, done }) => done.bytes > data.done.bytes || done.files > data.done.files);
  const moved = movements.length > 0;
  if (moved) {
    if (pass.waiting) relearn(pass);
    pass.waiting = false;
    pass.lastMovement = t;
  } else if (event.type === "heartbeat" && t - pass.lastMovement >= 5000) {
    pass.waiting = true;
  }
  for (const { data, value, done } of updates) {
    data.done = done;
    data.unreadBytes = number(value.unreadBytes);
    data.additional = { bytes: number(value.addedBytes), files: number(value.addedFiles), small: number(value.addedSmallFiles) };
    samplePhase(data, data.done);
  }
  if (Object.hasOwn(pass.phases, event.phase)) pass.phase = event.phase;
  else if (movements.some(({ phase }) => phase === "resume_validation")) pass.phase = "resume_validation";
  else if (moved && pass.phase === "resume_validation") pass.phase = null;
}

function passState(job) {
  if (!Array.isArray(job.events)) return null;
  let state = STREAMS.get(job);
  if (state?.events !== job.events || state.index > job.events.length) {
    state = { events: job.events, index: 0, pass: null };
    STREAMS.set(job, state);
  }
  while (state.index < job.events.length) {
    const event = job.events[state.index++];
    if (event?.type === "start") {
      state.pass = Object.hasOwn(event, "work_copy_files") ? newPass(event) : null;
    } else if (state.pass && (event?.workTimingByPhase || event?.phase || ["heartbeat", "estimator_reset"].includes(event?.type))) {
      ingest(state.pass, event);
    }
  }
  return state.pass;
}

function range(seconds, settled, roundSeconds) {
  const spread = settled ? Math.min(seconds * 0.2, 240) : seconds * 0.2;
  const low = roundSeconds(Math.max(0, seconds - spread));
  const high = Math.max(low + (seconds < 60 ? 5 : seconds < 600 ? 30 : 60), roundSeconds(seconds + spread));
  return { low, high };
}

function estimatePhases(job, roundSeconds) {
  const pass = passState(job);
  if (!pass) return null;

  const remainingByPhase = {}, remainingFilesByPhase = {}, phaseRatesBps = {}, phaseRatesFps = {};
  const phaseRateSource = {}, phaseEstimates = {};
  const futureDests = job.cascade && job.dest?.length > 1 && (job.pass ?? 1) < 2 ? job.dest.length - 1 : 0;
  let totalSeconds = 0;
  let settled = true;
  const missing = [];

  for (const [phase, data] of Object.entries(pass.phases)) {
    const future = !futureDests || phase === "resume_validation" ? 0
      : phase === "verifying_destination" || (phase === "copying" && job.diskMode === "same") ? futureDests : 1;
    const bytes = Math.max(0, data.planned.bytes + data.additional.bytes - data.done.bytes - data.unreadBytes) + future * data.planned.bytes;
    const files = Math.max(0, data.planned.files + data.additional.files - data.done.files) + future * data.planned.files;
    const small = Math.max(0, data.planned.small + data.additional.small - (data.done.files - data.done.largeFiles)) + future * data.planned.small;
    const large = Math.max(0, files - small);
    remainingByPhase[phase] = bytes;
    remainingFilesByPhase[phase] = files;
    const bps = data.streamBps || data.smallBps;
    const fps = data.fileSeconds > 0 ? 1 / data.fileSeconds : null;
    if (bps) {
      phaseRatesBps[phase] = bps;
      phaseRateSource[phase] = "measured";
    }
    if (fps) phaseRatesFps[phase] = fps;
    if (!bytes && !files) {
      phaseEstimates[phase] = { seconds: 0, rangeSeconds: null };
      continue;
    }
    if ((bytes && !bps) || (large && !data.streamBps) || (small && !fps) || data.sampledMs === 0) {
      phaseEstimates[phase] = { seconds: null, rangeSeconds: null };
      missing.push(phase);
      continue;
    }
    const seconds = (bytes ? bytes / bps : 0) + (fps ? files / fps : 0);
    totalSeconds += seconds;
    const phaseSettled = data.sampledMs >= EMA_MS;
    settled &&= phaseSettled;
    phaseEstimates[phase] = { seconds, rangeSeconds: range(seconds, phaseSettled, roundSeconds) };
  }
  const remainingBytes = Object.values(remainingByPhase).reduce((total, bytes) => total + bytes, 0);
  const base = {
    remainingBytes, remainingByPhase, remainingFilesByPhase, phaseRatesBps, phaseRatesFps,
    phaseRateSource, phaseEstimates, rangeSeconds: null, phase: pass.phase,
  };
  if (["done", "done_with_errors", "error", "cancelled"].includes(job.status)) {
    return { ...base, status: "complete", label: "Complete", remainingBytes: 0 };
  }
  if (!futureDests && job.engineDone) {
    return { ...base, status: "finishing", label: "Finishing reports…", remainingBytes: 0, phase: "finalising" };
  }
  if (pass.waiting) {
    return {
      ...base,
      phaseEstimates: Object.fromEntries(Object.keys(phaseEstimates).map(phase => [phase, { seconds: null, rangeSeconds: null }])),
      status: "waiting",
      label: "Waiting for device progress; estimate suspended",
    };
  }
  if (missing.length || totalSeconds <= 0) {
    return { ...base, status: "learning", label: missing.length ? `Learning (${missing.join(", ")} rates not measured)` : "Learning" };
  }
  const rangeSeconds = range(totalSeconds, settled, roundSeconds);
  return { ...base, status: "range", label: `${rangeSeconds.low}–${rangeSeconds.high} sec`, rangeSeconds };
}

module.exports = { estimatePhases };
