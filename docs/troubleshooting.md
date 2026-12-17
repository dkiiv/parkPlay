# Troubleshooting

Start with the server log: `journalctl -u parkplay-web -f`. The car sends a `client hello`
(user agent, viewport, codec support), `CLIENT ERROR` lines and `player stats` there.

## v2 player

| Symptom | Check / fix |
|---|---|
| "browsing only" / "This browser lacks WebCodecs" | The browser has no `VideoDecoder`/`AudioDecoder`. Open `/probe` for a full capability report. |
| Grid loads but every video fails to start | Is `/media/*` routed by Caddy? `curl -sI https://<stream host>/media/x/1` must return 403, not 404. Add `/media/*` to the `@media` matcher in `/etc/caddy/Caddyfile`. |
| Video 403 | Ticket expired or the page wasn't loaded from `TV_PUBLIC_HOST` (Origin check). Reload the page. |
| `resolve <id>: ...` / feed errors in the log | yt-dlp failed. Update it first (`yt-dlp -U` or re-download); YouTube changes often. Run `yt-dlp -F <id>` as the `parkplay` user to see the error. |
| Video stops for good about 50-60 s in; log fills with `upstream HTTP 403` / `upstream 403 ... re-resolving` | googlevideo wants a PO token: without one it serves only the first minute of each format. Check `systemctl is-active bgutil-pot`, `curl 127.0.0.1:4416/ping`, and that `yt-dlp -v -F <id>` as `parkplay` lists `bgutil:http` under `PO Token Providers` (README step 3). Restart `parkplay-web` afterwards to drop resolves cached without a token. Playback URLs are resolved signed out because signed-in ones (web_embedded/web_creator/mweb, even with a PO token) stop after ~1 min; a `signed-out resolve failed ... retrying with cookies` line means that video needs the account (age-restricted, members-only, bot check) and may still stop early. Probe it yourself: Range-request offset 0 and size/3 of the URLs from `yt-dlp -J` (206 vs 403), with and without `--cookies`. |
| Home says "Sign in" after signing in | The kiosk Chrome isn't signed in to YouTube, or `/var/lib/parkplay/cookies.txt` lacks `SAPISID`. Open `/signin`, check you're signed in on youtube.com, then reload. |
| Home shows **Featured channels** with a "Signed out of YouTube" notice | The Google session behind the exported cookies has died (revoked, or expired after a Chrome restart), and YouTube sends anonymous users **no recommendations at all** (`:ytrec` returns 0 entries; InnerTube says "Try searching to get started"). This is the intended fallback: Home is built from public channel RSS (`TV_PINS`) so the grid is never empty. Subs/History/Later still need the account — re-sign-in at `/signin`. Confirm with `yt-dlp --cookies /var/lib/parkplay/cookies.txt -J --flat-playlist ":ythistory"` (Login details are needed = dead jar) and check the kiosk's own jar: `curl -s localhost:9222/json` → CDP `Storage.getCookies` should list `SAPISID`/`__Secure-3PAPISID` for `.youtube.com`; only 2-3 cookies means the profile is signed out. |
| Taps take 10-20 s, `fetch failed (ETIMEDOUT)` in the log | Slow googlevideo connects. The server prefers IPv4 (`TV_DNS_ORDER=ipv4first`) and allows 2 s per connect attempt (`TV_CONNECT_ATTEMPT_MS`); check the host's outbound IPv4/IPv6 routing. |
| Choppy playback | Read the `win` field of the `player stats` lines: `late` > 0 means the car's decoder falls behind (pick a lower quality; the app also steps down by itself); a high `dropPct` with `late` 0 and `rafHz` below the video fps means the screen repaints slower than the video frame rate. |
| Videos watched in the car never show up in YouTube History (and the Home page on the computer keeps suggesting them) | The report needs the account signed in and at least 30 s (half of a shorter video) of real playback. Check the journal for `watched <id>:` (`reported to YouTube`, `already reported`, `not reported, YouTube is signed out`, or the yt-dlp error). `--mark-watched` uses the signed-in player response, so a dead session fails: re-sign-in at `/signin`. Verify the outcome directly: `yt-dlp --cookies /var/lib/parkplay/cookies.txt --flat-playlist -J ":ythistory"`. |
| Buffering / long "Buffering" pauses | Read `player stats`: `win.kbps` is the car's goodput while fetching and `needKbps` the stream's average bitrate. `kbps` near or below `needKbps` with `stalls` rising is the car's link (weak LTE). The app steps down one quality level when the link stays slower than 1.25x the stream and, at the measured drain rate, the buffer would run out within 90 s, for two 15 s windows in a row (toast "Slow connection"; the switch is gapless: the old quality plays out its buffer while the new one loads). On the server, `ss -tin` on the Caddy socket shows the car's RTT and retransmits. |
| Stutter at 1080p | Pick 720p; 60 fps and 1080p formats cost much more to decode in the car. |
| Disk filling up | The media cache is pruned to `TV_CACHE_GB` (default 6) every 30 min, in `TV_STATE_DIR/media`. |
| UI looks broken in the car but fine on the server | Usually stale JS/CSS from the Cloudflare edge cache. `index.html` is `no-store` and asset URLs carry `?v=<hash>`; keep that when adding assets. |
| Icons show as boxes | The Tesla browser lacks many Unicode symbol glyphs. Use inline SVG, never emoji or symbol characters. |

## Access / network

| Symptom | Check / fix |
|---|---|
| `{"error":"Cloudflare Access login required"}` | The request reached the server without a valid Access JWT. Check that the app's AUD tag matches `TV_ACCESS_AUD` and the team domain matches `TV_ACCESS_TEAM`. The log shows `access verify error` details. |
| Intermittent 502 from the UI hostname | cloudflared dials `localhost` as `[::1]` first; the server listens on both. Check nothing else holds port 8090. |
| `wg-quick` segfaults in the LXC | See [networking.md](networking.md), use the bash drop-in. |
| `caddy validate` fails on `encode` | Use a named matcher (`@compressible not path ...`). The `match` sub-block is for response matchers only. |

## Sign-in page

| Symptom | Check / fix |
|---|---|
| Black canvas, toolbar works | `/ws/video` not connecting. Look for `video viewer connected` in the log, and make sure Caddy isn't compressing `/ws/*`. |
| Video at ~3 fps | ffmpeg timestamp mismatch between x11grab and pulse. `stream.js` regenerates PTS (`setpts`/`asetpts`); don't remove those filters. |
| Silent | `pactl list short sink-inputs` (as `parkplay`, `PULSE_SERVER=unix:/run/parkplay/pulse/native`) should list `chrome`. |
| Choppy | Run `tools/measure.sh`; the kiosk should drop <15% of frames. Keep `TV_GPU_MODE=off` (software compositor); SwiftShader GL dropped ~60% on 6 vCPU. |
| Page cut off / taps land in the wrong place | `--window-size` is in DIPs; `session.sh` divides the screen size by `TV_SCALE`. Check `xwininfo -root -tree`. |
| Car keyboard doesn't open | Tap the local type bar's field itself; the keyboard only opens for a real local `<input>`. |

## Useful commands (on the host)

```bash
systemctl status parkplay-session parkplay-web cloudflared-parkplay caddy
journalctl -u parkplay-web -f
curl -s localhost:8090/healthz; curl -s localhost:8091/healthz
du -sh /var/lib/parkplay/media
# what the kiosk shows right now
sudo -u parkplay env DISPLAY=:99 ffmpeg -v error -y -f x11grab -video_size 1920x1200 -i :99 -frames:v 1 /tmp/screen.png
sudo ls /var/lib/parkplay/probe/
```
