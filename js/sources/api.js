// YouTube Data API v3 layer. Costs: search.list = 100 units, videos.list = 1 unit.
// The free daily quota is 10,000 units, so a full shake (~5-6 topics) uses ~600.

const API_BASE = 'https://www.googleapis.com/youtube/v3';

export class ApiError extends Error {
  constructor(message, reason, status) {
    super(message);
    this.reason = reason || 'unknown';
    this.status = status || 0;
  }
  get friendly() {
    switch (this.reason) {
      case 'quotaExceeded':
      case 'dailyLimitExceeded':
        return 'Your API key has hit its daily quota. It resets at midnight Pacific time.';
      case 'keyInvalid':
      case 'badRequest':
        return 'The API key was rejected by Google. Double-check it in settings.';
      case 'forbidden':
      case 'accessNotConfigured':
        return 'The key exists but the YouTube Data API v3 is not enabled for its project (or the key is restricted away from this site).';
      case 'network':
        return 'Could not reach the YouTube API — check your connection.';
      default:
        return `YouTube API error: ${this.message}`;
    }
  }
}

async function apiGet(endpoint, params) {
  const url = `${API_BASE}/${endpoint}?${new URLSearchParams(params)}`;
  let res;
  try {
    res = await fetch(url);
  } catch {
    throw new ApiError('network failure', 'network', 0);
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON response */
  }
  if (!res.ok) {
    const errInfo = body && body.error;
    const reason =
      (errInfo && errInfo.errors && errInfo.errors[0] && errInfo.errors[0].reason) ||
      (res.status === 403 ? 'forbidden' : res.status === 400 ? 'badRequest' : 'unknown');
    throw new ApiError((errInfo && errInfo.message) || `HTTP ${res.status}`, reason, res.status);
  }
  return body;
}

export async function validateKey(key) {
  // videos.list with a known id costs 1 unit; throws ApiError if the key is bad.
  await apiGet('videos', { key, part: 'id', id: 'jNQXAC9IVRw' });
  return true;
}

// "PT1H2M3S" -> seconds. Also tolerates day components ("P1DT2H").
export function parseDuration(iso) {
  if (typeof iso !== 'string') return 0;
  const m = iso.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return 0;
  const [, d, h, min, s] = m.map((x) => parseInt(x || '0', 10));
  return d * 86400 + h * 3600 + min * 60 + s;
}

export const BUCKETS = [
  { id: 'deep-cut', label: 'Deep cut', hint: '< 10k views', max: 1e4 },
  { id: 'niche', label: 'Niche', hint: '10k–100k', max: 1e5 },
  { id: 'mid', label: 'Mid', hint: '100k–1M', max: 1e6 },
  { id: 'popular', label: 'Popular', hint: '1M–10M', max: 1e7 },
  { id: 'viral', label: 'Viral', hint: '> 10M', max: Infinity },
];

export function bucketOf(viewCount) {
  for (const b of BUCKETS) {
    if (viewCount < b.max) return b.id;
  }
  return 'viral';
}

// Map the user's length range onto the search API's coarse videoDuration
// filter, which must be a SUPERSET of the range (post-filtering trims excess).
// API buckets: short < 4 min, medium = 4-20 min inclusive, long > 20 min.
function durationParam(minMinutes, maxMinutes) {
  if (minMinutes > 20) return 'long';
  if (maxMinutes < 4) return 'short';
  if (minMinutes >= 4 && maxMinutes <= 20) return 'medium';
  return null; // range straddles the API's buckets; rely on post-filtering
}

const QUERY_SPICE = ['documentary', 'explained', 'deep dive', 'guide'];

function publishedAfter(recency) {
  const days = recency === 'month' ? 30 : recency === 'year' ? 365 : 0;
  return days ? new Date(Date.now() - days * 86400 * 1000).toISOString() : null;
}

function pickQuery(topic, exclude) {
  const pool = topic.queries.filter((q) => !exclude.includes(q));
  if (pool.length === 0) return null;
  return pool[Math.floor(Math.random() * pool.length)];
}

// One search.list + videos.list round trip. Filters that would empty niche
// results are the ATTEMPT's job, not hard-coded: order=date is never used
// (stacking it with q/duration/publishedAfter starves the API's result pool),
// and embeddable/syndicated restrictions only apply when the videos will
// actually play in the on-page embed.
async function runSearch({ key, query, after, order, knobs, needEmbeddable }) {
  const searchParams = {
    key,
    part: 'snippet',
    q: query,
    type: 'video',
    maxResults: '50',
    safeSearch: 'moderate',
    order,
  };
  if (needEmbeddable) {
    searchParams.videoEmbeddable = 'true';
    searchParams.videoSyndicated = 'true';
  }
  const dur = durationParam(knobs.minMinutes, knobs.maxMinutes);
  if (dur) searchParams.videoDuration = dur;
  if (after) searchParams.publishedAfter = after;

  const search = await apiGet('search', searchParams);
  const ids = (search.items || []).map((i) => i.id && i.id.videoId).filter(Boolean);
  if (ids.length === 0) return { hydrated: [], unitsUsed: 100 };

  const details = await apiGet('videos', {
    key,
    part: 'contentDetails,statistics,snippet,status',
    id: ids.join(','),
    maxResults: '50',
  });

  const hydrated = [];
  for (const v of details.items || []) {
    const durationSec = parseDuration(v.contentDetails && v.contentDetails.duration);
    const rating = v.contentDetails && v.contentDetails.contentRating;
    const ageRestricted = rating && rating.ytRating === 'ytAgeRestricted';
    const live = v.snippet && v.snippet.liveBroadcastContent && v.snippet.liveBroadcastContent !== 'none';
    const embeddable = !v.status || v.status.embeddable !== false;
    if (ageRestricted || live) continue;
    if (needEmbeddable && !embeddable) continue;
    const viewCount = parseInt((v.statistics && v.statistics.viewCount) || '0', 10) || 0;
    hydrated.push({
      videoId: v.id,
      title: (v.snippet && v.snippet.title) || '(untitled)',
      channelId: (v.snippet && v.snippet.channelId) || '',
      channelTitle: (v.snippet && v.snippet.channelTitle) || '',
      durationSec,
      viewCount,
      bucket: bucketOf(viewCount),
      publishedAt: (v.snippet && v.snippet.publishedAt) || '',
    });
  }
  return { hydrated, unitsUsed: 101 };
}

// Search one topic with progressive relaxation: strict first, then widen the
// upload window, then try a different query angle — stopping as soon as we
// have enough usable candidates. Each extra attempt costs another ~101 units.
// Returns { candidates, query, unitsUsed, relaxations }.
export async function searchTopic({ key, topic, knobs, playerMode }) {
  const needEmbeddable = playerMode === 'embed';
  const onlyBig =
    knobs.buckets.length > 0 && knobs.buckets.every((b) => b === 'popular' || b === 'viral');
  const order = onlyBig ? 'viewCount' : 'relevance';
  const after = publishedAfter(knobs.recency);
  const need = Math.max(6, knobs.videosPerTopic * 3); // picks + bench buffer

  let q1 = pickQuery(topic, []);
  if (Math.random() < 0.15) {
    q1 += ' ' + QUERY_SPICE[Math.floor(Math.random() * QUERY_SPICE.length)];
  }
  const q2 = pickQuery(topic, [q1]);

  const attempts = [{ query: q1, after, order, note: null }];
  if (after) {
    attempts.push({ query: q1, after: null, order, note: 'widened to any upload date' });
    if (q2) attempts.push({ query: q2, after: null, order, note: 'tried a different search angle' });
  } else if (q2) {
    attempts.push({ query: q2, after: null, order, note: 'tried a different search angle' });
  }

  const minSec = knobs.minMinutes * 60;
  const maxSec = knobs.maxMinutes * 60;
  const inStrict = (c) => c.durationSec >= minSec && c.durationSec <= maxSec;

  const seen = new Set();
  const pool = [];
  const relaxations = [];
  let unitsUsed = 0;
  let usedQuery = q1;

  for (const att of attempts) {
    if (pool.filter(inStrict).length >= need) break;
    const { hydrated, unitsUsed: units } = await runSearch({
      key,
      query: att.query,
      after: att.after,
      order: att.order,
      knobs,
      needEmbeddable,
    });
    unitsUsed += units;
    let added = 0;
    for (const c of hydrated) {
      if (seen.has(c.videoId)) continue;
      seen.add(c.videoId);
      pool.push(c);
      added++;
    }
    if (att.note && added > 0) {
      relaxations.push(att.note);
      usedQuery = att.query;
    }
  }

  // Strict length range first; if starved, tolerate ±20% around the range.
  let candidates = pool.filter(inStrict);
  if (candidates.length < need) {
    const tolerant = pool.filter(
      (c) => !inStrict(c) && c.durationSec >= minSec * 0.8 && c.durationSec <= maxSec * 1.2
    );
    if (tolerant.length > 0) {
      candidates = candidates.concat(tolerant);
      relaxations.push('allowed lengths ±20% outside your range');
    }
  }

  return { candidates, query: usedQuery, unitsUsed, relaxations };
}
