/* ParkPlay app: local YouTube-style UI. Only data (JSON, thumbnails) and media bytes come from
 * the server; all navigation, scrolling and controls are local and instant. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const fmtTime = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
  };
  const fmtViews = (n) => !n ? '' : n >= 1e9 ? (n / 1e9).toFixed(1) + 'B views' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M views' : n >= 1e3 ? Math.round(n / 1e3) + 'K views' : n + ' views';
  const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  let toastT = 0, audioStuckT = 0;
  function toast(msg, ms = 2500) { const t = $('toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.add('hidden'), ms); }

  // ---------- capability check ----------
  const CAN_PLAY = 'VideoDecoder' in window && 'AudioDecoder' in window;

  // ---------- stream ticket ----------
  let ticket = null;
  async function getTicket() {
    const r = await fetch('/api/ticket', { cache: 'no-store' });
    if (r.status === 403) { location.reload(); throw new Error('re-auth'); }
    ticket = await r.json();
    setTimeout(() => getTicket().catch(() => {}), Math.max(60, ticket.ttl - 600) * 1000);
    return ticket;
  }

  // Tell the server which cards are on screen once scrolling settles, so it can resolve them
  // before the tap (a cold resolve is ~3 s). Cheap: ids only, at most once per settle.
  let visIO = null, visTimer = 0, visItems = [], lastSent = '';
  const visible = new Set();
  function sendVisible() {
    const ids = [...visible].sort((x, y) => x - y).map((i) => visItems[i] && visItems[i].id).filter(Boolean).slice(0, 8);
    const key = ids.join(',');
    if (!ids.length || key === lastSent) return;
    lastSent = key;
    fetch('/api/prefetch', { method: 'POST', body: JSON.stringify({ ids }), keepalive: true }).catch(() => {});
  }
  function watchVisible(items) {
    visItems = items; visible.clear(); lastSent = '';
    if (!('IntersectionObserver' in window)) return;
    if (visIO) visIO.disconnect();
    visIO = new IntersectionObserver((ents) => {
      for (const en of ents) { const i = Number(en.target.dataset.i); if (en.isIntersecting) visible.add(i); else visible.delete(i); }
      clearTimeout(visTimer); visTimer = setTimeout(sendVisible, 700);
    }, { root: $('main'), threshold: 0.6 });
    document.querySelectorAll('#grid .card[data-i]').forEach((c) => visIO.observe(c));
  }

  // ---------- browse ----------
  const TITLES = { home: 'Home', subs: 'Subscriptions', history: 'History', later: 'Watch later', search: 'Search', channel: 'Channel' };
  const feedCache = new Map();
  let curFeed = null;

  async function loadFeed(kind, q, fresh) {
    const key = kind + '|' + (q || '');
    if (fresh) feedCache.delete(key);
    curFeed = key;
    document.querySelectorAll('.tab[data-kind]').forEach((b) => b.classList.toggle('active', b.dataset.kind === kind));
    $('feed-title').textContent = kind === 'search' ? `Results for "${q}"` : kind === 'channel' ? (feedCache.get(key) || {}).title || 'Channel' : TITLES[kind];
    $('feed-msg').classList.add('hidden');
    const cached = feedCache.get(key);
    if (cached) render(cached, key); else { $('grid').innerHTML = skeleton(); }
    try {
      const r = await fetch('/api/feed?kind=' + encodeURIComponent(kind) + '&q=' + encodeURIComponent(q || '') + (fresh ? '&fresh=1' : ''), { cache: 'no-store' });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
      feedCache.set(key, d);
      if (curFeed === key) { render(d, key); if (fresh) toast(kind === 'home' ? 'New recommendations' : 'Refreshed', 1500); }
    } catch (e) {
      if (curFeed === key && !cached) { $('grid').innerHTML = ''; msg('Could not load: ' + e.message); }
    }
  }

  function skeleton() { let h = ''; for (let i = 0; i < 12; i++) h += '<div class="card sk"><div class="thumb"></div><div class="l1"></div><div class="l2"></div></div>'; return h; }
  function msg(t, html) { const m = $('feed-msg'); m.innerHTML = html || esc(t); m.classList.remove('hidden'); }

  function render(d, key) {
    if (key.startsWith('channel|') && d.title) $('feed-title').textContent = d.title;
    const items = d.items || [];
    if (d.needsSignIn) {
      $('grid').innerHTML = '';
      msg('', 'Sign in to see this. <a href="/signin" class="btn primary inline">Sign in with Google</a>');
      return;
    }
    if (!items.length) { $('grid').innerHTML = ''; msg('Nothing here.'); return; }
    if (d.fallback === 'pins' && key === 'home|') {
      $('feed-title').textContent = 'Featured channels';
      msg('', 'Signed out of YouTube, so these are popular channels rather than your recommendations. <a href="/signin" class="btn primary inline">Sign in with Google</a>');
    }
    $('grid').innerHTML = items.map((v, i) => `
      <div class="card" data-i="${i}">
        <div class="thumb"><img loading="lazy" decoding="async" src="${esc(v.thumb)}" alt="">${v.live ? '<span class="dur live">LIVE</span>' : v.duration ? `<span class="dur">${fmtTime(v.duration)}</span>` : ''}</div>
        <div class="title">${esc(v.title)}</div>
        <div class="meta"><span class="chan" data-ch="${esc(v.channelUrl)}">${esc(v.channel)}</span>${v.views ? ' · ' + fmtViews(v.views) : ''}</div>
      </div>`).join('');
    watchVisible(items);
    $('grid').onclick = (e) => {
      const ch = e.target.closest('.chan');
      if (ch && ch.dataset.ch) { curKind = 'channel'; curQ = ch.dataset.ch; loadFeed('channel', ch.dataset.ch); $('main').scrollTop = 0; return; }
      const card = e.target.closest('.card');
      if (!card || card.classList.contains('sk')) return;
      const v = items[Number(card.dataset.i)];
      if (v.live) { toast('Live streams are not supported yet'); return; }
      openWatch(v);
    };
  }

  let curKind = 'home', curQ = '';
  document.querySelectorAll('.tab[data-kind]').forEach((b) => b.addEventListener('click', () => {
    // tapping the tab you're already on refreshes it (like YouTube)
    const again = curKind === b.dataset.kind; curKind = b.dataset.kind; curQ = '';
    loadFeed(curKind, '', again); $('main').scrollTop = 0;
  }));
  $('b-refresh').onclick = () => { loadFeed(curKind, curQ, true); $('main').scrollTop = 0; };
  $('searchbar').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $('q').value.trim();
    $('q').blur();
    if (q) { curKind = 'search'; curQ = q; loadFeed('search', q); $('main').scrollTop = 0; }
  });

  // ---------- account ----------
  async function refreshAccount() {
    try {
      const d = await (await fetch('/api/account', { cache: 'no-store' })).json();
      $('acct-label').textContent = d.signedIn ? 'Signed in' : 'Sign in';
      $('acct-state').textContent = d.signedIn ? 'Signed in to YouTube. Your feeds are personalised.' : 'Not signed in. Home shows featured channels; Subs/History/Later and real recommendations need sign-in.';
      $('b-signout').style.display = d.signedIn ? '' : 'none';
      return d.signedIn;
    } catch (e) { return false; }
  }
  $('b-account').onclick = () => { refreshAccount(); $('sheet').classList.remove('hidden'); };
  $('b-sheet-close').onclick = () => $('sheet').classList.add('hidden');
  $('b-signout').onclick = async () => { await fetch('/api/account/signout', { method: 'POST' }); feedCache.clear(); await refreshAccount(); toast('Signed out'); loadFeed('home'); };

  // ---------- watch ----------
  let player = null;
  let curVideo = null;
  let ovTimer = 0;
  let quality = Number(localStorage.getItem('tv.q') || 720);
  $('w-q').value = String(quality);

  function showOverlay(stay) {
    $('overlay').classList.add('show');
    clearTimeout(ovTimer);
    if (!stay) ovTimer = setTimeout(() => { if (player && player.state === 'playing') $('overlay').classList.remove('show'); }, 3500);
  }

  async function openWatch(v, at) {
    if (!CAN_PLAY) { toast('This browser lacks WebCodecs; cannot play'); return; }
    curVideo = v;
    $('browse').classList.add('hidden');
    $('watch').classList.remove('hidden');
    $('w-title').textContent = v.title;
    $('w-chan').textContent = v.channel || '';
    $('t-cur').textContent = '0:00'; $('t-dur').textContent = v.duration ? fmtTime(v.duration) : '';
    setFill(0, 0);
    spinner('Loading');
    showOverlay(true);
    history.pushState({ watch: v.id }, '', '#watch=' + v.id);
    try {
      if (!ticket) await getTicket();
      const r = await fetch('/api/video/' + v.id, { cache: 'no-store' });
      const meta = await r.json();
      if (!r.ok) throw new Error(meta.error || 'HTTP ' + r.status);
      if (curVideo !== v) return;
      $('w-title').textContent = meta.title;
      startPlayer(meta, at || 0);
    } catch (e) { spinner(null); toast('Could not play: ' + e.message, 5000); }
  }

  function startPlayer(meta, at) {
    if (pending) { pending.destroy(); pending = null; }
    if (player) player.destroy();
    const cv = $('screen');
    const fresh = cv.cloneNode(false); cv.parentNode.replaceChild(fresh, cv);
    player = makePlayer(fresh, meta, quality);
    const me = player;
    player.start(at).catch((e) => { if (me.dead) return; spinner(null); toast('Playback error: ' + e.message, 6000); });
  }

  // Callbacks only act for the player that is on screen (a quality-switch candidate stays quiet).
  function makePlayer(canvas, meta, maxHeight, audioCtx) {
    let me = null;
    const live = () => player === me;
    me = new window.TVPlayer(canvas, {
      meta, mediaBase: ticket.audio, ticket: () => ticket.ticket, audioCtx,
      maxHeight, aheadSec: 120,
      log: (m) => console.log('[player]', m),
      onState: (s) => {
        if (!live()) return;
        if (s === 'loading' || s === 'buffering') spinner(s === 'loading' ? 'Loading' : 'Buffering');
        else spinner(null);
        $('w-play-ic').setAttribute('href', s === 'paused' ? '#i-play' : '#i-pause');
        if (s === 'playing') showOverlay(false);
        if (s === 'paused' || s === 'ended') { showOverlay(true); watchedTick(); }
      },
      onTime: (ct, dur, ahead) => {
        if (!live() || dragging) return;
        $('t-cur').textContent = fmtTime(ct); $('t-dur').textContent = fmtTime(dur);
        setFill(dur ? ct / dur : 0, dur ? Math.min(1, (ct + ahead) / dur) : 0);
        $('w-buf').textContent = ahead > 1 ? `${Math.round(ahead)} s buffered` : '';
      },
      onError: (m) => { if (!live()) return; spinner(null); toast('Playback error: ' + m, 6000); },
      onAudioState: (st) => {
        if (!live()) return;
        clearTimeout(audioStuckT);
        if (st === 'running' || me.paused) { $('toast').classList.add('hidden'); return; }
        // the car took the audio output; resume() only works from a tap, so ask for one after 3 s
        audioStuckT = setTimeout(() => { if (live() && me.audioCtx.state !== 'running' && !me.paused) toast('Audio was interrupted by the car - tap the video to resume', 60000); }, 3000);
        try { navigator.sendBeacon('/api/clientlog', JSON.stringify({ msg: 'audio context ' + st + ' at ' + Math.round(me.currentTime()) + 's' })); } catch (e) { /* ignore */ }
      },
    });
    return me;
  }

  // Automatic quality change without a gap: the current player plays out its buffer while the new
  // one loads from where that buffer ends (Player.handoff).
  let pending = null;
  function switchQuality(h, msg) {
    if (!player || pending) return;
    const old = player;
    const cv = $('screen'), fresh = cv.cloneNode(false);
    const next = makePlayer(fresh, old.meta, h, old.audioCtx);
    next.setVolume(old.volume);
    pending = next;
    toast(msg, 4000);
    $('w-q').value = String(h);
    old.handoff(next, () => {
      pending = null;
      if (player !== old) { next.destroy(); return; }
      const cur = $('screen'); cur.parentNode.replaceChild(fresh, cur);
      player = next; badWindows = 0;
      if (next.state === 'loading' || next.state === 'buffering') spinner('Buffering');
    }).catch((e) => { if (next.dead) return; spinner(null); toast('Playback error: ' + e.message, 6000); });
  }

  // A user seek while an automatic switch is pending cancels it: the outgoing player has stopped
  // fetching and the incoming one is parked at the old buffer end. Keep the shared AudioContext.
  function cancelSwitch() {
    if (!pending) return;
    pending.keepCtx = true; pending.destroy(); pending = null;
    if (player) { player.noFetch = false; player.keepCtx = false; }
  }

  function closeWatch() {
    if (pending) { pending.destroy(); pending = null; }
    if (player) { reportStats(); player.destroy(); player = null; }
    curVideo = null;
    $('watch').classList.add('hidden');
    $('browse').classList.remove('hidden');
    document.body.classList.remove('full');
  }

  function spinner(text) {
    if (!text) { $('spinner').classList.add('hidden'); return; }
    $('spin-text').textContent = text; $('spinner').classList.remove('hidden');
  }
  function setFill(p, b) { $('seek-fill').style.width = (p * 100) + '%'; $('seek-knob').style.left = (p * 100) + '%'; $('seek-buf').style.width = (b * 100) + '%'; }

  $('w-back').onclick = () => { if (location.hash.startsWith('#watch')) history.back(); else closeWatch(); };
  window.addEventListener('popstate', () => { if (!location.hash.startsWith('#watch') && curVideo) closeWatch(); });
  $('w-play').onclick = (e) => { e.stopPropagation(); if (player) { if (player.state === 'ended') cancelSwitch(); if (player.state === 'ended') player.seek(0).then(() => player.play()); else player.togglePause(); } showOverlay(); };
  $('w-rew').onclick = (e) => { e.stopPropagation(); cancelSwitch(); if (player) player.seek(player.currentTime() - 10); showOverlay(); };
  $('w-fwd').onclick = (e) => { e.stopPropagation(); cancelSwitch(); if (player) player.seek(player.currentTime() + 10); showOverlay(); };
  $('w-full').onclick = (e) => { e.stopPropagation(); document.body.classList.toggle('full'); showOverlay(); };

  // Car full screen: the Tesla browser hides its address bar for a page reached through YouTube's
  // redirect endpoint (a widely used trick; YouTube shows one "Go to site" confirmation). We come
  // back with ?fs=1 and hide the button for the session. Harmless in a desktop browser.
  const nav = (u) => { if (window.__tvNav) return window.__tvNav(u); location.href = u; }; // __tvNav: test hook
  if (new URLSearchParams(location.search).get('fs') === '1') { sessionStorage.setItem('tv.fs', '1'); history.replaceState(null, '', location.pathname); }
  if (sessionStorage.getItem('tv.fs')) $('b-carfull').classList.add('hidden');
  $('b-carfull').onclick = () => nav('https://www.youtube.com/redirect?q=' + encodeURIComponent(location.origin + '/?fs=1'));
  $('w-q').onchange = (e) => {
    quality = Number(e.target.value); localStorage.setItem('tv.q', quality);
    if (player && curVideo) { const at = player.currentTime(); const meta = player.meta; badWindows = 0; startPlayer(meta, at); }
  };
  // tap the video: toggle controls
  $('stage').addEventListener('click', (e) => {
    if (player) player.resumeAudio(); // every tap is a user gesture: the only way back after the car suspends audio
    if (e.target.closest('button,select,#seek')) return;
    if ($('overlay').classList.contains('show') && player && player.state === 'playing') $('overlay').classList.remove('show'); else showOverlay();
  });

  // seek bar drag (local preview, one seek on release)
  let dragging = false;
  function seekFrac(e) { const r = $('seek').getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)); }
  $('seek').addEventListener('pointerdown', (e) => { if (!player) return; dragging = true; $('seek').setPointerCapture(e.pointerId); const f = seekFrac(e); setFill(f, 0); $('t-cur').textContent = fmtTime(f * player.duration()); showOverlay(true); e.stopPropagation(); });
  $('seek').addEventListener('pointermove', (e) => { if (!dragging) return; const f = seekFrac(e); setFill(f, 0); $('t-cur').textContent = fmtTime(f * player.duration()); });
  $('seek').addEventListener('pointerup', (e) => { if (!dragging) return; dragging = false; cancelSwitch(); player.seek(seekFrac(e) * player.duration()); showOverlay(); });

  // ---------- watch history ----------
  // Report the video to YouTube once it has actually been watched for a while (30 s, or half of a
  // shorter video). The server marks it watched there (yt-dlp --mark-watched), so it shows up in
  // YouTube's History and stops being suggested again on the computer/phone. Without this the car
  // watched nothing as far as YouTube was concerned.
  const watchedSent = new Set();
  let wTrack = null; // { id, gen, sec, lastT }
  function watchedTick() {
    if (!player) return;
    const id = player.meta.id, ct = player.currentTime();
    if (!wTrack || wTrack.id !== id) wTrack = { id, gen: player, sec: 0, lastT: ct };
    else if (wTrack.gen !== player) { wTrack.gen = player; wTrack.lastT = ct; } // quality switch: keep the count
    const d = ct - wTrack.lastT;
    if (d > 0 && d < 20) wTrack.sec += d; // a seek jump is not watch time
    wTrack.lastT = ct;
    const dur = player.duration() || player.meta.duration || 0;
    const need = Math.min(30, dur ? dur / 2 : 30);
    if (!watchedSent.has(id) && wTrack.sec >= need) {
      watchedSent.add(id);
      try { navigator.sendBeacon('/api/watched', JSON.stringify({ id })); } catch (e) { /* ignore */ }
    }
  }

  // ---------- stats to server (diagnose lag without being in the car) ----------
  // Every 15 s: totals plus the last window's deltas (drop % is per window, so a bad stretch shows).
  let prevStats = null, badWindows = 0;
  function reportStats() {
    if (!player) return;
    watchedTick();
    const s = player.stats, p = prevStats && prevStats.id === player.meta.id && prevStats.gen === player ? prevStats : null;
    const dDrawn = s.drawn - (p ? p.drawn : 0), dDrop = s.dropped - (p ? p.dropped : 0), dRaf = s.rafs - (p ? p.rafs : 0);
    const win = { drawn: dDrawn, dropped: dDrop, dropPct: dDrawn + dDrop ? Math.round(100 * dDrop / (dDrawn + dDrop)) : 0, late: s.late - (p ? p.late : 0),
      rafHz: Math.round(dRaf / 15), drawMsAvg: dDrawn ? +((s.drawMs - (p ? p.drawMs : 0)) / dDrawn).toFixed(2) : 0, rafGapMax: s.rafGapMax, vqMax: s.vqMax,
      clockStepMs: Math.round(s.clkStepMax * 1000), clockHz: Math.round((s.clkSteps - (p ? p.clkSteps : 0)) / 15), freezeMs: s.freezeMs - (p ? p.freezeMs : 0) };
    s.rafGapMax = 0; s.vqMax = 0; s.clkStepMax = 0;
    const n = player.netSample ? player.netSample() : { bytes: 0, busyMs: 0 };
    const dBusy = n.busyMs - (p ? p.busyMs : 0), dBytes = n.bytes - (p ? p.bytes : 0);
    win.kbps = dBusy > 500 ? Math.round(dBytes * 8 / dBusy) : null; // goodput while fetching (null = idle)
    win.stalls = s.stalls - (p ? p.stalls : 0);
    prevStats = { id: player.meta.id, gen: player, drawn: s.drawn, dropped: s.dropped, rafs: s.rafs, late: s.late, drawMs: s.drawMs, busyMs: n.busyMs, bytes: n.bytes, stalls: s.stalls, clkSteps: s.clkSteps, freezeMs: s.freezeMs };
    const v = player.vfmt || {};
    const body = JSON.stringify({ id: player.meta.id, q: v.height, fps: v.fps, needKbps: player.mediaKbps ? Math.round(player.mediaKbps()) : null, hw: s.hw, canvas: [player.canvas.width, player.canvas.height], state: player.state, t: Math.round(player.currentTime()), ahead: Math.round(player.bufferedAhead()), drawn: s.drawn, dropped: s.dropped, stalls: s.stalls, mb: +(s.fetched / 1e6).toFixed(1), startMs: s.startMs, indexMs: s.indexMs,
      aState: player.audioCtx ? player.audioCtx.state : null, baseLat: player.audioCtx ? Math.round((player.audioCtx.baseLatency || 0) * 1000) : null, rate: player.audioCtx ? player.audioCtx.sampleRate : null, win });
    try { navigator.sendBeacon('/api/stats', body); } catch (e) { /* ignore */ }
    autoQuality(win);
  }
  setInterval(reportStats, 15000);

  // Step down one quality level only when the DECODER can't keep up: frames come out of it after
  // their display time ("late") in two consecutive windows. Drops with `late` 0 are a pacing
  // problem (the car's audio clock advances in ~43 ms steps; Player.ctxTime() smooths it) and
  // are not fixed by a lower resolution, so they never trigger this. The saved preference is untouched.
  const LEVELS = [360, 480, 720, 1080];
  function autoQuality(win) {
    if (pending) return;
    if (netStepDown(win)) return;
    const fps = (player && player.vfmt && player.vfmt.fps) || 30;
    const decodedPerSec = (win.drawn + win.dropped) / 15;
    if (!player || player.state !== 'playing' || decodedPerSec < fps * 0.5) { badWindows = 0; return; }
    const decoderBehind = win.late > decodedPerSec * 15 * 0.15;
    badWindows = decoderBehind ? badWindows + 1 : 0;
    if (badWindows < 2) return;
    badWindows = 0;
    const cur = (player.vfmt && player.vfmt.height) || quality;
    const lower = LEVELS.filter((h) => h < cur).pop();
    if (!lower) return;
    switchQuality(lower, `Video was choppy: switching to ${lower}p`);
  }
  // Network step-down (decision in Player.netStepDown): the link delivers less than the stream
  // needs AND the buffer is in trouble. One level per decision; the saved preference is untouched.
  function netStepDown(win) {
    if (!player || !player.netStepDown) return false;
    const lower = player.netStepDown(win.kbps, win.stalls, LEVELS);
    if (!lower) return false;
    switchQuality(lower, `Slow connection: switching to ${lower}p`);
    return true;
  }

  // ---------- boot ----------
  if (!CAN_PLAY) toast('This browser has no WebCodecs: browsing only', 6000);
  refreshAccount().then((signedIn) => loadFeed('home'));
})();
