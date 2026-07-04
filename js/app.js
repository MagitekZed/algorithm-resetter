// App controller: UI wiring + session state machine.

import { TAXONOMY } from './taxonomy.js';
import { storage, DEFAULT_KNOBS } from './storage.js';
import { searchTopic, validateKey, ApiError, BUCKETS } from './sources/api.js';
import {
  buildQueue,
  refillFromBench,
  estimateSeconds,
  formatDuration,
  formatViews,
  shuffle,
  computeTarget,
} from './queue.js';
import { EmbedEngine, PopupEngine, PopupBlockedError } from './player.js';

const MAX_TOPICS = 5;
const $ = (id) => document.getElementById(id);

// ---------- state ----------

let settings = storage.getSettings();
let selectedIds = new Set();
let queueState = null; // { items, bench, notes }
let session = null; // { items, index, sessionId, mode, wizardShown }
let engine = null;
let paused = false;

// ---------- tiny helpers ----------

function toast(msg, kind = 'info', ms = 5000) {
  const el = document.createElement('div');
  el.className = 'toast' + (kind === 'error' ? ' toast-error' : kind === 'warn' ? ' toast-warn' : '');
  el.textContent = msg;
  $('toast-root').appendChild(el);
  setTimeout(() => el.remove(), ms);
}

function clock(sec) {
  sec = Math.max(0, Math.round(sec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function saveSettings() {
  storage.saveSettings(settings);
}

function allTopics() {
  const out = [];
  for (const cat of TAXONOMY) for (const t of cat.topics) out.push(t);
  return out;
}

function findTopic(id) {
  const custom = settings.customTopics.find((t) => t.id === id);
  if (custom) return custom;
  return allTopics().find((t) => t.id === id) || null;
}

// ---------- chips ----------

function renderChips() {
  const root = $('chip-categories');
  root.textContent = '';

  if (settings.customTopics.length > 0) {
    root.appendChild(renderCategory({ id: 'custom', name: 'Your topics', topics: settings.customTopics }, true));
  }
  for (const cat of TAXONOMY) root.appendChild(renderCategory(cat, false));
  updateSelectedCount();
}

function renderCategory(cat, isCustom) {
  const details = document.createElement('details');
  if (isCustom) details.open = true;
  const summary = document.createElement('summary');
  const name = document.createElement('span');
  name.textContent = cat.name;
  const count = document.createElement('span');
  count.className = 'cat-count';
  summary.append(name, count);
  details.appendChild(summary);

  const grid = document.createElement('div');
  grid.className = 'chip-grid';
  for (const t of cat.topics) {
    const wrap = document.createElement('span');
    wrap.className = 'chip-wrap';
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip' + (isCustom ? ' chip-custom' : '');
    chip.textContent = t.label;
    chip.dataset.topicId = t.id;
    if (selectedIds.has(t.id)) chip.classList.add('selected');
    chip.addEventListener('click', () => toggleChip(t.id));
    wrap.appendChild(chip);
    if (isCustom) {
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'chip-x';
      x.textContent = '✕';
      x.title = 'Remove this custom topic';
      x.addEventListener('click', () => {
        settings.customTopics = settings.customTopics.filter((c) => c.id !== t.id);
        selectedIds.delete(t.id);
        saveSettings();
        renderChips();
      });
      wrap.appendChild(x);
    }
    grid.appendChild(wrap);
  }
  details.appendChild(grid);
  details.dataset.catId = cat.id;
  updateCategoryCount(details, cat);
  return details;
}

function updateCategoryCount(details, cat) {
  const count = details.querySelector('.cat-count');
  const sel = cat.topics.filter((t) => selectedIds.has(t.id)).length;
  count.textContent = sel > 0 ? `${sel} selected · ${cat.topics.length}` : `${cat.topics.length}`;
  count.classList.toggle('cat-selected', sel > 0);
}

function toggleChip(id) {
  if (selectedIds.has(id)) {
    selectedIds.delete(id);
  } else {
    if (selectedIds.size >= MAX_TOPICS) {
      toast(`Max ${MAX_TOPICS} topics per session — deselect one first.`, 'warn');
      return;
    }
    selectedIds.add(id);
  }
  document.querySelectorAll('.chip').forEach((c) => {
    c.classList.toggle('selected', selectedIds.has(c.dataset.topicId));
  });
  document.querySelectorAll('#chip-categories details').forEach((d) => {
    const cat =
      d.dataset.catId === 'custom'
        ? { topics: settings.customTopics }
        : TAXONOMY.find((c) => c.id === d.dataset.catId);
    if (cat) updateCategoryCount(d, cat);
  });
  updateSelectedCount();
}

function updateSelectedCount() {
  $('selected-count').textContent = `${selectedIds.size}/${MAX_TOPICS} selected`;
  updateQuotaEstimate();
}

function addCustomTopic() {
  const input = $('custom-topic-input');
  const label = input.value.trim();
  if (!label) return;
  const id = 'custom-' + label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (findTopic(id)) {
    toast('That topic already exists.', 'warn');
    return;
  }
  settings.customTopics.push({ id, label, queries: [label] });
  saveSettings();
  input.value = '';
  if (selectedIds.size < MAX_TOPICS) selectedIds.add(id);
  renderChips();
}

// ---------- knobs ----------

function knobsFromUI() {
  return {
    videosPerTopic: parseInt($('knob-videos').value, 10),
    minMinutes: Math.max(1, parseInt($('knob-min-len').value, 10) || DEFAULT_KNOBS.minMinutes),
    maxMinutes: Math.max(2, parseInt($('knob-max-len').value, 10) || DEFAULT_KNOBS.maxMinutes),
    buckets: [...document.querySelectorAll('.bucket-btn.selected')].map((b) => b.dataset.bucket),
    recency: $('knob-recency').value,
    watchPct: parseInt($('knob-watchpct').value, 10),
    maxMinutesPerVideo: Math.max(2, parseInt($('knob-maxper').value, 10) || DEFAULT_KNOBS.maxMinutesPerVideo),
    wildcard: $('knob-wildcard').checked,
  };
}

function knobsToUI(knobs) {
  $('knob-videos').value = knobs.videosPerTopic;
  $('knob-videos-val').textContent = knobs.videosPerTopic;
  $('knob-min-len').value = knobs.minMinutes;
  $('knob-max-len').value = knobs.maxMinutes;
  $('knob-recency').value = knobs.recency;
  $('knob-watchpct').value = knobs.watchPct;
  $('knob-watchpct-val').textContent = knobs.watchPct + '%';
  $('knob-maxper').value = knobs.maxMinutesPerVideo;
  $('knob-wildcard').checked = !!knobs.wildcard;
  document.querySelectorAll('.bucket-btn').forEach((b) => {
    b.classList.toggle('selected', knobs.buckets.includes(b.dataset.bucket));
  });
}

function renderBucketButtons() {
  const root = $('knob-popularity');
  root.textContent = '';
  for (const b of BUCKETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'bucket-btn';
    btn.dataset.bucket = b.id;
    btn.textContent = b.label;
    btn.title = b.hint;
    btn.addEventListener('click', () => {
      btn.classList.toggle('selected');
      persistKnobs();
    });
    root.appendChild(btn);
  }
}

function persistKnobs() {
  settings.knobs = knobsFromUI();
  saveSettings();
  updateQuotaEstimate();
}

function wireKnobs() {
  $('knob-videos').addEventListener('input', () => {
    $('knob-videos-val').textContent = $('knob-videos').value;
    persistKnobs();
  });
  $('knob-watchpct').addEventListener('input', () => {
    $('knob-watchpct-val').textContent = $('knob-watchpct').value + '%';
    persistKnobs();
  });
  for (const id of ['knob-min-len', 'knob-max-len', 'knob-recency', 'knob-maxper', 'knob-wildcard']) {
    $(id).addEventListener('change', persistKnobs);
  }
}

function updateQuotaEstimate() {
  const n = selectedIds.size + ($('knob-wildcard') && $('knob-wildcard').checked ? 1 : 0);
  $('shake-quota').textContent = n
    ? `≈ ${n * 101} of your 10,000 free daily API units per shake`
    : '';
}

// ---------- shake ----------

async function shake() {
  const key = storage.getApiKey();
  if (!key) {
    toast('Add your free YouTube API key first — it takes ~2 minutes.', 'warn');
    openSettings();
    return;
  }
  if (selectedIds.size === 0) {
    toast('Pick at least one topic chip.', 'warn');
    return;
  }

  const knobs = knobsFromUI();
  if (knobs.minMinutes >= knobs.maxMinutes) {
    toast('Video length range is inverted — min must be under max.', 'warn');
    return;
  }
  settings.knobs = knobs;
  saveSettings();

  const topics = [...selectedIds].map(findTopic).filter(Boolean);
  if (knobs.wildcard) {
    const pool = allTopics().filter((t) => !selectedIds.has(t.id));
    if (pool.length) {
      const wild = pool[Math.floor(Math.random() * pool.length)];
      topics.push({ ...wild, label: wild.label + ' 🃏', isWildcard: true });
    }
  }

  const btn = $('btn-shake');
  btn.disabled = true;
  btn.textContent = 'Searching…';

  try {
    const results = await Promise.allSettled(
      topics.map((topic) => searchTopic({ key, topic, knobs }))
    );

    const topicResults = [];
    const failures = [];
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        topicResults.push({ topic: topics[i], candidates: r.value.candidates });
      } else {
        failures.push({ topic: topics[i], error: r.reason });
      }
    });

    if (topicResults.length === 0) {
      const err = failures[0] && failures[0].error;
      toast(err instanceof ApiError ? err.friendly : 'Search failed: ' + (err && err.message), 'error', 9000);
      return;
    }

    const avoid = storage.getAvoid();
    const built = buildQueue({
      topicResults,
      knobs,
      avoidChannelIds: new Set(avoid.channels.map((c) => c.id)),
      seenVideoIds: storage.seenVideoIds(),
    });

    for (const f of failures) {
      built.notes.push(
        `“${f.topic.label}”: search failed (${f.error instanceof ApiError ? f.error.friendly : f.error.message})`
      );
    }

    if (built.items.length === 0) {
      toast('Nothing matched those filters — try widening length/popularity.', 'warn', 8000);
      return;
    }

    queueState = built;
    renderQueue();
    $('queue-panel').hidden = false;
    $('queue-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } finally {
    btn.disabled = false;
    btn.textContent = '🔀 Shake It Up';
  }
}

// ---------- queue preview ----------

function renderQueue() {
  const list = $('queue-list');
  list.textContent = '';
  const notes = $('queue-notes');
  notes.textContent = '';
  for (const n of queueState.notes) {
    const p = document.createElement('p');
    p.textContent = '⚠ ' + n;
    notes.appendChild(p);
  }

  let lastTopic = null;
  queueState.items.forEach((item, idx) => {
    if (item.topicId !== lastTopic) {
      lastTopic = item.topicId;
      const head = document.createElement('div');
      head.className = 'queue-topic-head';
      head.textContent = item.topicLabel;
      list.appendChild(head);
    }
    list.appendChild(renderQueueItem(item, idx));
  });

  $('queue-estimate').textContent = `${queueState.items.length} videos · ~${formatDuration(
    estimateSeconds(queueState.items)
  )} of background playtime`;
}

function renderQueueItem(item, idx) {
  const row = document.createElement('div');
  row.className = 'queue-item';

  const img = document.createElement('img');
  img.src = `https://i.ytimg.com/vi/${encodeURIComponent(item.videoId)}/mqdefault.jpg`;
  img.alt = '';
  img.loading = 'lazy';

  const text = document.createElement('div');
  text.className = 'qi-text';
  const title = document.createElement('div');
  title.className = 'qi-title';
  title.textContent = item.title;
  title.title = item.title;
  const meta = document.createElement('div');
  meta.className = 'qi-meta';
  meta.textContent = `${item.channelTitle} · ${clock(item.durationSec)} · ${formatViews(
    item.viewCount
  )} views · watches ${clock(item.targetSec)}`;
  text.append(title, meta);

  const actions = document.createElement('div');
  actions.className = 'qi-actions';
  const veto = document.createElement('button');
  veto.className = 'btn btn-ghost btn-sm';
  veto.textContent = '✕';
  veto.title = 'Veto — replace with another video';
  veto.addEventListener('click', () => vetoItem(idx));
  actions.appendChild(veto);

  row.append(img, text, actions);
  return row;
}

function vetoItem(idx) {
  const item = queueState.items[idx];
  const others = queueState.items.filter((_, i) => i !== idx);
  const replacement = refillFromBench(item.topicId, queueState.bench, others, settings.knobs);
  if (replacement) {
    queueState.items[idx] = replacement;
  } else {
    queueState.items.splice(idx, 1);
    toast('No spare videos left for that topic — removed instead.', 'warn');
  }
  renderQueue();
}

// ---------- session ----------

function currentMode() {
  const r = document.querySelector('input[name="playerMode"]:checked');
  return r ? r.value : 'embed';
}

function startSessionClicked() {
  if (!queueState || queueState.items.length === 0) return;
  if (!settings.preflightSeen) {
    $('dlg-preflight').showModal();
    return;
  }
  beginSession(queueState.items.slice());
}

async function beginSession(items, startIndex = 0, existingSessionId = null) {
  session = {
    items,
    index: startIndex,
    sessionId: existingSessionId || String(Date.now()),
    mode: currentMode(),
    wizardShown: false,
  };
  paused = false;
  $('queue-panel').hidden = true;
  $('summary-card').hidden = true;
  $('progress-block').hidden = false;
  $('player-controls').hidden = false;
  $('now-playing').hidden = false;
  $('btn-pause').textContent = 'Pause';
  setupEngine(session.mode);
  updateSignalBadge();
  await playCurrent();
}

function setupEngine(mode) {
  if (engine) engine.destroy();
  const callbacks = {
    onProgress: onEngineProgress,
    onDone: onEngineDone,
    onFault: onEngineFault,
    onPopupClosed: onPopupClosed,
  };
  if (mode === 'embed') {
    engine = new EmbedEngine('yt-player', callbacks);
    $('player-box').hidden = false;
    $('player-placeholder').hidden = true;
  } else {
    engine = new PopupEngine(callbacks);
    $('player-box').hidden = true;
    $('player-placeholder').hidden = false;
    $('player-placeholder').innerHTML = '';
    const p = document.createElement('p');
    p.textContent = 'Playing in a popup window — keep it open. Mute it once; YouTube remembers your volume.';
    $('player-placeholder').appendChild(p);
  }
}

async function playCurrent() {
  if (!session || session.index >= session.items.length) {
    finishSession(false);
    return;
  }
  const item = session.items[session.index];
  $('np-topic').textContent = item.topicLabel;
  $('np-title').textContent = item.title;
  $('np-channel').textContent = item.channelTitle;
  updateSessionProgress(0);
  persistSession();

  try {
    await engine.play(item);
  } catch (e) {
    if (e instanceof PopupBlockedError) {
      pauseSession();
      toast('Popup blocked — allow popups for this site, then press Resume.', 'error', 10000);
    } else {
      toast('Player failed to start: ' + e.message, 'error', 8000);
      onEngineFault(item, e.message);
    }
  }
}

function onEngineProgress(watchedSec, targetSec) {
  const pct = Math.min(100, (watchedSec / targetSec) * 100);
  $('video-progress-fill').style.width = pct + '%';
  $('video-progress-label').textContent = `video ${session ? session.index + 1 : 0}/${
    session ? session.items.length : 0
  } · ${clock(watchedSec)} / ${clock(targetSec)}`;
  updateSessionProgress(watchedSec);
}

function updateSessionProgress(currentWatched) {
  if (!session) return;
  const done = session.index;
  const total = session.items.length;
  $('session-progress-fill').style.width = (done / total) * 100 + '%';
  let remaining = 0;
  for (let i = session.index; i < total; i++) remaining += session.items[i].targetSec + 6;
  remaining -= currentWatched || 0;
  $('session-progress-label').textContent = `session ${done}/${total} · ~${formatDuration(remaining)} left`;
}

function onEngineDone(item, reason) {
  recordSeeded(item, reason);
  advance();
}

function onEngineFault(item, detail) {
  toast(`Skipped “${item.title}” (${detail}).`, 'warn', 6000);
  // Try to swap in a replacement from the bench at the same position.
  if (queueState && session) {
    const replacement = refillFromBench(item.topicId, queueState.bench, session.items, settings.knobs);
    if (replacement) {
      session.items.splice(session.index + 1, 0, replacement);
    }
  }
  recordSeeded(item, 'fault:' + detail);
  advance();
}

function onPopupClosed() {
  pauseSession();
  toast('The popup was closed — press Resume to reopen and continue.', 'warn', 10000);
}

function recordSeeded(item, reason) {
  storage.addToLedger([
    {
      videoId: item.videoId,
      title: item.title,
      channelId: item.channelId,
      channelTitle: item.channelTitle,
      topicId: item.topicId,
      topicLabel: item.topicLabel,
      sessionId: session ? session.sessionId : 'unknown',
      ts: Date.now(),
      watchedTargetSec: item.targetSec,
      reason,
      openedForReal: false,
    },
  ]);
}

function advance() {
  if (!session) return;
  const wasFirst = session.index === 0;
  session.index++;
  persistSession();
  if (wasFirst && session.mode === 'embed' && !(settings.verified.embed && settings.verified.embed.ok) && !session.wizardShown) {
    session.wizardShown = true;
    showWizard(session.items[0]);
  }
  if (session.index >= session.items.length) {
    finishSession(false);
  } else {
    playCurrent();
  }
}

function persistSession() {
  if (!session) return;
  if (session.index >= session.items.length) {
    storage.clearSession();
    return;
  }
  storage.saveSession({
    items: session.items,
    index: session.index,
    sessionId: session.sessionId,
    mode: session.mode,
    savedAt: Date.now(),
  });
}

function pauseSession() {
  if (!session || paused) return;
  paused = true;
  engine && engine.pause();
  $('btn-pause').textContent = 'Resume';
}

function resumeSession() {
  if (!session || !paused) return;
  paused = false;
  $('btn-pause').textContent = 'Pause';
  // If the popup was closed, replay the current item (reopens the window).
  if (session.mode === 'popup' && (!engine.win || engine.win.closed)) {
    playCurrent();
  } else {
    engine && engine.resume();
  }
}

function skipCurrent() {
  if (!session) return;
  const item = session.items[session.index];
  engine && engine.stopAll();
  recordSeeded(item, 'skipped');
  advance();
}

function openForReal() {
  if (!session) return;
  const item = session.items[session.index];
  window.open(`https://www.youtube.com/watch?v=${encodeURIComponent(item.videoId)}`, '_blank', 'noopener');
  storage.updateLedgerEntry(item.videoId, session.sessionId, { openedForReal: true });
  engine && engine.stopAll();
  recordSeeded(item, 'opened-for-real');
  advance();
}

function banCurrentChannel() {
  if (!session) return;
  const item = session.items[session.index];
  const avoid = storage.getAvoid();
  if (!avoid.channels.some((c) => c.id === item.channelId)) {
    avoid.channels.push({ id: item.channelId, name: item.channelTitle });
    storage.saveAvoid(avoid);
  }
  toast(`Banned “${item.channelTitle}” — it won't appear again.`);
  // Drop any upcoming videos from that channel.
  session.items = session.items.filter(
    (it, i) => i <= session.index || it.channelId !== item.channelId
  );
  skipCurrent();
}

function stopSession() {
  if (!session) return;
  engine && engine.stopAll();
  finishSession(true);
}

function finishSession(aborted) {
  const seeded = session ? session.index : 0;
  const items = session ? session.items : [];
  storage.clearSession();
  if (engine) {
    engine.stopAll();
  }
  const done = session;
  session = null;
  paused = false;
  $('progress-block').hidden = true;
  $('player-controls').hidden = true;
  $('now-playing').hidden = true;

  if (done) {
    const card = $('summary-card');
    card.textContent = '';
    const h = document.createElement('h3');
    h.textContent = aborted ? 'Session stopped' : 'Session complete 🎉';
    const p = document.createElement('p');
    const topics = [...new Set(items.slice(0, seeded).map((i) => i.topicLabel))];
    const mins = Math.round(items.slice(0, seeded).reduce((s, i) => s + i.targetSec, 0) / 60);
    p.textContent = seeded
      ? `Seeded ${seeded} video${seeded === 1 ? '' : 's'} (~${mins} min of watch time) into: ${topics.join(', ')}.`
      : 'Nothing was seeded.';
    const actions = document.createElement('div');
    actions.className = 'card-actions';
    const link = document.createElement('a');
    link.href = 'https://www.youtube.com/';
    link.target = '_blank';
    link.rel = 'noopener';
    link.className = 'btn btn-ghost btn-sm';
    link.textContent = 'Check your YouTube home feed ↗';
    const dismiss = document.createElement('button');
    dismiss.className = 'btn btn-ghost btn-sm';
    dismiss.textContent = 'Done';
    dismiss.addEventListener('click', () => {
      card.hidden = true;
    });
    actions.append(link, dismiss);
    card.append(h, p, actions);
    card.hidden = false;
  }
}

// ---------- verification wizard ----------

function showWizard(firstItem) {
  const card = $('wizard-card');
  card.textContent = '';
  const h = document.createElement('h3');
  h.textContent = 'Quick check: is it counting?';
  const p = document.createElement('p');
  p.textContent = `“${firstItem.title}” just finished. Open your YouTube history — is it at (or near) the top?`;
  const actions = document.createElement('div');
  actions.className = 'card-actions';

  const open = document.createElement('a');
  open.href = 'https://www.youtube.com/feed/history';
  open.target = '_blank';
  open.rel = 'noopener';
  open.className = 'btn btn-ghost btn-sm';
  open.textContent = 'Open history ↗';

  const yes = document.createElement('button');
  yes.className = 'btn btn-accent btn-sm';
  yes.textContent = 'Yes, it counted ✓';
  yes.addEventListener('click', () => {
    settings.verified.embed = { ok: true, date: Date.now() };
    saveSettings();
    updateSignalBadge();
    card.hidden = true;
    toast('Verified — embedded views are landing in your history. 🎯');
  });

  const no = document.createElement('button');
  no.className = 'btn btn-ghost btn-sm';
  no.textContent = 'Not there ✗';
  no.addEventListener('click', () => {
    settings.verified.embed = { ok: false, date: Date.now() };
    saveSettings();
    updateSignalBadge();
    card.textContent = '';
    const h2 = document.createElement('h3');
    h2.textContent = 'Views aren’t landing on your account';
    const p2 = document.createElement('p');
    p2.textContent =
      'Your browser is likely blocking third-party cookies for the embedded player. Popup mode plays real youtube.com pages instead — it always counts.';
    const a2 = document.createElement('div');
    a2.className = 'card-actions';
    const sw = document.createElement('button');
    sw.className = 'btn btn-accent btn-sm';
    sw.textContent = 'Switch to popup mode';
    sw.addEventListener('click', () => {
      document.querySelector('input[name="playerMode"][value="popup"]').checked = true;
      handleModeChange();
      card.hidden = true;
    });
    const keep = document.createElement('button');
    keep.className = 'btn btn-ghost btn-sm';
    keep.textContent = 'Keep embedded anyway';
    keep.addEventListener('click', () => (card.hidden = true));
    a2.append(sw, keep);
    card.append(h2, p2, a2);
  });

  actions.append(open, yes, no);
  card.append(h, p, actions);
  card.hidden = false;
}

function updateSignalBadge() {
  const badge = $('signal-badge');
  const mode = session ? session.mode : currentMode();
  if (mode === 'popup') {
    badge.textContent = '✓ first-party';
    badge.className = 'badge badge-ok';
    badge.title = 'Popup mode plays real youtube.com pages — views always land on your signed-in account.';
  } else if (settings.verified.embed && settings.verified.embed.ok) {
    badge.textContent = '✓ verified';
    badge.className = 'badge badge-ok';
    badge.title = 'You confirmed embedded views are landing in your watch history.';
  } else {
    badge.textContent = '⚠ unverified';
    badge.className = 'badge badge-warn';
    badge.title = 'After your first video, verify it landed in your YouTube watch history.';
  }
}

function handleModeChange() {
  settings.playerMode = currentMode();
  saveSettings();
  updateSignalBadge();
  if (session) {
    // Swap engines mid-session and replay the current video in the new mode.
    session.mode = settings.playerMode;
    setupEngine(session.mode);
    persistSession();
    playCurrent();
  }
}

// ---------- presets ----------

function renderPresets() {
  const sel = $('preset-select');
  const current = sel.value;
  sel.textContent = '';
  const first = document.createElement('option');
  first.value = '';
  first.textContent = 'Presets…';
  sel.appendChild(first);
  for (const p of storage.getPresets()) {
    const o = document.createElement('option');
    o.value = p.name;
    o.textContent = p.name;
    sel.appendChild(o);
  }
  sel.value = current;
}

function savePreset() {
  const name = prompt('Preset name?');
  if (!name) return;
  const presets = storage.getPresets().filter((p) => p.name !== name);
  presets.push({
    name,
    chipIds: [...selectedIds],
    custom: settings.customTopics.filter((t) => selectedIds.has(t.id)),
    knobs: knobsFromUI(),
  });
  storage.savePresets(presets);
  renderPresets();
  $('preset-select').value = name;
  toast(`Preset “${name}” saved.`);
}

function loadPreset(name) {
  const preset = storage.getPresets().find((p) => p.name === name);
  if (!preset) return;
  for (const c of preset.custom || []) {
    if (!settings.customTopics.some((t) => t.id === c.id)) settings.customTopics.push(c);
  }
  saveSettings();
  selectedIds = new Set((preset.chipIds || []).filter((id) => findTopic(id)));
  knobsToUI({ ...DEFAULT_KNOBS, ...preset.knobs });
  settings.knobs = { ...DEFAULT_KNOBS, ...preset.knobs };
  saveSettings();
  renderChips();
  toast(`Preset “${name}” loaded.`);
}

function deletePreset() {
  const name = $('preset-select').value;
  if (!name) {
    toast('Select a preset to delete first.', 'warn');
    return;
  }
  if (!confirm(`Delete preset “${name}”?`)) return;
  storage.savePresets(storage.getPresets().filter((p) => p.name !== name));
  renderPresets();
}

// ---------- settings dialog ----------

function openSettings() {
  $('api-key-input').value = storage.getApiKey();
  $('key-status').textContent = '';
  renderAvoidList();
  updateSettingsQuota();
  $('dlg-settings').showModal();
}

function updateSettingsQuota() {
  const n = Math.max(1, selectedIds.size);
  $('settings-quota').textContent = `Current selection would use ≈ ${n * 101} units per shake (free quota: 10,000/day).`;
}

function renderAvoidList() {
  const root = $('avoid-list');
  root.textContent = '';
  const avoid = storage.getAvoid();
  if (avoid.channels.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted tiny';
    p.textContent = 'No banned channels yet.';
    root.appendChild(p);
    return;
  }
  for (const ch of avoid.channels) {
    const chip = document.createElement('span');
    chip.className = 'avoid-chip';
    const name = document.createElement('span');
    name.textContent = ch.name || ch.id;
    const x = document.createElement('button');
    x.textContent = '✕';
    x.title = 'Un-ban';
    x.addEventListener('click', () => {
      const a = storage.getAvoid();
      a.channels = a.channels.filter((c) => c.id !== ch.id);
      storage.saveAvoid(a);
      renderAvoidList();
    });
    chip.append(name, x);
    root.appendChild(chip);
  }
}

async function testKey(showSaved) {
  const key = $('api-key-input').value.trim();
  const status = $('key-status');
  if (!key) {
    status.textContent = 'Enter a key first.';
    status.style.color = 'var(--warn)';
    return false;
  }
  status.textContent = 'Testing…';
  status.style.color = 'var(--muted)';
  try {
    await validateKey(key);
    status.textContent = (showSaved ? 'Saved. ' : '') + '✓ Key works.';
    status.style.color = 'var(--accent-2)';
    return true;
  } catch (e) {
    status.textContent = '✗ ' + (e instanceof ApiError ? e.friendly : e.message);
    status.style.color = 'var(--danger)';
    return false;
  }
}

// ---------- history dialog ----------

function openHistory() {
  const root = $('history-list');
  root.textContent = '';
  const ledger = storage.getLedger();
  if (ledger.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'Nothing seeded yet.';
    root.appendChild(p);
  } else {
    const bySession = new Map();
    for (const e of ledger) {
      if (!bySession.has(e.sessionId)) bySession.set(e.sessionId, []);
      bySession.get(e.sessionId).push(e);
    }
    const sessions = [...bySession.entries()].sort((a, b) => (b[1][0].ts || 0) - (a[1][0].ts || 0));
    for (const [sid, entries] of sessions) {
      const block = document.createElement('div');
      block.className = 'history-session';
      const h = document.createElement('h4');
      const when = new Date(entries[0].ts);
      const topics = [...new Set(entries.map((e) => e.topicLabel))];
      h.textContent = `${when.toLocaleString()} — ${entries.length} videos · ${topics.join(', ')}`;
      block.appendChild(h);
      for (const e of entries) {
        const row = document.createElement('div');
        row.className = 'history-row';
        const a = document.createElement('a');
        a.href = `https://www.youtube.com/watch?v=${encodeURIComponent(e.videoId)}`;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = (e.openedForReal ? '★ ' : '') + e.title;
        const meta = document.createElement('span');
        meta.className = 'muted';
        meta.textContent = e.channelTitle;
        row.append(a, meta);
        block.appendChild(row);
      }
      root.appendChild(block);
    }
  }
  $('dlg-history').showModal();
}

function exportLedger() {
  const blob = new Blob([JSON.stringify(storage.getLedger(), null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'algorithm-resetter-ledger.json';
  a.click();
  URL.revokeObjectURL(url);
}

// ---------- resume ----------

function checkResume() {
  const saved = storage.getSession();
  if (!saved || !Array.isArray(saved.items) || saved.index >= saved.items.length) {
    storage.clearSession();
    return;
  }
  $('resume-text').textContent = `Unfinished session: video ${saved.index + 1} of ${saved.items.length}.`;
  $('resume-banner').hidden = false;
  $('resume-yes').onclick = () => {
    $('resume-banner').hidden = true;
    const radio = document.querySelector(`input[name="playerMode"][value="${saved.mode}"]`);
    if (radio) radio.checked = true;
    settings.playerMode = saved.mode;
    beginSession(saved.items, saved.index, saved.sessionId);
  };
  $('resume-no').onclick = () => {
    storage.clearSession();
    $('resume-banner').hidden = true;
  };
}

// ---------- init ----------

function init() {
  renderBucketButtons();
  knobsToUI(settings.knobs);
  wireKnobs();
  renderChips();
  renderPresets();

  const radio = document.querySelector(`input[name="playerMode"][value="${settings.playerMode}"]`);
  if (radio) radio.checked = true;
  document.querySelectorAll('input[name="playerMode"]').forEach((r) => {
    r.addEventListener('change', handleModeChange);
  });
  updateSignalBadge();

  $('btn-shake').addEventListener('click', shake);
  $('btn-start').addEventListener('click', startSessionClicked);
  $('custom-topic-add').addEventListener('click', addCustomTopic);
  $('custom-topic-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addCustomTopic();
  });

  $('btn-pause').addEventListener('click', () => (paused ? resumeSession() : pauseSession()));
  $('btn-skip').addEventListener('click', skipCurrent);
  $('btn-open-real').addEventListener('click', openForReal);
  $('btn-ban-channel').addEventListener('click', banCurrentChannel);
  $('btn-stop').addEventListener('click', stopSession);

  $('preset-save').addEventListener('click', savePreset);
  $('preset-delete').addEventListener('click', deletePreset);
  $('preset-select').addEventListener('change', (e) => {
    if (e.target.value) loadPreset(e.target.value);
  });

  $('btn-settings').addEventListener('click', openSettings);
  $('btn-history').addEventListener('click', openHistory);
  $('btn-key-save').addEventListener('click', async () => {
    storage.setApiKey($('api-key-input').value);
    await testKey(true);
  });
  $('btn-key-test').addEventListener('click', () => testKey(false));
  $('api-key-show').addEventListener('click', () => {
    const input = $('api-key-input');
    input.type = input.type === 'password' ? 'text' : 'password';
  });
  $('btn-export').addEventListener('click', exportLedger);
  $('btn-clear-ledger').addEventListener('click', () => {
    if (confirm('Clear the entire seeding history? Videos may then repeat in future queues.')) {
      storage.clearLedger();
      openHistory();
    }
  });

  $('btn-preflight-start').addEventListener('click', () => {
    settings.preflightSeen = true;
    saveSettings();
    $('dlg-preflight').close();
    beginSession(queueState.items.slice());
  });

  checkResume();
  updateQuotaEstimate();
}

init();
