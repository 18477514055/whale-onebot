#!/usr/bin/env node
// Operator CLI for the Douyin browser transport.
//
// This is the tool that produces the answer to "will our own relay get kicked offline?".
// It does not log in, does not solve a challenge, and does not write to any account. It
// attaches to a Chrome the operator started themselves and reports what it observes.
//
// Typical session:
//   1. chrome --remote-debugging-port=9222 --user-data-dir=<fixed> https://www.douyin.com
//   2. log in by hand in that window, and clear any CAPTCHA by hand
//   3. node src/platforms/douyin/browser/cli.mjs probe
//   4. node src/platforms/douyin/browser/cli.mjs watch --hours 8
//   5. read the timeline: how long was it continuously healthy, and what ended it

import { createCdp } from './cdp.mjs';
import { createPageFetch } from './page-fetch.mjs';
import { createSessionMonitor, sessionCookies } from './session.mjs';

const USAGE = `Douyin browser transport

  probe                      one sample: cookies, a real authenticated read, the verdict
  watch [--hours N] [--every SEC]
                             sample on an interval and print every transition
  read <path> [k=v ...]      one allowlisted read, printed as JSON

Options
  --port N                   devtools port (default 9222)
  --hours N                  how long to watch (default 1, max 72)
  --every SEC                sample interval (default 300, minimum 15)
  --json                     machine-readable output

This tool attaches to a Chrome you already started. It never launches a browser, never
logs in, and never clears a challenge.`;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i < 0) return fallback;
  const raw = process.argv[i + 1];
  if (raw === undefined) fail(`${name} needs a value`);
  return raw;
}

function int(name, fallback, min, max) {
  const raw = arg(name, undefined);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) fail(`${name} must be an integer ${min}..${max}`);
  return n;
}

const stamp = at => new Date(at).toISOString().replace('T', ' ').slice(0, 19);

async function main() {
  const command = process.argv[2];
  if (!command || command === '--help' || command === '-h') { console.log(USAGE); return; }
  const port = int('--port', 9222, 1, 65535);
  const json = process.argv.includes('--json');

  const cdp = createCdp({ port });
  try { await cdp.open(); }
  catch (err) {
    if (err.code === 'DY_DEVTOOLS_UNREACHABLE') {
      fail(`Cannot reach Chrome devtools on 127.0.0.1:${port}.\n`
        + 'Start Chrome yourself with a fixed profile first, for example:\n'
        + '  chrome --remote-debugging-port=9222 --user-data-dir=<a dedicated dir> https://www.douyin.com');
    }
    fail(`${err.code || 'ERROR'}: ${err.message}`);
  }

  const pageFetch = createPageFetch({ cdp });
  try {
    if (command === 'probe') {
      const monitor = createSessionMonitor({ cdp, pageFetch, intervalMs: 15000 });
      const sample = await monitor.sample();
      if (json) console.log(JSON.stringify(sample, null, 1));
      else {
        console.log(`time      ${stamp(sample.at)}`);
        console.log(`verdict   ${sample.verdict}`);
        console.log(`cookies   ${sample.cookie}${sample.cookies.length ? ` (${sample.cookies.join(', ')})` : ''}`);
        console.log(`read      ${sample.read}`);
        if (sample.expiring.length) console.log(`expiring  ${sample.expiring.map(e => `${e.name}:${e.state}${e.seconds ? `(${e.seconds}s)` : ''}`).join(', ')}`);
      }
      return;
    }

    if (command === 'watch') {
      const hours = int('--hours', 1, 1, 72);
      const every = int('--every', 300, 15, 86400);
      const monitor = createSessionMonitor({ cdp, pageFetch, intervalMs: every * 1000 });
      monitor.onChange((sample, previous) => {
        if (!json) console.log(`${stamp(sample.at)}  ${previous.verdict} -> ${sample.verdict}  (read=${sample.read}, cookie=${sample.cookie})`);
      });
      if (!json) console.log(`watching for ${hours}h, sampling every ${every}s. Ctrl-C to stop early.\n`);
      const deadline = Date.now() + hours * 3600 * 1000;
      const stop = () => { monitor.stop(); finish(monitor, json); };
      process.once('SIGINT', stop);
      while (Date.now() < deadline) {
        const sample = await monitor.sample();
        if (json) console.log(JSON.stringify(sample));
        else if (monitor.samples.length === 1) console.log(`${stamp(sample.at)}  ${sample.verdict}  (first sample)`);
        if (sample.verdict === 'logged_out' || sample.verdict === 'challenge') {
          if (!json) console.log('\nsession is not usable; stopping so the profile can be inspected by hand.');
          break;
        }
        await new Promise(r => setTimeout(r, every * 1000));
      }
      finish(monitor, json);
      return;
    }

    if (command === 'read') {
      const path = process.argv[3];
      const query = {};
      for (const pair of process.argv.slice(4)) {
        if (pair.startsWith('--')) break;
        const eq = pair.indexOf('=');
        if (eq < 1) fail(`expected key=value, got ${pair}`);
        const key = pair.slice(0, eq), value = pair.slice(eq + 1);
        query[key] = /^\d+$/.test(value) ? Number(value) : value;
      }
      const payload = await pageFetch.get(path, query);
      console.log(JSON.stringify(payload, null, 1));
      return;
    }

    fail(`unknown command: ${command}\n\n${USAGE}`);
  } catch (err) {
    if (err && err.verdict) fail(`NOT HEALTHY: ${err.verdict} (http ${err.status})`);
    fail(`${err && err.code ? err.code : 'ERROR'}: ${err && err.message}`);
  } finally {
    await cdp.close();
  }
}

function finish(monitor, json) {
  const timeline = monitor.timeline();
  const longest = monitor.longestHealthy();
  if (json) { console.log(JSON.stringify({ samples: monitor.samples.length, longestHealthyMs: longest, timeline }, null, 1)); return; }
  console.log(`\nsamples   ${monitor.samples.length}`);
  console.log(`longest continuous healthy   ${longest ? `${(longest / 60000).toFixed(1)} min` : 'none'}`);
  console.log('transitions');
  for (const row of timeline) console.log(`  ${stamp(row.at)}  ${row.previous ?? '(start)'} -> ${row.verdict}`);
}

main().catch(err => fail(err && err.stack ? err.stack : String(err)));
