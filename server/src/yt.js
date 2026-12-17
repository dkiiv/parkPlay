'use strict';
// YouTube data via yt-dlp: feeds, search, channel lists, and stream-URL resolution.
// Cookies come from the kiosk Chrome profile (signed in once via /signin) or an uploaded
// cookies.txt, so Home / Subscriptions / History / Watch later are the user's own.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const PREFETCH_CONCURRENCY = 4; // each yt-dlp resolve uses ~0.7 core for ~3 s; sized for a 4-6 vCPU host

// The formats the car can play from a yt-dlp -J result: H.264 video-only + AAC m4a audio, progressive https.
function pickFormats(d) {
  if (d.is_live) throw new Error('live streams are not supported yet');
  const ok = (f) => f.protocol === 'https' && f.url && f.filesize;
  const video = (d.formats || []).filter((f) => ok(f) && /^avc1/.test(f.vcodec || '') && (f.acodec === 'none' || !f.acodec))
    .map((f) => ({ itag: f.format_id, height: f.height, fps: f.fps, size: f.filesize, codec: f.vcodec, url: f.url, headers: f.http_headers || {} }))
    .sort((a, b) => a.height - b.height || a.size - b.size);
  const audio = (d.formats || []).filter((f) => ok(f) && f.ext === 'm4a' && f.vcodec === 'none' && /^mp4a/.test(f.acodec || '') && !/drc/.test(f.format_id))
    .map((f) => ({ itag: f.format_id, size: f.filesize, codec: f.acodec, abr: f.abr, lang: f.language || null,
      // YouTube auto-dubs share the itag (140-0, 140-1, ...) at near-identical bitrates; the original track
      // has language_preference 10 / "original" in format_note, dubs are -1. Prefer original, then bitrate.
      pref: (f.language_preference || 0) + (/original/i.test(f.format_note || '') ? 100 : 0),
      url: f.url, headers: f.http_headers || {} }))
    .sort((a, b) => (b.pref - a.pref) || ((b.abr || 0) - (a.abr || 0)));
  return { video, audio };
}

const FEEDS = {
  home: ':ytrec',
  subs: ':ytsubs',
  history: ':ythistory',
  later: ':ytwatchlater',
  liked: 'https://www.youtube.com/playlist?list=LL',
};

// yt-dlp's wording for "this needs an account we no longer have" (and for a playlist that the
// anonymous visitor is not allowed to see, which is the same problem one layer down).
function loginRequired(msg) {
  return /Login details are needed|The playlist does not exist|playlist type is unviewable/i.test(msg || '');
}

// Signed-out Home: YouTube gives anonymous users no recommendations at all (InnerTube answers
// "Try searching to get started", 0 renderers - measured 2026-11-29), so an empty Home is the
// normal outcome once the kiosk's Google session lapses. Public channel RSS feeds need no cookie,
// no PO token and no JS challenge, so build the grid from those instead of showing nothing.
// Override the roll with TV_PINS (comma-separated @handles or UC ids).
const DEFAULT_PINS = [
  'UCX6OQ3DkcsbYNE6H8uQQuVA', // MrBeast
  'UCLA_DiR1FfKNvjuUpBHmylQ', // NASA
  'UCHnyfMqiRRG1u-2MsSQLbXA', // Veritasium
  'UCY1kMZp36IQSyNx_9h4mpCg', // Mark Rober
  'UC6107grRI4m0o2-emgoDnAA', // SmarterEveryDay
  'UCXuqSBlHAE6Xw-yeJA0Tunw', // Linus Tech Tips
  'UChIs72whgZI9w6d6FhwGGHA', // Gamers Nexus
  'UC9RM-iSvTu1uPJb8X5yp3EQ', // Wendover Productions
  'UCbfYPyITQ-7l4upoX8nvctg', // Two Minute Papers
  'UCR1IuLEqb6UEA_zQ81kwXfg', // Real Engineering
  'UCSJ4gkVC6NrvII8umztf0Ow', // Lofi Girl
  'UCYO_jab_esuFRV4b17AJtAw', // 3Blue1Brown
  'UCsBjURrPoezykLs9EqgamOA', // Fireship
  'UCeeFfhMcJa1kjtfZAGskOCA', // TechLinked
  'UCgNg3vwj3xt7QOrcIDaHdFg', // PolyMatter
  'UCj--iMtToRO_cGG_fpmP5XQ', // Munro Live
];
const PINS_FETCH = 12;  // channels fetched per Home page (RSS is cached hard by YouTube)
const PINS_TTL_MS = 10 * 60e3;

// Parse a YouTube RSS entry into the item shape the grid expects.
function rssItems(xml, chanName) {
  const out = [];
  for (const e of xml.split('<entry>').slice(1)) {
    const g = (re) => (e.match(re) || [])[1] || '';
    const id = g(/<yt:videoId>([\w-]{11})</);
    if (!id) continue;
    out.push({
      id, title: g(/<media:title>([^<]*)/).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"'),
      channel: g(/<name>([^<]*)/) || chanName || '',
      channelUrl: g(/<uri>([^<]*)/) || '',
      duration: null, views: null, live: false,
      published: g(/<published>([^<]*)/),
      thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
    });
  }
  return out;
}

class YT {
  constructor({ ytdlp = 'yt-dlp', stateDir, chrome, log }) {
    this.ytdlp = ytdlp;
    this.chrome = chrome;
    this.log = log;
    this.cookieFile = path.join(stateDir, 'cookies.txt');
    this.uploadedFile = path.join(stateDir, 'cookies.uploaded.txt');
    this.listCache = new Map(); // key -> {at, data}
    this.resolveCache = new Map(); // id -> {at, data}
    this.pinCache = new Map(); // channel id/handle -> {at, items} (signed-out Home)
    this.pinsSeen = new Set(); // ids the fallback Home already showed, so refresh gives new ones
    this.pinRoll = 0; // which slice of the pin list the next Home refresh reads
    this.inflight = new Map();
    this.signedIn = false;
  }

  run(args, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
      execFile(this.ytdlp, ['--no-warnings', '--ignore-config', ...args], { maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, env: { ...process.env, HOME: process.env.HOME || '/var/lib/parkplay' } },
        (err, stdout, stderr) => {
          if (err) return reject(new Error((stderr || err.message).toString().split('\n').filter(Boolean).slice(-2).join(' | ')));
          try { resolve(JSON.parse(stdout)); } catch (e) { reject(new Error('yt-dlp: bad JSON')); }
        });
    });
  }

  // Same invocation, but for commands whose output is text, not a JSON document (mark-watched).
  runText(args, timeoutMs = 90000) {
    return new Promise((resolve) => {
      execFile(this.ytdlp, ['--ignore-config', ...args], { maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, env: { ...process.env, HOME: process.env.HOME || '/var/lib/parkplay' } },
        (err, stdout, stderr) => resolve({
          ok: !err, code: err ? (err.code || 1) : 0,
          out: String(stdout || '') + String(stderr || ''),
          message: err ? String(stderr || err.message).trim() : '',
        }));
    });
  }

  // ---- cookies ----
  async exportCookies() {
    // Prefer the live Chrome profile (the user signed in there via /signin).
    if (this.chrome && this.chrome.connected) {
      try {
        const { cookies } = await this.chrome.send('Storage.getCookies', {});
        const mine = cookies.filter((c) => /(^|\.)(youtube|google)\.com$/.test(c.domain.replace(/^\./, '')) || /youtube\.com|google\.com/.test(c.domain));
        const has = mine.some((c) => /^(SAPISID|__Secure-3PAPISID)$/.test(c.name) && c.domain.includes('youtube.com'));
        if (has) {
          const lines = ['# Netscape HTTP Cookie File'];
          for (const c of mine) {
            const dom = c.domain;
            lines.push([dom, dom.startsWith('.') ? 'TRUE' : 'FALSE', c.path, c.secure ? 'TRUE' : 'FALSE',
              c.expires > 0 ? Math.floor(c.expires) : 0, c.name, c.value].join('\t'));
          }
          fs.writeFileSync(this.cookieFile, lines.join('\n') + '\n', { mode: 0o600 });
          this.signedIn = true;
          this.jarDead = false;
          return this.cookieFile;
        }
      } catch (e) { this.log('cookie export: ' + e.message); }
    }
    if (fs.existsSync(this.uploadedFile)) { this.signedIn = true; this.jarDead = false; return this.uploadedFile; }
    // Chrome not reachable (restarting, or a test process): reuse the last export if it still has
    // a YouTube session. signOut() deletes it, so this never resurrects a signed-out account.
    // jarDead: a feed call already proved Google refuses this jar (session revoked/expired), so
    // stop handing it to yt-dlp - it only produces "Login details are needed" errors. A fresh
    // export from the kiosk (or a new upload) clears it.
    try {
      if (!this.jarDead && /youtube\.com\t[^\n]*\t(SAPISID|__Secure-3PAPISID)\t/.test(fs.readFileSync(this.cookieFile, 'utf8'))) { this.signedIn = true; return this.cookieFile; }
    } catch { /* no export yet */ }
    this.signedIn = false;
    return null;
  }

  async cookieArgs() {
    const f = await this.exportCookies();
    return f ? ['--cookies', f] : [];
  }

  saveUploadedCookies(text) {
    if (!/\t/.test(text) || !/youtube\.com/.test(text)) throw new Error('not a Netscape cookies.txt with youtube.com cookies');
    fs.writeFileSync(this.uploadedFile, text, { mode: 0o600 });
    this.listCache.clear();
  }

  async signOut() {
    try { fs.unlinkSync(this.uploadedFile); } catch { /* none */ }
    try { fs.unlinkSync(this.cookieFile); } catch { /* none */ }
    if (this.chrome && this.chrome.connected) await this.chrome.send('Storage.clearCookies', {}).catch(() => {});
    this.listCache.clear();
    this.marked = new Map(); // a different account may sign in next
    this.signedIn = false;
  }

  // ---- lists ----
  static mapEntry(e) {
    if (!e || !e.id || e.id.length !== 11) return null; // skip channels/playlists/shorts shelves
    const live = e.live_status === 'is_live' || e.live_status === 'is_upcoming' || (e.duration == null && /live/i.test(e.title || ''));
    return {
      id: e.id,
      title: e.title || '',
      channel: e.channel || e.uploader || '',
      channelUrl: e.channel_url || e.uploader_url || (e.channel_id ? `https://www.youtube.com/channel/${e.channel_id}` : ''),
      duration: e.duration || null,
      views: e.view_count || null,
      live,
      thumb: `https://i.ytimg.com/vi/${e.id}/mqdefault.jpg`,
    };
  }

  // Public channel RSS: no cookie, no PO token, no JS challenge. The signed-out Home fallback.
  // `roll` rotates which slice of the pin list a page reads, so Refresh really changes the grid
  // even though each RSS feed is cached hard by YouTube.
  pins(roll = 0) {
    const all = (process.env.TV_PINS || '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
    const ids = all.length ? all : DEFAULT_PINS;
    const take = [];
    for (let i = 0; i < PINS_FETCH; i++) take.push(ids[(roll * PINS_FETCH + i) % ids.length]);
    return Promise.all(take.map(async (idOrHandle) => {
      const hit = this.pinCache.get(idOrHandle);
      if (hit && Date.now() - hit.at < PINS_TTL_MS) return hit.items;
      let cid = /^UC[\w-]{22}$/.test(idOrHandle) ? idOrHandle : null;
      try {
        if (!cid) {
          // resolve @handle -> channel id from the channel page (cached with the items)
          const r = await fetch(`https://www.youtube.com/${idOrHandle}`, { headers: { 'user-agent': 'Mozilla/5.0', cookie: 'SOCS=CAI', 'accept-language': 'en' } });
          const m = (await r.text()).match(/"externalId":"(UC[\w-]{22})"/);
          if (!m) throw new Error('no channel id for ' + idOrHandle);
          cid = m[1];
        }
        const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${cid}`, { headers: { 'user-agent': 'Mozilla/5.0' } });
        const items = rssItems(await r.text(), '');
        this.pinCache.set(idOrHandle, { at: Date.now(), items });
        return items;
      } catch (e) {
        this.log('pins ' + idOrHandle + ': ' + e.message);
        if (hit) return hit.items; // stale beats empty
        this.pinCache.set(idOrHandle, { at: Date.now(), items: [] });
        return [];
      }
    })).then((groups) => {
      // interleave channels so a page is varied rather than 12 videos from one creator
      const out = []; const n = Math.max(0, ...groups.map((g) => g.length));
      for (let i = 0; i < n; i++) for (const g of groups) if (g[i]) out.push(g[i]);
      return out;
    });
  }

  // fresh: skip the cache. For feeds (home etc.) also hide videos already shown in earlier
  // pages, so "refresh" gives genuinely new suggestions when YouTube returns overlapping ones.
  // Signed-out handling: Home falls back to the public channel roll (YouTube sends anonymous
  // users no recommendations at all); the other personal feeds report needsSignIn so the UI can
  // say "sign in" instead of dumping a yt-dlp stack trace on the grid.
  async list(kind, q = '', limit = 36, { fresh = false } = {}) {
    let target;
    if (kind === 'search') { if (!q.trim()) return []; target = `ytsearch${limit}:${q.trim()}`; }
    else if (kind === 'channel') {
      if (!/^https:\/\/(www\.)?youtube\.com\//.test(q)) throw new Error('bad channel url');
      target = q.replace(/\/+$/, '').replace(/\/(videos|featured|streams|shorts)$/, '') + '/videos';
    } else if (FEEDS[kind]) target = FEEDS[kind];
    else throw new Error('unknown feed');
    const ck = await this.cookieArgs();
    if (FEEDS[kind] && !ck.length) {
      if (kind !== 'home') return { needsSignIn: true, items: [] };
      return this.pinsPage(fresh);
    }
    const key = `${kind}|${q}|${ck.length}`;
    const ttl = kind === 'search' ? 30 * 60e3 : 5 * 60e3;
    const hit = this.listCache.get(key);
    if (!fresh && hit && Date.now() - hit.at < ttl) return hit.data;
    if (!fresh && this.inflight.has(key)) return this.inflight.get(key);
    this.seen = this.seen || new Map(); // feed key -> Set of ids already shown
    const seen = this.seen.get(key) || new Set();
    const want = fresh && FEEDS[kind] ? limit * 2 : limit; // over-fetch so filtering still leaves a full page
    const p = this.run([...ck, '--flat-playlist', '-J', '--playlist-end', String(want), target])
      .then(async (d) => {
        let items = (d.entries || []).map(YT.mapEntry).filter(Boolean);
        if (!items.length && kind === 'home') return this.pinsPage(fresh); // stale session / anonymous
        if (fresh && FEEDS[kind]) {
          const unseen = items.filter((v) => !seen.has(v.id));
          // prefer unseen; top up with seen ones only if YouTube returned too few new ones
          items = unseen.length >= 12 ? unseen.slice(0, limit) : [...unseen, ...items.filter((v) => seen.has(v.id))].slice(0, limit);
        } else items = items.slice(0, limit);
        if (FEEDS[kind]) { for (const v of items) seen.add(v.id); if (seen.size > 2000) seen.clear(); this.seen.set(key, seen); }
        const data = { items, title: d.title || '' };
        this.listCache.set(key, { at: Date.now(), data });
        return data;
      })
      .catch(async (e) => {
        // Google refuses this jar (revoked/expired session): stop feeding it to yt-dlp, and mark
        // the account signed out so the UI asks for a re-login instead of showing a stack trace.
        if (loginRequired(e.message) && FEEDS[kind]) { this.jarDead = true; this.signedIn = false; }
        if (kind === 'home') return this.pinsPage(fresh);
        if (loginRequired(e.message)) return { needsSignIn: true, items: [] };
        throw e;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  // A Home page from the channel roll. YouTube caches each RSS feed hard, so freshness comes from
  // two axes: advance the roll (more channels over time) and skip ids already shown this session
  // (each feed holds 15 videos, so one page of 36 uses ~3 of them).
  async pinsPage(fresh = false) {
    if (fresh) this.pinRoll = (this.pinRoll + 1) % 1000;
    const key = `pins|${this.pinRoll}`;
    const hit = this.listCache.get(key);
    if (!fresh && hit && Date.now() - hit.at < PINS_TTL_MS) return hit.data;
    const all = await this.pins(this.pinRoll);
    const unseen = all.filter((v) => !this.pinsSeen.has(v.id));
    const items = (unseen.length >= 12 ? unseen : all).slice(0, 36);
    for (const v of items) this.pinsSeen.add(v.id);
    if (this.pinsSeen.size > 4000) this.pinsSeen.clear();
    const data = { items, title: 'Featured channels', fallback: items.length ? 'pins' : 'empty' };
    this.listCache.set(key, { at: Date.now(), data });
    return data;
  }

  // ---- resolve one video to direct stream URLs (H.264 video-only + AAC audio-only, progressive https) ----
  async resolve(id, { force = false } = {}) {
    if (!/^[\w-]{11}$/.test(id)) throw new Error('bad id');
    const hit = this.resolveCache.get(id);
    if (!force && hit && Date.now() - hit.at < 3 * 3600e3) return hit.data;
    const key = 'r|' + id;
    if (!force && this.inflight.has(key)) return this.inflight.get(key);
    const p = (async () => {
      const ck = await this.cookieArgs();
      // skip=hls,translated_subs: we only use https DASH formats; saves ~0.4 s per resolve.
      // fetch_pot=always: ask the PO token provider (bgutil, deploy/lxc/bgutil-pot.service) for every
      // client that can use one; yt-dlp's default `auto` skipped web_embedded.
      const args = ['-J', '--skip-download', '--extractor-args', 'youtube:skip=hls,translated_subs;fetch_pot=always', `https://www.youtube.com/watch?v=${id}`];
      // Resolve SIGNED OUT first. Signed in, yt-dlp only gets https formats from token-bound web clients
      // (web_embedded/web_creator/mweb), and googlevideo serves ~the first minute of each, then answers
      // every later Range with 403, PO token or not (2026-11-10; yt-dlp issue #18004). Signed out, the
      // visionos client's URLs need no token and served every range in 8/8 probes. Cookies are only a
      // fallback (age-restricted / members-only / bot check), which may again stop after a minute.
      let d, picked;
      try {
        d = await this.run(args, 60000);
        picked = pickFormats(d);
        if (!picked.video.length || !picked.audio.length) throw new Error('no H.264/AAC https formats signed out');
      } catch (e) {
        if (!ck.length || /live streams/.test(e.message)) throw e;
        this.log && this.log(`resolve ${id}: signed-out resolve failed (${e.message.slice(0, 160)}); retrying with cookies`);
        d = await this.run([...ck, ...args], 60000);
        picked = pickFormats(d);
      }
      const { video, audio } = picked;
      if (!video.length || !audio.length) throw new Error('no H.264/AAC formats for this video');
      const data = {
        id, title: d.title, channel: d.channel || d.uploader, channelUrl: d.channel_url || d.uploader_url,
        duration: d.duration, views: d.view_count, description: (d.description || '').slice(0, 2000),
        video, audio,
      };
      this.resolveCache.set(id, { at: Date.now(), data });
      return data;
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  // ---- watch history ----
  // Report a video as watched on YouTube, so it lands in the account's Watch history and stops
  // being recommended as unwatched on the user's other devices. The car posts here once per video
  // after ~30 s of real playback. yt-dlp's --mark-watched fetches the signed-in player response
  // and sends YouTube's playback + watch-time beacons ("watched to the end"); --simulate means
  // nothing is downloaded. Deduplicated per video (6 h) because the client may report again after
  // a quality switch.
  async markWatched(id) {
    if (!/^[\w-]{11}$/.test(id)) throw new Error('bad id');
    this.marked = this.marked || new Map(); // id -> when
    const hit = this.marked.get(id);
    if (hit && Date.now() - hit < 6 * 3600e3) return { skipped: 'recent' };
    const ck = await this.cookieArgs(); // fresh jar from the signed-in kiosk Chrome (cookies rotate)
    if (!ck.length) { const e = new Error('YouTube is not signed in'); e.signedOut = true; throw e; }
    // yt-dlp rewrites the cookie file it is handed (and drops cookies YouTube has rotated away),
    // so work on a private copy: a report must never clobber the jar feeds and resolves share.
    const jar = path.join(path.dirname(this.cookieFile), `.cookies-mark-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}.txt`);
    fs.writeFileSync(jar, fs.readFileSync(ck[1]), { mode: 0o600 });
    try {
      const r = await this.runText(['--cookies', jar, '--mark-watched', '--simulate', '--ignore-no-formats-error', `https://www.youtube.com/watch?v=${id}`]);
      if (!/Marking fully watched/.test(r.out)) {
        const why = (r.message || r.out).split('\n').filter(Boolean).pop() || 'no confirmation';
        throw new Error('mark-watched: ' + why.slice(0, 160));
      }
      this.marked.set(id, Date.now());
      if (this.marked.size > 500) for (const [k, at] of this.marked) if (Date.now() - at >= 6 * 3600e3) this.marked.delete(k);
      return { ok: true };
    } finally { try { fs.unlinkSync(jar); } catch { /* none */ } }
  }

  // Background resolve of what the user is about to tap, so a tap skips the ~3 s yt-dlp resolve.
  // Called with each feed's first items and with the cards the car reports as on screen. Newest
  // call wins (replaces the queue); PREFETCH_CONCURRENCY yt-dlp processes at a time (~2 CPU-s
  // each). `warm(d)` runs for the first `nWarm` ids of a call to pull their first media chunk,
  // hiding googlevideo's slow first byte.
  prefetch(items, n = 6, warm = null, nWarm = 2) {
    const ids = (items || []).map((v) => (typeof v === 'string' ? { id: v } : v))
      .filter((v) => v && v.id && !v.live && /^[\w-]{11}$/.test(v.id)).slice(0, n).map((v) => v.id);
    this.prefetchQueue = ids.map((id, i) => ({ id, warm: i < nWarm ? warm : null }));
    this.prefetchWorkers = this.prefetchWorkers || 0;
    while (this.prefetchWorkers < PREFETCH_CONCURRENCY && this.prefetchQueue.length) {
      this.prefetchWorkers++;
      (async () => {
        while (this.prefetchQueue.length) {
          const { id, warm: w } = this.prefetchQueue.shift();
          const hit = this.resolveCache.get(id);
          const fresh = hit && Date.now() - hit.at < 2 * 3600e3;
          if (fresh && !w) continue;
          try { const d = await this.resolve(id); if (w) w(d); } catch (e) { /* surfaced when the user actually taps it */ }
        }
      })().finally(() => { this.prefetchWorkers--; });
    }
  }

  // A real tap: stop starting background work so the tapped video gets the CPU and bandwidth.
  // In-flight resolves finish (and the tap joins its own if it was already running).
  cancelPrefetch() { this.prefetchQueue = []; }

  async format(id, itag) {
    const d = await this.resolve(id);
    return [...d.video, ...d.audio].find((f) => f.itag === itag) || null;
  }

  static publicMeta(d) {
    const strip = ({ url, headers, ...rest }) => rest;
    return { ...d, video: d.video.map(strip), audio: d.audio.map(strip) };
  }
}

module.exports = { YT };
