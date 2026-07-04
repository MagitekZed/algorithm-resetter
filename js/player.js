// Playback engines. Both expose the same surface:
//   play(item), pause(), resume(), stopAll(), destroy()
// and report through callbacks:
//   onProgress(watchedSec, targetSec), onDone(item, reason), onFault(item, detail)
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
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prev === 'function') prev();
      resolve();
    };
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    tag.onerror = () => reject(new Error('Failed to load the YouTube player script.'));
    document.head.appendChild(tag);
    setTimeout(() => reject(new Error('YouTube player script timed out.')), 15000);
  });
  return ytApiPromise;
}

const STALL_LIMIT_S = 120; // frozen currentTime while "playing" — generous, ads freeze it too
const STUCK_LIMIT_S = 45; // never got past UNSTARTED/BUFFERING/CUED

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
    this.unstartedTicks = 0;
    this.finished = false;
  }

  async play(item) {
    await loadYouTubeApi();
    this.item = item;
    this.paused = false;
    this.finished = false;
    this.lastTime = -1;
    this.frozenTicks = 0;
    this.unstartedTicks = 0;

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
    this._startPolling();
  }

  _onState(e) {
    if (e.data === YT.PlayerState.ENDED) this._finish('ended');
  }

  _onError(e) {
    // 101/150: embedding disabled; 100: not found/private; 2: bad id; 5: player error
    const item = this.item;
    this._stopPolling();
    if (item && !this.finished) {
      this.finished = true;
      this.cb.onFault(item, `player error ${e.data}`);
    }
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

    // Stall detection. Ads freeze getCurrentTime while state is PLAYING, so the
    // limit is generous; a video that truly never advances gets skipped.
    if (state === YT.PlayerState.PLAYING || state === YT.PlayerState.BUFFERING) {
      if (t > 0 && Math.abs(t - this.lastTime) < 0.25) {
        this.frozenTicks++;
        if (this.frozenTicks >= STALL_LIMIT_S) {
          const item = this.item;
          this.finished = true;
          this._stopPolling();
          this.cb.onFault(item, 'stalled');
          return;
        }
      } else {
        this.frozenTicks = 0;
      }
    }
    if (t === 0) {
      this.unstartedTicks++;
      if (this.unstartedTicks >= STUCK_LIMIT_S) {
        const item = this.item;
        this.finished = true;
        this._stopPolling();
        this.cb.onFault(item, 'never started');
        return;
      }
    } else {
      this.unstartedTicks = 0;
    }
    this.lastTime = t;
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

export class PopupEngine {
  constructor(callbacks) {
    this.cb = callbacks;
    this.win = null;
    this.item = null;
    this.timer = null;
    this.elapsed = 0;
    this.paused = false;
    this.finished = false;
  }

  async play(item) {
    const url = `https://www.youtube.com/watch?v=${encodeURIComponent(item.videoId)}`;
    // Reusing the same window name navigates the existing popup.
    const win = window.open(url, 'ar_popup', 'width=520,height=400');
    if (!win) throw new PopupBlockedError('Popup blocked');
    this.win = win;
    this.item = item;
    this.elapsed = 0;
    this.paused = false;
    this.finished = false;
    this._startTimer();
  }

  _startTimer() {
    this._stopTimer();
    this.timer = setInterval(() => {
      if (this.paused || this.finished || !this.item) return;
      if (this.win && this.win.closed) {
        this._stopTimer();
        this.cb.onPopupClosed && this.cb.onPopupClosed(this.item);
        return;
      }
      this.elapsed++;
      this.cb.onProgress(this.elapsed, this.item.targetSec);
      if (this.elapsed >= this.item.targetSec) {
        this.finished = true;
        this._stopTimer();
        this.cb.onDone(this.item, 'target');
      }
    }, 1000);
  }

  _stopTimer() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  pause() {
    // We can't pause the actual video cross-origin — this pauses the advance
    // timer; the user can pause playback inside the popup itself.
    this.paused = true;
  }

  resume() {
    this.paused = false;
  }

  stopAll() {
    this.finished = true;
    this._stopTimer();
    try {
      this.win && !this.win.closed && this.win.close();
    } catch {
      /* ignore */
    }
    this.win = null;
  }

  destroy() {
    this.stopAll();
  }
}
