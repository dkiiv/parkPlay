#!/usr/bin/env node
// Offline test of YT.markWatched (watch-history reporting). No network, no YouTube account: a fake
// yt-dlp records the arguments and answers like the real one ("Marking fully watched").
//   node tools/watched-test.js
// Exit 1 on any FAIL.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { YT } = require(path.join(__dirname, '..', 'server', 'src', 'yt.js'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watched-test-'));
const logFile = path.join(dir, 'calls.log');
const failFlag = path.join(dir, 'fail');
const fake = path.join(dir, 'fake-yt-dlp');
fs.writeFileSync(fake, `#!/bin/sh
echo "$@" >> ${JSON.stringify(logFile)}
if [ -e ${JSON.stringify(failFlag)} ]; then echo "ERROR: fake failure" >&2; exit 3; fi
for a in "$@"; do
  if [ "$a" = "--mark-watched" ]; then
    echo "[youtube] fake: Marking watched"
    echo "[youtube] fake: Marking fully watched"
    exit 0
  fi
done
echo "ERROR: not a mark-watched call" >&2
exit 2
`, { mode: 0o755 });

const JAR_HEADER = '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSAPISID\tfake-sapisid\n';
const makeState = (name) => {
  const d = path.join(dir, name);
  fs.mkdirSync(d);
  return d;
};
const calls = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []);
const results = [];
const check = (name, ok, detail) => { results.push([name, !!ok]); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`); };
const ID = 'dQw4w9WgXcQ';

(async () => {
  // 1) bad ids never reach yt-dlp
  const state = makeState('state');
  const cookieFile = path.join(state, 'cookies.txt');
  fs.writeFileSync(cookieFile, JAR_HEADER, { mode: 0o600 });
  const yt = new YT({ ytdlp: fake, stateDir: state, log: () => {} });
  let e1 = null;
  try { await yt.markWatched('not-an-id'); } catch (e) { e1 = e; }
  check('rejects a bad video id', e1 && /bad id/.test(e1.message), e1 && e1.message);

  // 2) signed out: no cookie jar, no report attempted
  const ytOut = new YT({ ytdlp: fake, stateDir: makeState('empty'), log: () => {} });
  let e2 = null;
  try { await ytOut.markWatched(ID); } catch (e) { e2 = e; }
  check('signed out -> signedOut error, yt-dlp not run', e2 && e2.signedOut === true && calls().length === 0, e2 && e2.message);

  // 3) a report runs yt-dlp --mark-watched against a private copy of the cookie jar
  const r = await yt.markWatched(ID);
  const line = calls()[0] || '';
  const m = /--cookies (\S+)/.exec(line);
  const jar = m ? m[1] : '';
  check('marks watched through yt-dlp', r.ok === true && /--mark-watched/.test(line) && /--simulate/.test(line)
    && /--ignore-no-formats-error/.test(line) && line.includes(`watch?v=${ID}`), line.slice(0, 160));
  check('uses a private cookie jar copy, deleted afterwards', !!jar && path.dirname(jar) === state && jar !== cookieFile
    && !fs.existsSync(jar) && fs.readFileSync(cookieFile, 'utf8') === JAR_HEADER, jar);
  check('one yt-dlp call for one report', calls().length === 1, `${calls().length} calls`);

  // 4) the same video is not reported twice
  const r2 = await yt.markWatched(ID);
  check('dedupe: second report skipped', r2.skipped === 'recent' && calls().length === 1, JSON.stringify(r2));

  // 5) a failed report is an error and is not remembered, so a later tap/play can retry
  fs.writeFileSync(failFlag, '1');
  let e3 = null;
  try { await yt.markWatched('aaaaaaaaaaa'); } catch (e) { e3 = e; }
  check('yt-dlp failure -> error', e3 && /mark-watched: /.test(e3.message), e3 && e3.message);
  fs.unlinkSync(failFlag);
  const r3 = await yt.markWatched('aaaaaaaaaaa');
  check('failure not cached: retry succeeds', r3.ok === true && calls().filter((l) => l.includes('aaaaaaaaaaa')).length === 2, `calls ${calls().length}`);

  // 6) sign-out forgets the dedupe map (the next sign-in may be another account)
  await yt.signOut();
  fs.writeFileSync(cookieFile, JAR_HEADER, { mode: 0o600 });
  const n0 = calls().length;
  const r4 = await yt.markWatched(ID);
  check('sign-out clears dedupe', r4.ok === true && calls().length === n0 + 1, `${n0} -> ${calls().length} calls`);

  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
  const failed = results.filter((x) => !x[1]).map((x) => x[0]);
  console.log(failed.length ? `RESULT: FAIL (${failed.join(', ')})` : `RESULT: PASS (${results.length} checks)`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
