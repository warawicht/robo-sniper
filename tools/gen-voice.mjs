#!/usr/bin/env node
// Records every radio line of Robo-Sniper into voice-pack.js (Thai, AAC clips as
// base64 data URLs), so the radio voice sounds the same on every device and does
// not depend on the iPad having a Thai text-to-speech voice.
//
//   node tools/gen-voice.mjs            record what changed, keep the rest cached
//   ROBO_VOICE=Kanya ROBO_RATE=190 ...  pick another macOS voice / speaking rate
//
// macOS only: uses the built-in `say` and `afconvert`. No npm dependencies.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectVoiceLines, readGameLines, root } from './extract-game.mjs';

const VOICE = process.env.ROBO_VOICE || 'Kanya';
const RATE = process.env.ROBO_RATE || '185';
const CACHE_DIR = join(root, 'tools', '.voice-cache');
const OUT_FILE = join(root, 'voice-pack.js');

function assertVoiceExists() {
  const voices = execFileSync('say', ['-v', '?'], { encoding: 'utf8' });
  if (!voices.split('\n').some(line => line.startsWith(`${VOICE}`))) {
    const thai = voices.split('\n').filter(line => /th[_-]TH/i.test(line)).map(line => line.trim());
    console.error(`macOS voice "${VOICE}" not found.`);
    console.error(thai.length ? `Thai voices available: ${thai.join(' | ')}\nRun again with ROBO_VOICE=<name>.`
      : 'No Thai voice installed: System Settings > Accessibility > Spoken Content > System Voice > Manage Voices > Thai.');
    process.exit(1);
  }
}

// Records one line with `say`, converts to small mono AAC, returns the bytes.
function record(speech, cacheFile) {
  if (existsSync(cacheFile)) return { bytes: readFileSync(cacheFile), cached: true };
  const aiff = `${cacheFile}.aiff`;
  execFileSync('say', ['-v', VOICE, '-r', RATE, '-o', aiff, speech]);
  execFileSync('afconvert', ['-f', 'm4af', '-d', 'aac', '-b', '32000', aiff, cacheFile]);
  rmSync(aiff);
  return { bytes: readFileSync(cacheFile), cached: false };
}

assertVoiceExists();
mkdirSync(CACHE_DIR, { recursive: true });

const lines = collectVoiceLines(readGameLines());
const pack = { voice: VOICE, generated: new Date().toISOString().slice(0, 10), lines: {}, texts: {} };
let recorded = 0;
let totalBytes = 0;

for (const [key, { text, speech }] of Object.entries(lines)) {
  const hash = createHash('sha1').update(`${VOICE}|${RATE}|${speech}`).digest('hex').slice(0, 16);
  const { bytes, cached } = record(speech, join(CACHE_DIR, `${hash}.m4a`));
  if (!cached) recorded++;
  totalBytes += bytes.length;
  pack.lines[key] = `data:audio/mp4;base64,${bytes.toString('base64')}`;
  pack.texts[key] = text;
}

const banner = [
  '// voice-pack.js - GENERATED FILE, do not edit.',
  '// Recorded Thai radio lines for Robo-Sniper. Regenerate with: node tools/gen-voice.mjs',
];
writeFileSync(OUT_FILE, `${banner.join('\n')}\nwindow.ROBO_VOICE_PACK = ${JSON.stringify(pack)};\nwindow.__onRoboVoicePack && window.__onRoboVoicePack();\n`);

const kb = n => `${Math.round(n / 1024)} KB`;
console.log(`voice-pack.js: ${Object.keys(pack.lines).length} clips, ${kb(statSync(OUT_FILE).size)} (${kb(totalBytes)} audio, voice "${VOICE}" @ ${RATE} wpm)`);
console.log(`${recorded} newly recorded, ${Object.keys(pack.lines).length - recorded} from cache`);
