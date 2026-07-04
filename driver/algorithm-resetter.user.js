// ==UserScript==
// @name         Algorithm Resetter Driver
// @namespace    https://magitekzed.github.io/algorithm-resetter/
// @version      1.0.0
// @description  Drives youtube.com watch pages for Algorithm Resetter: mutes, watches to your dwell target, auto-advances, and reports real progress back to the app. First-party playback — views land in your watch history.
// @match        https://www.youtube.com/watch*
// @match        https://magitekzed.github.io/algorithm-resetter/*
// @match        http://localhost:8317/*
// @match        http://127.0.0.1:8317/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @downloadURL  https://magitekzed.github.io/algorithm-resetter/driver/algorithm-resetter.user.js
// @updateURL    https://magitekzed.github.io/algorithm-resetter/driver/algorithm-resetter.user.js
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * Two personalities, one script:
 *  - On the Algorithm Resetter app origin: a BRIDGE. Announces itself to the
 *    page, copies app commands into Tampermonkey's cross-site value storage,
 *    and forwards driver state back to the page as DOM events.
 *  - On youtube.com/watch: the DRIVER. Reads the queue from value storage,
 *    mutes the real player, counts content time (ad time excluded), advances
 *    at the dwell target by navigating to the next watch URL, and renders a
 *    small HUD with pause/skip/stop.
 *
 * GM value keys:
 *  ar_queue: { v, items: [{id, t, ti}], startedAt }   (t = dwell target sec)
 *  ar_state: { status, i, id, ct, tgt, ts }           (driver -> app)
 *  ar_cmd:   { t, items?, n }                         (app -> driver)
 */

(function () {
  'use strict';

  var VERSION = '1.0.0';
  var IS_YT = location.hostname === 'www.youtube.com';

  // ---------------------------------------------------------------- bridge --
  if (!IS_YT) {
    document.documentElement.dataset.arDriver = VERSION;
    document.dispatchEvent(new CustomEvent('ar-driver-ready', { detail: VERSION }));

    document.addEventListener('ar-app-cmd', function () {
      var node = document.getElementById('ar-bridge-out');
      if (!node) return;
      var msg;
      try {
        msg = JSON.parse(node.textContent);
      } catch (e) {
        return;
      }
      if (!msg || !msg.t) return;
      if (msg.t === 'start') {
        GM_setValue('ar_queue', { v: 1, items: msg.items || [], startedAt: Date.now() });
        GM_setValue('ar_state', { status: 'pending', i: 0, id: '', ct: 0, tgt: 0, ts: Date.now() });
      } else {
        GM_setValue('ar_cmd', { t: msg.t, items: msg.items, n: Date.now() });
      }
    });

    GM_addValueChangeListener('ar_state', function (name, oldVal, newVal) {
      document.dispatchEvent(
        new CustomEvent('ar-driver-state', { detail: JSON.stringify(newVal || {}) })
      );
    });
    return;
  }

  // ---------------------------------------------------------------- driver --
  var queue = GM_getValue('ar_queue', null);
  var state = GM_getValue('ar_state', null) || { status: 'pending', i: 0 };
  var hud = null;
  var pollTimer = null;
  var lastReportAt = 0;
  var localPaused = false;

  function currentVideoId() {
    return new URLSearchParams(location.search).get('v') || '';
  }

  function videoEl() {
    return document.querySelector('video.html5-main-video') || document.querySelector('video');
  }

  function adShowing() {
    var p = document.getElementById('movie_player');
    return !!(p && p.classList.contains('ad-showing'));
  }

  function report(status, extra) {
    var item = queue && queue.items[state.i];
    var v = videoEl();
    var payload = {
      status: status,
      i: state.i,
      id: item ? item.id : '',
      ct: v && !adShowing() ? Math.floor(v.currentTime || 0) : (extra && extra.ct) || 0,
      tgt: item ? item.t : 0,
      ts: Date.now(),
    };
    GM_setValue('ar_state', payload);
    state.status = status;
  }

  function watchUrl(id) {
    return 'https://www.youtube.com/watch?v=' + encodeURIComponent(id);
  }

  function stopDriving(finalStatus) {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    var v = videoEl();
    if (v && !v.paused) {
      try {
        v.pause();
      } catch (e) {
        /* ignore */
      }
    }
    report(finalStatus);
    renderHud();
  }

  function nextVideo() {
    if (!queue) return;
    state.i += 1;
    if (state.i >= queue.items.length) {
      GM_setValue('ar_state', { status: 'done', i: state.i, id: '', ct: 0, tgt: 0, ts: Date.now() });
      if (pollTimer) clearInterval(pollTimer);
      renderHud('done');
      try {
        window.close();
      } catch (e) {
        /* keep the done HUD visible instead */
      }
      return;
    }
    GM_setValue('ar_state', {
      status: 'navigating',
      i: state.i,
      id: queue.items[state.i].id,
      ct: 0,
      tgt: queue.items[state.i].t,
      ts: Date.now(),
    });
    location.href = watchUrl(queue.items[state.i].id);
  }

  function drive() {
    if (pollTimer) clearInterval(pollTimer);
    localPaused = false;
    pollTimer = setInterval(function () {
      if (!queue || !queue.items[state.i]) return;
      var item = queue.items[state.i];
      if (currentVideoId() !== item.id) return; // navigation in flight
      var v = videoEl();
      if (!v) return;
      if (!v.muted) v.muted = true;

      if (localPaused) return;
      if (adShowing()) {
        renderHud();
        return; // ad time never counts toward the dwell target
      }
      var ct = v.currentTime || 0;
      var dur = v.duration || 0;
      renderHud();
      if (Date.now() - lastReportAt > 2000) {
        lastReportAt = Date.now();
        report(v.paused ? 'paused' : 'playing');
      }
      // Advance slightly before natural end so YouTube's own autoplay never
      // races us to the navigation.
      var effectiveTarget = dur > 0 ? Math.min(item.t, Math.max(30, dur - 2)) : item.t;
      if (ct >= effectiveTarget || v.ended) nextVideo();
    }, 500);
  }

  // ------------------------------------------------------------------- HUD --
  function fmt(sec) {
    sec = Math.max(0, Math.floor(sec));
    return Math.floor(sec / 60) + ':' + ('0' + (sec % 60)).slice(-2);
  }

  function hudButton(label, title, onClick) {
    var b = document.createElement('button');
    b.textContent = label;
    b.title = title;
    b.style.cssText =
      'background:#333;border:1px solid #555;color:#eee;border-radius:6px;padding:2px 8px;cursor:pointer;font-size:12px;';
    b.addEventListener('click', onClick);
    return b;
  }

  function renderHud(mode) {
    if (!queue) return;
    if (!hud) {
      hud = document.createElement('div');
      hud.id = 'ar-hud';
      hud.style.cssText =
        'position:fixed;left:12px;bottom:12px;z-index:99999;background:rgba(15,17,21,0.92);' +
        'color:#e8eaed;border:1px solid #444;border-radius:10px;padding:8px 12px;' +
        'font:12px system-ui,sans-serif;display:flex;gap:8px;align-items:center;box-shadow:0 4px 18px rgba(0,0,0,.5);';
      document.body.appendChild(hud);
    }
    hud.textContent = '';

    var label = document.createElement('span');
    var item = queue.items[state.i];
    if (mode === 'done' || state.i >= queue.items.length) {
      label.textContent = '🔀 Algorithm Resetter — queue complete. You can close this window.';
      hud.appendChild(label);
      return;
    }
    if (mode === 'stopped') {
      label.textContent = '🔀 Algorithm Resetter — stopped.';
      hud.appendChild(label);
      return;
    }
    if (mode === 'offqueue') {
      label.textContent = '🔀 Off the queue (' + (state.i + 1) + '/' + queue.items.length + ')';
      hud.append(
        label,
        hudButton('▶ back to queue', 'Return to the queued video', function () {
          location.href = watchUrl(item.id);
        }),
        hudButton('✕', 'Stop the session', function () {
          stopDriving('stopped');
          renderHud('stopped');
        })
      );
      return;
    }

    var v = videoEl();
    var ct = v && !adShowing() ? v.currentTime || 0 : 0;
    label.textContent =
      '🔀 ' +
      (state.i + 1) +
      '/' +
      queue.items.length +
      ' · ' +
      fmt(ct) +
      '/' +
      fmt(item.t) +
      (adShowing() ? ' · (ad)' : '') +
      (localPaused ? ' · paused' : '');
    hud.append(
      label,
      hudButton(localPaused ? '▶' : '⏸', 'Pause/resume the video', function () {
        togglePause();
      }),
      hudButton('⏭', 'Skip to the next queued video', function () {
        nextVideo();
      }),
      hudButton('✕', 'Stop the session', function () {
        stopDriving('stopped');
        renderHud('stopped');
      })
    );
  }

  function togglePause() {
    var v = videoEl();
    if (!v) return;
    if (v.paused) {
      localPaused = false;
      v.play();
      report('playing');
    } else {
      localPaused = true;
      v.pause();
      report('paused');
    }
    renderHud();
  }

  // -------------------------------------------------------------- commands --
  GM_addValueChangeListener('ar_cmd', function (name, oldVal, cmd, remote) {
    if (!cmd || !cmd.t) return;
    if (cmd.t === 'skip') nextVideo();
    else if (cmd.t === 'stop') {
      stopDriving('stopped');
      renderHud('stopped');
    } else if (cmd.t === 'pause') {
      var v = videoEl();
      if (v && !v.paused) togglePause();
    } else if (cmd.t === 'resume') {
      var v2 = videoEl();
      if (v2 && v2.paused) togglePause();
    } else if (cmd.t === 'setQueue' && Array.isArray(cmd.items)) {
      // Replace the not-yet-played tail (used by "ban channel").
      queue.items = queue.items.slice(0, state.i + 1).concat(cmd.items);
      GM_setValue('ar_queue', queue);
      renderHud();
    }
  });

  // The app replaces the queue for a NEW session while an old watch tab is
  // open: adopt it if this tab is showing the new first video.
  GM_addValueChangeListener('ar_queue', function (name, oldVal, newVal) {
    queue = newVal;
    state = { status: 'pending', i: 0 };
    gate();
  });

  // ------------------------------------------------------------------ gate --
  function gate() {
    if (!queue || !queue.items || queue.items.length === 0) return;
    var st = GM_getValue('ar_state', null);
    if (st && typeof st.i === 'number') state.i = st.i;
    if (st && (st.status === 'stopped' || st.status === 'done')) return;

    var cur = currentVideoId();
    var item = queue.items[state.i];
    if (!item) return;

    if (cur === item.id) {
      report('playing');
      drive();
    } else if (queue.items[state.i + 1] && cur === queue.items[state.i + 1].id) {
      // The user advanced manually inside YouTube — resync.
      state.i += 1;
      report('playing');
      drive();
    } else {
      report('offqueue', { ct: 0 });
      renderHud('offqueue');
    }
  }

  // YouTube is an SPA: re-gate when it swaps videos without a full reload.
  document.addEventListener('yt-navigate-finish', function () {
    setTimeout(gate, 500);
  });

  gate();
})();
