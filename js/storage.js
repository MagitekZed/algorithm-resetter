// localStorage persistence. All app state lives here — nothing leaves the browser
// except YouTube Data API calls (see sources/api.js).

const KEYS = {
  apiKey: 'ar.apiKey',
  settings: 'ar.settings',
  presets: 'ar.presets',
  avoid: 'ar.avoid',
  ledger: 'ar.ledger',
  session: 'ar.session',
};

export const DEFAULT_KNOBS = {
  videosPerTopic: 4,
  minMinutes: 5,
  maxMinutes: 15,
  buckets: ['niche', 'mid'],
  recency: 'any', // any | year | month
  watchPct: 55,
  maxMinutesPerVideo: 8,
  wildcard: false,
};

const DEFAULT_SETTINGS = {
  knobs: { ...DEFAULT_KNOBS },
  playerMode: 'embed', // embed | popup
  verified: {}, // { embed: {ok, date}, popup: {ok, date} }
  preflightSeen: false,
  customTopics: [], // [{id, label, queries}]
};

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    console.warn('localStorage write failed', key, e);
  }
}

export const storage = {
  getApiKey() {
    return read(KEYS.apiKey, '');
  },
  setApiKey(key) {
    write(KEYS.apiKey, (key || '').trim());
  },

  getSettings() {
    const s = read(KEYS.settings, null);
    if (!s || typeof s !== 'object') return structuredClone(DEFAULT_SETTINGS);
    return {
      ...structuredClone(DEFAULT_SETTINGS),
      ...s,
      knobs: { ...DEFAULT_KNOBS, ...(s.knobs || {}) },
      verified: { ...(s.verified || {}) },
      customTopics: Array.isArray(s.customTopics) ? s.customTopics : [],
    };
  },
  saveSettings(settings) {
    write(KEYS.settings, settings);
  },

  getPresets() {
    const p = read(KEYS.presets, []);
    return Array.isArray(p) ? p : [];
  },
  savePresets(presets) {
    write(KEYS.presets, presets);
  },

  getAvoid() {
    const a = read(KEYS.avoid, null);
    return a && Array.isArray(a.channels) ? a : { channels: [] };
  },
  saveAvoid(avoid) {
    write(KEYS.avoid, avoid);
  },

  getLedger() {
    const l = read(KEYS.ledger, []);
    return Array.isArray(l) ? l : [];
  },
  addToLedger(entries) {
    const ledger = this.getLedger();
    ledger.push(...entries);
    write(KEYS.ledger, ledger);
  },
  updateLedgerEntry(videoId, sessionId, patch) {
    const ledger = this.getLedger();
    const entry = ledger.find((e) => e.videoId === videoId && e.sessionId === sessionId);
    if (entry) {
      Object.assign(entry, patch);
      write(KEYS.ledger, ledger);
    }
  },
  clearLedger() {
    write(KEYS.ledger, []);
  },
  seenVideoIds() {
    return new Set(this.getLedger().map((e) => e.videoId));
  },

  getSession() {
    return read(KEYS.session, null);
  },
  saveSession(session) {
    write(KEYS.session, session);
  },
  clearSession() {
    try {
      localStorage.removeItem(KEYS.session);
    } catch {
      /* ignore */
    }
  },
};
