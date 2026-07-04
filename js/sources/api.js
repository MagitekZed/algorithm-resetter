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

const QUERY_SPICE = ['documentary', 'explained', 'deep dive', 'the story of', 'guide', 'how'];

function publishedAfter(recency) {
  const days = recency === 'month' ? 30 : recency === 'year' ? 365 : 0;
  return days ? new Date(Date.now() - days * 86400 * 1000).toISOString() : null;
}

// Search one topic and hydrate candidates with duration/view-count metadata.
// Returns { candidates, query, unitsUsed }.
export async function searchTopic({ key, topic, knobs }) {
  let query = topic.queries[Math.floor(Math.random() * topic.queries.length)];
  if (Math.random() < 0.25) {
    query += ' ' + QUERY_SPICE[Math.floor(Math.random() * QUERY_SPICE.length)];
  }

  const onlyBig = knobs.buckets.length > 0 && knobs.buckets.every((b) => b === 'popular' || b === 'viral');
  const searchParams = {
    key,
    part: 'snippet',
    q: query,
    type: 'video',
    maxResults: '50',
    videoEmbeddable: 'true',
    videoSyndicated: 'true',
    safeSearch: 'moderate',
    order: onlyBig ? 'viewCount' : knobs.recency !== 'any' ? 'date' : 'relevance',
  };
  const dur = durationParam(knobs.minMinutes, knobs.maxMinutes);
  if (dur) searchParams.videoDuration = dur;
  const after = publishedAfter(knobs.recency);
  if (after) searchParams.publishedAfter = after;

  const search = await apiGet('search', searchParams);
  const ids = (search.items || [])
    .map((i) => i.id && i.id.videoId)
    .filter(Boolean);
  if (ids.length === 0) return { candidates: [], query, unitsUsed: 100 };

  const details = await apiGet('videos', {
    key,
    part: 'contentDetails,statistics,snippet,status',
    id: ids.join(','),
    maxResults: '50',
  });

  const minSec = knobs.minMinutes * 60;
  const maxSec = knobs.maxMinutes * 60;
  const candidates = [];
  for (const v of details.items || []) {
    const durationSec = parseDuration(v.contentDetails && v.contentDetails.duration);
    const rating = v.contentDetails && v.contentDetails.contentRating;
    const ageRestricted = rating && rating.ytRating === 'ytAgeRestricted';
    const live = v.snippet && v.snippet.liveBroadcastContent && v.snippet.liveBroadcastContent !== 'none';
    const embeddable = !v.status || v.status.embeddable !== false;
    if (ageRestricted || live || !embeddable) continue;
    if (durationSec < minSec || durationSec > maxSec) continue;
    const viewCount = parseInt((v.statistics && v.statistics.viewCount) || '0', 10) || 0;
    candidates.push({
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
  return { candidates, query, unitsUsed: 101 };
}
