// Playback engines. Both expose the same surface:
//   play(item), pause(), resume(), interrupt(), stopAll(), destroy()
// and report through callbacks:
//   onProgress(watchedSec, targetSec), onDone(item, reason), onFault(item, detail)
//
// interrupt() ends bookkeeping for the current video but keeps resources warm
// (embed player instance / popup window) so the next play() is a navigation —
// crucial for popup mode, where creating a NEW window needs a user gesture but
// navigating an existing named window does not.
//
// EmbedEngine drives the official IFrame Player API (muted autoplay, measured
// progress — ad time never advances getCurrentTime so it's excluded naturally).
// PopupEngine drives a named popup window on real youtube.com (first-party,
// always counts) with wall-clock timers, since cross-origin state is unreadable.

let ytApiPromise = null;

export function loadYouTubeApi() {
  if (window.YT && window.YT.Player) return Promise.resolve();
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve, reject) => {
    // On failure, un-cache so a later play() retries the load.
    const fail = (err) => {
      ytApiPromise = null;
      clearTimeout(timer);
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error('YouTube player script timed out.')), 15000);
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prev === 'function') prev();
      clearTimeout(timer);
      resolve();
    };
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    tag.onerror = () => fail(new Error('Failed to load the YouTube player script.'));
    document.head.appendChild(tag);
  });
  return ytApiPromise;
}

// Ads freeze getCurrentTime (prerolls freeze it at 0) while state is PLAYING,
// so the frozen budget must comfortably exceed an unskipped ad pod.
const STALL_LIMIT_S = 120; // frozen currentTime while PLAYING/BUFFERING
const STUCK_LIMIT_S = 45; // parked in UNSTARTED/CUED

export class EmbedEngine {
  constructor(containerId, callbacks) {
    this.containerId = containerId;
    this.cb = callbacks;
    this.player = null;
    this.item = null;
    this.timer = null;
    this.paused = false;
    this.lastTime = -1;
    this.frozenTicks = 0;
    this.stuckTicks = 0;
    this.retried = false;
    this.finished = false;
    this.destroyed = false;
    this.playToken = 0;
  }

  async play(item) {
    // play() suspends on awaits (the API script can take seconds on first
    // load); if the engine is destroyed or superseded meanwhile, the resumed
    // continuation must not resurrect a zombie player that double-drives the
    // session.
    const token = ++this.playToken;
    await loadYouTubeApi();
    if (this.destroyed || token !== this.playToken) return;

    this.item = item;
    this.paused = false;
    this.finished = false;
    this.lastTime = -1;
    this.frozenTicks = 0;
    this.stuckTicks = 0;
    this.retried = false;

    if (!this.player) {
      await new Promise((resolve) => {
        this.player = new YT.Player(this.containerId, {
          width: '100%',
          height: '100%',
          videoId: item.videoId,
          playerVars: {
            autoplay: 1,
            playsinline: 1,
            rel: 0,
            origin: window.location.origin,
          },
          events: {
            onReady: (e) => {
              e.target.mute();
              e.target.playVideo();
              resolve();
            },
            onStateChange: (e) => this._onState(e),
            onError: (e) => this._onError(e),
          },
        });
      });
    } else {
      this.player.mute();
      this.player.loadVideoById(item.videoId);
    }
    if (this.destroyed || token !== this.playToken) {
      if (this.destroyed && this.player) {
        try {
          this.player.destroy();
        } catch {
          /* ignore */
        }
        this.player = null;
      }
      return;
    }
    this._startPolling();
  }

  // The player instance is reused across videos, so terminal events can arrive
  // late and belong to the PREVIOUS video. Ignore any that don't match.
  _eventIsStale() {
    if (!this.item) return true;
    try {
      const data = this.player.getVideoData && this.player.getVideoData();
      if (data && data.video_id && data.video_id !== this.item.videoId) return true;
    } catch {
      /* treat as current */
    }
    return false;
  }

  _onState(e) {
    if (e.data === YT.PlayerState.ENDED && !this._eventIsStale()) this._finish('ended');
  }

  _onError(e) {
    // 101/150: embedding disabled; 100: not found/private; 2: bad id; 5: player error
    if (this.finished || this._eventIsStale()) return;
    const item = this.item;
    this.finished = true;
    this._stopPolling();
    this.cb.onFault(item, `player error ${e.data}`);
  }

  _startPolling() {
    this._stopPolling();
    this.timer = setInterval(() => this._tick(), 1000);
  }

  _stopPolling() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  _tick() {
    if (!this.player || !this.item || this.paused || this.finished) return;
    let t = 0;
    let state = -1;
    try {
      t = this.player.getCurrentTime() || 0;
      state = this.player.getPlayerState();
    } catch {
      return;
    }

    this.cb.onProgress(t, this.item.targetSec);

    if (t >= this.item.targetSec) {
      this._finish('target');
      return;
    }

    const advancing = Math.abs(t - this.lastTime) >= 0.25;
    if (advancing) {
      this.frozenTicks = 0;
      this.stuckTicks = 0;
    } else if (state === YT.PlayerState.PLAYING || state === YT.PlayerState.BUFFERING) {
      // Includes prerolls (t frozen at 0 while an ad plays) — generous budget.
      this.frozenTicks++;
      if (this.frozenTicks >= STALL_LIMIT_S) this._recoverOrFault('stalled', t);
    } else if (state === -1 /* unstarted */ || state === YT.PlayerState.CUED) {
      this.stuckTicks++;
      if (this.stuckTicks >= STUCK_LIMIT_S) this._recoverOrFault('never started', t);
    }
    this.lastTime = t;
  }

  // One reload attempt before giving up on the video.
  _recoverOrFault(kind, t) {
    this.frozenTicks = 0;
    this.stuckTicks = 0;
    if (!this.retried) {
      this.retried = true;
      try {
        this.player.loadVideoById({ videoId: this.item.videoId, startSeconds: Math.floor(t) });
        this.player.mute();
      } catch {
        /* fall through to fault on next expiry */
      }
      return;
    }
    const item = this.item;
    this.finished = true;
    this._stopPolling();
    this.cb.onFault(item, kind);
  }

  _finish(reason) {
    if (this.finished) return;
    this.finished = true;
    this._stopPolling();
    const item = this.item;
    try {
      this.player.pauseVideo();
    } catch {
      /* ignore */
    }
    this.cb.onDone(item, reason);
  }

  pause() {
    this.paused = true;
    try {
      this.player && this.player.pauseVideo();
    } catch {
      /* ignore */
    }
  }

  resume() {
    this.paused = false;
    try {
      this.player && this.player.playVideo();
    } catch {
      /* ignore */
    }
  }

  // Stop tracking the current video but keep the player for the next one.
  interrupt() {
    this.finished = true;
    this._stopPolling();
    try {
      this.player && this.player.pauseVideo();
    } catch {
      /* ignore */
    }
  }

  stopAll() {
    this._stopPolling();
    this.finished = true;
    try {
      this.player && this.player.stopVideo();
    } catch {
      /* ignore */
    }
  }

  destroy() {
    this.destroyed = true;
    this.stopAll();
    try {
      this.player && this.player.destroy();
    } catch {
      /* ignore */
    }
    this.player = null;
  }
}

export class PopupBlockedError extends Error {}

// youtube.com's cross-origin-opener-policy SEVERS the popup handle as soon as
// the page loads: we cannot navigate, monitor, mute, or close the window after
// opening it. So popup mode opens ONE window on an anonymous playlist
// (youtube.com/watch_videos?video_ids=..., max 50 ids) and YouTube advances
// through the queue natively — videos play FULL length (the strongest watch
// signal). This engine only tracks estimated progress by wall clock.
const PLAYLIST_GAP_S = 3; // rough per-video transition overhead
export const PLAYLIST_MAX = 50;

export function playlistPlaySec(item) {
  return Math.max(30, (item.durationSec || 0) + PLAYLIST_GAP_S);
}

export class PlaylistEngine {
  constructor(callbacks) {
    this.cb = callbacks;
    this.win = null;
    this.opened = false;
    this.item = null;
    this.timer = null;
    this.playSec = 0;
    this.itemStart = 0; // ms timestamp this item nominally started
    this.scheduleAt = 0; // ms timestamp the next item is expected to start
    this.pausedAt = 0;
    this.paused = false;
    this.finished = false;
  }

  // One-time per session/resume — must be called within a user gesture.
  openPlaylist(items) {
    const ids = items.slice(0, PLAYLIST_MAX).map((i) => encodeURIComponent(i.videoId));
    const url =
      ids.length === 1
        ? `https://www.youtube.com/watch?v=${ids[0]}`
        : `https://www.youtube.com/watch_videos?video_ids=${ids.join(',')}`;
    const win = window.open(url, 'ar_popup', 'width=640,height=420');
    if (!win) throw new PopupBlockedError('Popup blocked');
    this.win = win;
    this.opened = true;
    this.scheduleAt = Date.now();
  }

  async play(item) {
    if (!this.opened) throw new PopupBlockedError('Playlist window not open');
    this.item = item;
    this.playSec = playlistPlaySec(item);
    // Wall-clock schedule, NOT tick counting: background tabs get their timers
    // throttled to as little as one wake per minute, and this page is by
    // definition backgrounded while the popup plays. Elapsed time is computed
    // from timestamps, so late wake-ups cascade overdue items through onDone
    // until the tracker catches back up to real time.
    this.itemStart = this.scheduleAt || Date.now();
    this.scheduleAt = this.itemStart + this.playSec * 1000;
    this.paused = false;
    this.finished = false;
    this._startTimer();
    setTimeout(() => this._tick(), 0); // fire immediately for overdue items
  }

  _startTimer() {
    this._stopTimer();
    this.timer = setInterval(() => this._tick(), 1000);
  }

  _tick() {
    if (this.paused || this.finished || !this.item) return;
    // NOTE: win.closed is unreliable after COOP severing — don't consult it.
    const elapsed = (Date.now() - this.itemStart) / 1000;
    this.cb.onProgress(Math.min(elapsed, this.playSec), this.playSec);
    if (elapsed >= this.playSec) {
      this.finished = true;
      this._stopTimer();
      this.cb.onDone(this.item, 'target');
    }
  }

  _stopTimer() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  pause() {
    // Pauses the TRACKER only — pause the actual video inside the popup.
    if (!this.paused) {
      this.paused = true;
      this.pausedAt = Date.now();
    }
  }

  resume() {
    if (this.paused) {
      const delta = Date.now() - this.pausedAt;
      this.itemStart += delta;
      this.scheduleAt += delta;
      this.paused = false;
    }
  }

  interrupt() {
    this.finished = true;
    this._stopTimer();
    // Skip means "the popup moved on NOW" — restart the schedule from real time.
    this.scheduleAt = Date.now();
  }

  stopAll() {
    this.interrupt();
    try {
      // Almost certainly a no-op after COOP severing; the user closes the
      // popup themselves. Harmless to try.
      this.win && this.win.close();
    } catch {
      /* ignore */
    }
    this.win = null;
    this.opened = false;
  }

  destroy() {
    this.stopAll();
  }
}
