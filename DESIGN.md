# Algorithm Resetter — Design

A single-page web tool that seeds your YouTube watch history with a curated-but-random set of videos, so your recommendation algorithm drifts toward fresh territory instead of staying in its bubble. You pick topic lanes; it picks surprising specifics; a mini-player watches them for you.

Status: design agreed 2026-07-04. Target: static site on GitHub Pages, used in desktop Chrome signed in to YouTube.

---

## 1. Principles

- **Steered novelty, not chaos.** Randomness happens *within* user-chosen topics, plus an optional wildcard.
- **Views must count.** Every design choice defers to "does this land in my signed-in watch history as a positive signal?"
- **Positive signals only.** No early bounces: videos are 5–15 minutes long and watched ~half or more before advancing.
- **Passive.** Muted mini-player, auto-advance. The user does something else while it runs.
- **Static and private.** No backend, no accounts, no analytics. Everything lives in localStorage. API key never leaves the browser except to call Google's API.

## 2. The algorithm model we're operating on

What we rely on (from YouTube's public statements + creator analytics folklore):

- Watch history is the primary personalization input; **watch time / percentage watched is the strength** of the signal.
- Quick abandons are weak-to-negative signals — hence the ≥~50% watch rule.
- **Topic clustering** (several videos on one topic in one session) builds a "lane" far faster than scattered singles — hence videos are grouped by topic within a session.
- Sessions must be **signed-in and first-party-attributed** to the user's account, with watch history not paused.
- Manual like/subscribe on genuinely interesting finds is the strongest signal of all — supported via a "watch this properly" escape hatch, never automated.

## 3. Architecture

- **No-build vanilla web app**: `index.html` + `styles.css` + ES modules. Push to GitHub Pages, done. No framework, no bundler.
- **YouTube IFrame Player API** (official embed script) for playback control and duration metadata.
- **YouTube Data API v3** with a user-supplied key = the standard data source. Keyless fallback = curated topic packs (see §5).
- **localStorage** for key, settings, presets, avoid list, seeded-video ledger, session resume state.

Proposed file layout:

```
index.html
styles.css
js/
  app.js          // wiring, state machine
  taxonomy.js     // categories → topic chips → query templates
  queue.js        // queue builder pipeline (§6)
  sources/api.js  // Data API search + hydrate
  sources/packs.js// keyless pack sampling
  player.js       // embed engine + popup engine (§7)
  storage.js      // localStorage schema (§8)
packs/            // keyless topic packs (phase 2)
```

## 4. UI — one page

```
┌────────────────────────────────────────────────────────────┐
│ ALGORITHM RESETTER            [presets ▾] [history] [⚙ key] │
├──────────────────────────┬─────────────────────────────────┤
│ SETUP                    │ PLAYER                          │
│ Topic chips by category  │ ┌─────────────────────────────┐ │
│ (multi-select, max 5)    │ │  embedded player (muted)    │ │
│ [+ freeform topic]       │ └─────────────────────────────┘ │
│ [ ] wildcard topic       │ Now playing: title / channel    │
│                          │ ▶ video 3/16 · topic: Jazz      │
│ videos per topic  [4]    │ watch progress ▓▓▓░░ → target   │
│ length (min)   [5]–[15]  │ session ▓▓░░░░░ ~41 min left    │
│ popularity  [niche ▾]    │ [pause] [skip] [open for real]  │
│ recency     [any ▾]      │ [stop session]                  │
│ watch %     [55]         │ mode: (•) embedded ( ) popup    │
│ max min/video [8]        │ signal check: ✓ verified        │
│      [ SHAKE IT UP ]     │                                 │
├──────────────────────────┴─────────────────────────────────┤
│ QUEUE (pre-flight): grouped by topic, thumb·title·channel· │
│ length·views · [✕ veto] [↻ reroll topic] · est. 63 min     │
│                                      [ START SESSION ]     │
└────────────────────────────────────────────────────────────┘
```

- **Topic chips**: ~12–15 categories (Science & Space, History, Food & Cooking, Music, Crafts & Making, Engineering & DIY, Nature & Outdoors, Sports, Gaming, Arts & Film, Tech, Society & Ideas, Travel & Places, Health & Fitness…), ~8–12 chips each (~120–150 total). Each chip carries: display name, search query template(s) for key mode, optional pack id for keyless. Freeform input adds a custom chip (key mode only). Select up to 5 per session.
- **Knobs** (all tunable, sane defaults): videos per topic (1–10, default 4), video length range (default 5–15 min), popularity dial (deep-cut / niche / mid / popular / viral — multi-select allowed), recency (any / this year / this month), target watch % (30–100, default 55, ±8% per-video jitter), max minutes per video (default 8), wildcard topic on/off (off).
- **Presets** (localStorage): named snapshots of chips + all knobs — e.g. "news detox", "music discovery". Save / load / delete from the presets menu.
- **Queue pre-flight**: always shown before playback; veto any video, reroll a whole topic, see estimated session time (computed from real durations × watch %).
- **History view**: ledger of seeded videos grouped by session, with export (JSON) and clear.
- **⚙ Settings**: API key (with 2-minute "get a free key" walkthrough), avoid list editor, defaults, player mode.

## 5. Data sources

### 5a. Key mode (standard path)

First-run settings walkthrough: Google Cloud Console → create project → enable *YouTube Data API v3* → create API key → paste. Validated with a 1-unit `videos.list` call. Stored in localStorage only.

Per selected topic:

1. `search.list` (100 units): `q=` topic query template (small chance of a random modifier for entropy), `type=video`, `videoDuration` mapped from the length knob, `safeSearch=moderate`, `publishedAfter` per recency knob, `order=` `relevance` (default) / `viewCount` (popular-viral only), `maxResults=50`. NEVER `order=date` — stacking it with q/duration/publishedAfter starves the API's result pool (observed live: 0 results for niche topics). `videoEmbeddable`/`videoSyndicated` are applied ONLY in embed mode; driver/popup play on youtube.com where embeddability is irrelevant.

   **Progressive relaxation (fuzzy fill):** if a topic yields too few strict candidates (< 3× videos-per-topic), retry automatically — first with the upload window widened to any date, then with a different query from the topic's pool; finally accept video lengths ±20% outside the user's range (no extra quota — re-filters the fetched pool). Each retry costs ~101 units; every relaxation is reported in the queue notes so the user knows what loosened.
2. `videos.list` (1 unit, batched ids): `contentDetails` (exact duration → filter to user's range; drop age-restricted via `contentRating.ytRating`), `statistics` (viewCount → popularity bucket), `snippet` (channel), `status` (embeddable).
3. Post-filter to selected popularity bucket(s) — the search API can't filter by view count, so we over-fetch and filter:

| Bucket   | View count |
|----------|-----------|
| deep-cut | < 10k     |
| niche    | 10k–100k  |
| mid      | 100k–1M   |
| popular  | 1M–10M    |
| viral    | > 10M     |

If a bucket leaves too few candidates, relax one bucket outward and note it in the queue UI.

**Quota math**: ~4 topics × ~101 units ≈ 400–500 units per shake. Free tier 10,000/day → 20+ sessions/day. A live "quota used today" estimate shows in settings.

### 5b. Keyless mode (fallback, reduced fidelity — parity not required)

- Topic packs: per-topic curated channel lists (`channelId`, name, size tier) shipped as JSON in `packs/`.
- Freshness: a **nightly GitHub Action** fetches each pack channel's public RSS feed (no API, no quota) server-side and commits a `recent.json` per pack — sidestepping the CORS block on fetching YouTube RSS from the browser. MVP can ship with a build-time snapshot; the Action comes in phase 2.
- Duration (RSS lacks it): probe picked candidates by cueing them in a hidden IFrame player and reading `getDuration()` (official API, no key); out-of-range → replaced.
- Popularity dial maps coarsely to channel size tier + upload age.
- Freeform topics and precise filters are key-mode-only; the UI says so inline rather than hiding them.

## 6. Queue builder rules

- Pull candidates per topic (§5), shuffle, then pick `videosPerTopic` under constraints:
  - **Channel diversity**: max 1 video per channel per topic, max 2 per channel per session.
  - **No repeats**: skip anything in the seeded-video ledger.
  - **Avoid list**: skip banned channels/topics.
  - Skip live/upcoming broadcasts (`liveBroadcastContent !== "none"`); Shorts are excluded by the ≥5 min filter naturally.
- Keep leftover candidates as a **bench** per topic: vetoes, playback errors, and skips auto-refill from the bench to hit target counts.
- Session order: topics shuffled, **videos kept clustered by topic** (clustering is the algorithmic point), light shuffle within a topic.
- Wildcard (if on): one extra topic drawn from the full taxonomy outside the user's picks, at `videosPerTopic` count.

## 7. Playback engine

### 7a. Embedded mode (default)

- IFrame Player API, `autoplay=1&mute=1&playsinline=1` (muted autoplay is universally allowed).
- On ready: `getDuration()` → per-video target = duration × (watch% ± jitter), clamped to `[90s, maxMinutesPerVideo]` and never past video end.
- Poll `getCurrentTime()` every 1s → advance at target. Ads don't advance `currentTime`, so ad time is naturally excluded. `ENDED` state also advances.
- Watchdog: if state says playing but `currentTime` freezes >30s → reload video once, then skip + refill from bench. Embed-refused videos (errors 101/150) → skip + refill.
- Controls: pause, skip now, stop, and **"open for real"** — opens the current video on youtube.com in a new tab (for genuine interest; that click-through is itself a great signal), and flags it in the ledger.

### 7b. Popup playlist mode (default)

For maximum attribution certainty: ONE popup opened (user gesture at Start) on `youtube.com/watch_videos?video_ids=…` — YouTube's anonymous-playlist endpoint (≤50 ids) — and YouTube advances through the queue natively. Videos play **full length** (the strongest watch signal); the user mutes once (press M) and the whole session stays muted.

Why not per-video navigation: youtube.com's cross-origin-opener-policy severs the popup handle on load (observed live 2026-07-04) — the named window can't be re-navigated, monitored, or closed afterward. Consequences the UI embraces: the main page tracks progress by wall clock only (estimates), Skip re-syncs the tracker rather than controlling playback, Ban applies from the next shake, and Stop stops tracking while the user closes the popup themselves.

Field result 2026-07-04: embedded views did NOT land in watch history on default Chrome — even with third-party cookies allowed (YouTube isolates embed sessions server-side) — while popup playback did. Popup playlist is the no-install default; embed remains behind the verification wizard.

### 7c-bis. Driver mode (Tampermonkey userscript — recommended)

The userscript at `driver/algorithm-resetter.user.js` (installed via Tampermonkey, auto-updates from the Pages URL) runs with two personalities:

- **Bridge** (on this app's origin): announces itself via `documentElement.dataset.arDriver` + an `ar-driver-ready` event; relays app commands (JSON in a `#ar-bridge-out` node + `ar-app-cmd` events) into Tampermonkey's cross-site GM value storage; relays driver state (`ar_state` value changes) back as `ar-driver-state` events.
- **Driver** (on youtube.com/watch): reads the queue from GM storage, mutes the real `<video>`, counts content time (ad time excluded via `#movie_player.ad-showing`), advances at the dwell target by navigating to the next watch URL (2s before natural end to beat YouTube's own autoplay), renders a mini HUD (progress, pause/skip/stop), and executes app commands: pause/resume/skip/stop/setQueue (the last powers mid-session channel bans).

This is first-party playback (always counts) WITH full control and real telemetry — the app's DriverEngine consumes actual progress instead of wall-clock estimates. A 45s silence watchdog pauses the app session if the YouTube window closes; Resume reopens it. GM value keys: `ar_queue`, `ar_state`, `ar_cmd`.

### 7c. Attribution verification (first-run wizard)

The embed carries your YouTube login only if the browser sends third-party cookies (default desktop Chrome: yes; Safari/Firefox/incognito/strict settings: no). Since "it must count" is the whole point, verify rather than assume:

1. Pre-flight checklist card: signed in to YouTube in this profile · watch history **not paused** · (embed mode) third-party cookies not blocked.
2. After the first video of the first session, show a card linking to `youtube.com/feed/history`: *"Is that video at the top of your history?"* → **Yes** stores `verified: true` (green badge thereafter) → **No** recommends one-click switch to popup mode and re-verifies there.
3. Re-prompt verification if the player mode changes or verification is >30 days old.

## 8. localStorage schema (sketch)

```js
ar.apiKey        // string
ar.settings      // { defaults for all knobs, playerMode, verified: {mode, date} }
ar.presets       // [{ name, chips: [...], knobs: {...} }]
ar.avoid         // { channels: [{id, name}], topics: [string] }
ar.ledger        // [{ videoId, title, channelId, topic, sessionId, ts, openedForReal }]
ar.session       // in-flight session state (queue, index) → resume prompt on reload
```

## 9. Edge cases

- **Bad/exhausted key** → clear error message, offer keyless mode for this session.
- **Embed-refused / age-restricted / region-blocked video** → auto-skip + bench refill (key mode also pre-filters embeddable + age rating).
- **Video shorter than metadata claimed / removed** → error event → skip + refill.
- **Tab closed mid-session** → `ar.session` persists → "resume session?" on next load.
- **Too few candidates after filters** → relax popularity bucket outward, then reduce count for that topic, and say so in the queue UI rather than silently under-filling.
- **Multiple tabs** → sessions are independent; last-write-wins on the ledger is acceptable for a personal tool.

## 10. Privacy & ToS stance

All state is local to the browser. The API key goes only to `googleapis.com`. This tool automates *your own* viewing, in *your own* signed-in browser, through YouTube's official embed player or real watch pages — it is not view inflation at scale and performs no automated engagement (no likes, subs, comments). README states this plainly.

## 11. Build phases

1. **MVP — key mode, embed player** *(the usable product)*: page layout, taxonomy (~120 chips), knobs, queue builder + pre-flight, embedded playback engine with bench refill, popup mode toggle, verification wizard, ledger + history view, presets, avoid list, settings/key walkthrough. Deploy to GitHub Pages.
2. **Keyless packs**: curated channel packs for the ~30 most popular chips, build-time snapshot, nightly GitHub Action refresh, hidden-player duration probe.
3. **Polish**: search-history seeding option (popup mode only, default off), quota meter, settings export/import, dark mode, responsive tweaks.
