// Queue builder: turns per-topic candidate pools into a session queue under
// diversity constraints, with a bench of spares per topic for refills.

import { BUCKETS } from './sources/api.js';

const bucketIndex = new Map(BUCKETS.map((b, i) => [b.id, i]));

export function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Per-video watch target: watchPct ±8, floored at 90s, capped by maxMinutesPerVideo
// and never past the video's end.
export function computeTarget(durationSec, knobs) {
  const jitter = Math.random() * 16 - 8;
  const pct = Math.min(100, Math.max(5, knobs.watchPct + jitter));
  let target = (durationSec * pct) / 100;
  target = Math.max(target, 90);
  target = Math.min(target, knobs.maxMinutesPerVideo * 60, durationSec);
  return Math.round(target);
}

// Distance from a candidate's bucket to the nearest selected bucket.
// 0 = in a selected bucket; larger = further off-target.
function bucketDistance(candidateBucket, selected) {
  if (!selected || selected.length === 0) return 0;
  const ci = bucketIndex.get(candidateBucket) ?? 2;
  let best = Infinity;
  for (const s of selected) {
    const si = bucketIndex.get(s) ?? 2;
    best = Math.min(best, Math.abs(ci - si));
  }
  return best;
}

function channelOk(candidate, item, perTopicChannels, sessionChannels) {
  return (
    (perTopicChannels.get(candidate.channelId) || 0) < 1 &&
    (sessionChannels.get(candidate.channelId) || 0) < 2
  );
}

// topicResults: [{ topic: {id, label}, candidates: [...] }]
// Returns { items, bench: Map(topicId -> spares[]), notes: [strings] }
export function buildQueue({ topicResults, knobs, avoidChannelIds, seenVideoIds }) {
  const items = [];
  const bench = new Map();
  const notes = [];
  const sessionChannels = new Map();
  const pickedVideoIds = new Set(); // the same video can match several topics

  for (const { topic, candidates } of shuffle(topicResults)) {
    const perTopicChannels = new Map();
    const eligible = shuffle(candidates).filter(
      (c) =>
        !avoidChannelIds.has(c.channelId) &&
        !seenVideoIds.has(c.videoId) &&
        !pickedVideoIds.has(c.videoId)
    );
    // Sort by bucket distance (stable within distance thanks to pre-shuffle).
    eligible.sort(
      (a, b) => bucketDistance(a.bucket, knobs.buckets) - bucketDistance(b.bucket, knobs.buckets)
    );

    const picked = [];
    let relaxed = false;
    for (const c of eligible) {
      if (picked.length >= knobs.videosPerTopic) break;
      if (!channelOk(c, null, perTopicChannels, sessionChannels)) continue;
      if (bucketDistance(c.bucket, knobs.buckets) > 0) relaxed = true;
      picked.push(c);
      pickedVideoIds.add(c.videoId);
      perTopicChannels.set(c.channelId, (perTopicChannels.get(c.channelId) || 0) + 1);
      sessionChannels.set(c.channelId, (sessionChannels.get(c.channelId) || 0) + 1);
    }

    if (picked.length < knobs.videosPerTopic) {
      notes.push(
        `“${topic.label}”: only ${picked.length}/${knobs.videosPerTopic} videos matched your filters.`
      );
    } else if (relaxed) {
      notes.push(`“${topic.label}”: popularity filter was relaxed to fill the queue.`);
    }

    const pickedIds = new Set(picked.map((c) => c.videoId));
    bench.set(
      topic.id,
      eligible.filter((c) => !pickedIds.has(c.videoId))
    );

    for (const c of picked) {
      items.push({
        ...c,
        topicId: topic.id,
        topicLabel: topic.label,
        targetSec: computeTarget(c.durationSec, knobs),
      });
    }
  }

  return { items, bench, notes };
}

// Pull a replacement for a topic from the bench, honoring channel/dedupe
// constraints against the videos currently in the queue.
export function refillFromBench(topicId, topicLabel, bench, currentItems, knobs, avoidChannelIds = null) {
  const spares = bench.get(topicId) || [];
  const sessionChannels = new Map();
  const perTopicChannels = new Map();
  const currentIds = new Set();
  for (const it of currentItems) {
    currentIds.add(it.videoId);
    sessionChannels.set(it.channelId, (sessionChannels.get(it.channelId) || 0) + 1);
    if (it.topicId === topicId) {
      perTopicChannels.set(it.channelId, (perTopicChannels.get(it.channelId) || 0) + 1);
    }
  }
  const idx = spares.findIndex(
    (c) =>
      (perTopicChannels.get(c.channelId) || 0) < 1 &&
      (sessionChannels.get(c.channelId) || 0) < 2 &&
      !currentIds.has(c.videoId) &&
      !(avoidChannelIds && avoidChannelIds.has(c.channelId))
  );
  if (idx === -1) return null;
  const [c] = spares.splice(idx, 1);
  return { ...c, topicId, topicLabel, targetSec: computeTarget(c.durationSec, knobs) };
}

export function estimateSeconds(items) {
  // ~6s of load/ad overhead per video on top of the watch target.
  return items.reduce((sum, it) => sum + it.targetSec + 6, 0);
}

export function formatDuration(totalSec) {
  const sec = Math.max(0, Math.round(totalSec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

export function formatViews(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(n);
}
