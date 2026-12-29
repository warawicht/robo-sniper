#!/usr/bin/env node
// Level + voice checker for Robo-Sniper — zero dependencies.
//
//   node tools/verify-levels.mjs
//
// Loads the real level data and rule functions straight out of index.html (no
// copy of the game logic) and checks every built-in level for:
//   1. schema sanity (cells inside the grid, no overlaps, hint fields present, id + chapter)
//   2. the stored `solution` wins when replayed through executeSingleCommand
//   3. the stored solution is within par (hint 3/3 earns 3 stars)
//   4. an independent BFS finds a win within par (3 stars are reachable at all)
//   5. the in-page solver (used when a level has no stored solution) agrees with the BFS
// then the progression tables (chapter ids, rank ladder, skins), the lines the game composes at
// run time (tap-to-hear, HUD, the lesson, the read-aloud solution), what the voice actually reads
// (no symbol left in a sentence, every line short enough), then the recorded voice pack:
//   6. every line the game can say has a clip whose text still matches the game
// Exit code 1 when anything fails.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { collectVoiceLines, makeExtractor, readGameLines, root } from './extract-game.mjs';

const lines = readGameLines();
const { extractConst, extractFunction } = makeExtractor(lines);

// In source order: the progression tables read their names out of LINES.
const CONSTS = ['GRID_SIZE', 'BUILTIN_LEVELS', 'COMMANDS', 'MOVE_CMDS', 'CMD_LABELS', 'BEAM_STEP_MS', 'SOLVER_NODE_LIMIT',
  'LINES', 'CHAPTERS', 'MAX_STARS', 'RANKS', 'SKINS', 'TAP_LINES', 'HUD_LINES'];
const FUNCTIONS = [
  'checkLineOfSight', 'buildInitialState', 'executeSingleCommand', 'bugMsg', 'bugVoice', 'numKey',
  'cloneState', 'stateKey', 'beginSilentSim', 'endSilentSim',
  'solveFrom', 'solveLevel', 'getSolution', 'traceSolution', 'describeSolution', 'solutionVoice', 'toSpeechText',
];

const noop = () => {};
const sandbox = {
  console,
  appMode: 'PLAY',
  activeLevelIdx: 0,
  sniperState: null,
  beamCells: [],
  explosionCells: [],
  isSimulating: false,
  solutionCache: new Map(),
  sfx: { click: noop, step: noop, loot: noop, boom: noop, snipe: noop, win: noop, bug: noop, rewind: noop, fanfare: noop },
  setRadio: noop,
};
const source = [...CONSTS.map(extractConst), ...FUNCTIONS.map(extractFunction)].join('\n');
const api = vm.runInNewContext(`${source}\n;({ ${[...CONSTS, ...FUNCTIONS].join(', ')} })`, sandbox);

const { BUILTIN_LEVELS, GRID_SIZE, COMMANDS, LINES, CHAPTERS, MAX_STARS, RANKS, SKINS, TAP_LINES, HUD_LINES } = api;
const ITEM_TYPES = new Set(['GUN', 'AMMO', 'BOMB', 'BRICK', 'STEEL', 'LASER']);
const isCell = p => Boolean(p) && Number.isInteger(p.r) && Number.isInteger(p.c) &&
  p.r >= 0 && p.r < GRID_SIZE && p.c >= 0 && p.c < GRID_SIZE;
const starsFor = (used, par) => (used <= par ? 3 : used <= par + 3 ? 2 : 1);
const useLevel = idx => {
  sandbox.appMode = 'PLAY';
  sandbox.activeLevelIdx = idx;
};

// Independent breadth-first search, written here on purpose so it double-checks
// the in-page solver. Runs the real executeSingleCommand for every transition.
function bfsShortestWin(cfg, idx) {
  useLevel(idx);
  const start = api.buildInitialState(cfg);
  const key = s => `${s.r},${s.c}|` + s.items.map(it => `${it.type}@${it.r},${it.c}`).sort().join('|');
  const seen = new Set([key(start)]);
  let frontier = [start];
  let depth = 0;
  while (frontier.length) {
    depth++;
    const next = [];
    for (const state of frontier) {
      for (const cmd of COMMANDS) {
        sandbox.sniperState = structuredClone(state);
        const res = api.executeSingleCommand(cmd, depth);
        if (!res.ok) continue;
        if (res.done) return depth;
        const k = key(sandbox.sniperState);
        if (seen.has(k)) continue;
        seen.add(k);
        next.push(structuredClone(sandbox.sniperState));
      }
    }
    frontier = next;
  }
  return null;
}

let failed = 0;
const fail = (label, problems) => {
  failed++;
  console.error(`❌ ${label}`);
  problems.forEach(p => console.error(`     - ${p}`));
};

BUILTIN_LEVELS.forEach((cfg, idx) => {
  const problems = [];
  const label = `L${idx + 1} ${typeof cfg.name === 'string' ? cfg.name : '(no name)'}`;

  // 1. schema
  if (typeof cfg.name !== 'string' || !cfg.name.trim()) problems.push('name is missing');
  if (typeof cfg.id !== 'string' || !/^l\d+$/.test(cfg.id)) {
    problems.push('id must be a string like "l1" (stars are saved under it: never change or reuse one)');
  }
  if (!Number.isInteger(cfg.chapter) || !CHAPTERS.some(c => c.n === cfg.chapter)) {
    problems.push(`chapter must be the number of one of CHAPTERS (${CHAPTERS.map(c => c.n).join(', ')})`);
  }
  if (!(Number.isInteger(cfg.par) && cfg.par >= 1)) problems.push('par must be an integer >= 1');
  if (!isCell(cfg.start)) problems.push('start is outside the grid');
  if (!isCell(cfg.boss)) problems.push('boss is outside the grid');
  if (isCell(cfg.start) && isCell(cfg.boss) && cfg.start.r === cfg.boss.r && cfg.start.c === cfg.boss.c) {
    problems.push('start and boss share a cell');
  }
  if (typeof cfg.briefing !== 'string' || !cfg.briefing.trim()) problems.push('briefing is missing');
  if (typeof cfg.nudge !== 'string' || !cfg.nudge.trim()) problems.push('nudge (hint 1/3 text) is missing');

  const occupied = new Map();
  const claim = (r, c, what) => {
    const k = `${r},${c}`;
    if (occupied.has(k)) problems.push(`${what} overlaps ${occupied.get(k)} at (${r},${c})`);
    else occupied.set(k, what);
  };
  if (isCell(cfg.start)) claim(cfg.start.r, cfg.start.c, 'start');
  if (isCell(cfg.boss)) claim(cfg.boss.r, cfg.boss.c, 'boss');
  if (!Array.isArray(cfg.items)) problems.push('items must be an array');
  else cfg.items.forEach((it, j) => {
    if (!isCell(it) || !ITEM_TYPES.has(it.type)) {
      problems.push(`items[${j}] is not a {r, c, type} cell inside the grid`);
      return;
    }
    claim(it.r, it.c, `items[${j}] ${it.type}`);
  });

  if (!Array.isArray(cfg.solution) || cfg.solution.length === 0) problems.push('solution is missing');
  else {
    cfg.solution.forEach((cmd, j) => {
      if (!COMMANDS.includes(cmd)) problems.push(`solution[${j}] "${cmd}" is not a command`);
    });
    if (cfg.solution[cfg.solution.length - 1] !== 'SNIPE') {
      problems.push('solution must end with SNIPE (anything after it still counts against par)');
    }
  }
  if (problems.length) return fail(label, problems);

  // 2 + 3. stored solution replays to a win, within par
  useLevel(idx);
  const trace = api.traceSolution(cfg, cfg.solution);
  if (!trace.ok) problems.push('stored solution hits a command error when replayed');
  else if (!trace.done) problems.push('stored solution does not defeat the boss');
  const used = cfg.solution.length;
  if (used > cfg.par) {
    problems.push(`stored solution uses ${used} commands > par ${cfg.par} (hint 3/3 would not earn 3 stars)`);
  }

  // 4. 3 stars must be reachable
  const shortest = bfsShortestWin(cfg, idx);
  if (shortest === null) problems.push('no winning command sequence exists (level cannot be beaten)');
  else if (shortest > cfg.par) {
    problems.push(`shortest win is ${shortest} commands > par ${cfg.par}: 3 stars unreachable, best is ${starsFor(shortest, cfg.par)} star(s)`);
  }

  // 5. in-page solver agrees with the independent BFS
  useLevel(idx);
  const solved = api.solveLevel(cfg);
  const solverLen = solved ? solved.length : null;
  if (solverLen !== shortest) {
    problems.push(`in-page solver returned ${solverLen === null ? 'null' : solverLen} commands, BFS says ${shortest === null ? 'none' : shortest}`);
  }
  if (api.getSolution(cfg) !== cfg.solution) problems.push('getSolution() does not return the stored solution');

  if (problems.length) return fail(label, problems);
  const stars = starsFor(used, cfg.par);
  console.log(`✅ ${label} — par ${cfg.par} · solution ${used} (${'★'.repeat(stars)}) · shortest ${shortest} · solver ${solverLen}`);
});

// Progression tables: the ids stars hang on, the chapters on the map, the rank ladder and its skins.
{
  const problems = [];
  const ids = BUILTIN_LEVELS.map(lvl => lvl.id);
  const dupId = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dupId !== undefined) problems.push(`id "${dupId}" is used by more than one level`);
  const chapters = BUILTIN_LEVELS.map(lvl => lvl.chapter);
  CHAPTERS.forEach(c => {
    if (!chapters.includes(c.n)) problems.push(`chapter ${c.n} (${c.name}) has no level`);
    if (LINES[`chapter_${c.n}`] !== c.name) problems.push(`CHAPTERS ${c.n} name "${c.name}" does not match LINES.chapter_${c.n}`);
  });
  chapters.forEach((ch, i) => {
    if (i > 0 && ch < chapters[i - 1]) problems.push(`${ids[i]} (chapter ${ch}) comes after a level of chapter ${chapters[i - 1]}: a chapter's levels must sit together, in order`);
  });
  if (MAX_STARS !== BUILTIN_LEVELS.length * 3) problems.push(`MAX_STARS ${MAX_STARS} is not 3 × ${BUILTIN_LEVELS.length} levels`);
  RANKS.forEach((r, i) => {
    if (i === 0 ? r.at !== 0 : !(r.at > RANKS[i - 1].at)) problems.push(`rank ${i + 1} ("${r.name}", ${r.at} stars) must start at 0 and then climb`);
    if (r.at > MAX_STARS) problems.push(`rank ${i + 1} ("${r.name}") needs ${r.at} stars, more than the campaign has (${MAX_STARS})`);
    if (LINES[`rank_${i + 1}`] !== r.name) problems.push(`rank ${i + 1} name "${r.name}" does not match LINES.rank_${i + 1}`);
    if (!SKINS.some(s => s.rank === i)) problems.push(`rank ${i + 1} ("${r.name}") opens no skin: every rank must open exactly one`);
  });
  const skinIds = SKINS.map(s => s.id);
  SKINS.forEach(s => {
    if (skinIds.filter(id => id === s.id).length > 1) problems.push(`skin id "${s.id}" is used twice`);
    if (!RANKS[s.rank]) problems.push(`skin "${s.id}" opens at rank ${s.rank}, which does not exist`);
    if (LINES[`skin_${s.id}`] !== s.name) problems.push(`skin "${s.id}" name "${s.name}" does not match LINES.skin_${s.id}`);
    if (!s.emoji || !s.color) problems.push(`skin "${s.id}" needs an emoji and a colour`);
  });
  if (problems.length) fail('progression tables', problems);
  else {
    const ladder = RANKS.map(r => `${r.at}⭐ ${r.name} → ${SKINS.find(s => s.rank === RANKS.indexOf(r)).emoji}`).join(' · ');
    console.log(`✅ progression — ${CHAPTERS.length} chapters (${chapters.filter((ch, i) => chapters.indexOf(ch) === i).map(ch => chapters.filter(c => c === ch).length).join('+')} levels), ids ${ids.join(',')} unique, ${MAX_STARS} stars max`);
    console.log(`   ${ladder}`);
  }
}

// Lines the game looks up by a computed key. A miss is silent in the game (the radio just says
// nothing), so it is checked here: the tables must point at real LINES, every `LINES.x` written
// in the code must exist, and the lesson's own four lines must be there.
{
  const problems = [];
  const leaves = Object.values(TAP_LINES).concat(Object.values(HUD_LINES).flatMap(Object.values));
  leaves.forEach(key => {
    if (typeof key !== 'string' || typeof LINES[key] !== 'string') problems.push(`"${key}" is not a key of LINES`);
  });
  ['GUN', 'AMMO', 'BOMB', 'BRICK', 'STEEL', 'LASER'].forEach(type => {
    if (!TAP_LINES[type]) problems.push(`TAP_LINES has no entry for item type ${type}: a tap on it would say nothing`);
  });
  ['sniper', 'boss', 'empty'].forEach(thing => {
    if (!TAP_LINES[thing]) problems.push(`TAP_LINES has no entry for "${thing}"`);
  });
  [['gun', ['ok', 'none']], ['ammo', ['some', 'none']], ['bomb', ['some', 'none']], ['los', ['none', 'wall', 'ok', 'done']]]
    .forEach(([kind, states]) => states.forEach(state => {
      if (!HUD_LINES[kind] || !HUD_LINES[kind][state]) problems.push(`HUD_LINES.${kind}.${state} is missing`);
    }));
  SKINS.forEach(s => {
    if (typeof LINES[`skin_${s.id}`] !== 'string') problems.push(`LINES.skin_${s.id} is missing (the robot's card names its skin)`);
  });
  ['ob_1', 'ob_2', 'ob_3', 'ob_fix'].forEach(key => {
    if (typeof LINES[key] !== 'string') problems.push(`LINES.${key} is missing (the first-time lesson)`);
  });
  const referenced = new Set();
  lines.forEach(text => {
    for (const m of text.matchAll(/\bLINES\.([A-Za-z_]\w*)/g)) referenced.add(m[1]);
  });
  referenced.forEach(key => {
    if (typeof LINES[key] !== 'string') problems.push(`the code reads LINES.${key}, which does not exist`);
  });
  // The lesson walks level 1 through its own stored solution, one command at a time.
  const first = BUILTIN_LEVELS[0];
  if (first.id !== 'l1' || !Array.isArray(first.solution) || first.solution.length < 2) {
    problems.push('level 1 must be "l1" with a stored solution of at least 2 commands: the first-time lesson follows it');
  }
  if (problems.length) fail('spoken keys', problems);
  else console.log(`✅ spoken keys — ${leaves.length} table keys + ${referenced.size} LINES.x references all exist, lesson follows l1 (${first.solution.join(' ')})`);
}

// What the voice actually reads. The recorded voice skips emoji, arrows and shapes, so a symbol
// that stood for a word leaves a hole in the sentence ("เดินเก็บ และ ก่อน"). Checked on what is
// sent to the voice (toSpeechText): no arrow, shape, emoji, "->" or "+"; an emoji that stands for
// a thing sits at the start of its line or next to its word; and no line is longer than a young
// player can hold in one go. Covers LINES and every briefing/nudge written in the file (the
// levels, the Studio draft, the default of a level made in the Studio).
{
  const SYMBOL = /->|\+|[\u2190-\u21FF\u25A0-\u25FF\u2300-\u23FF\u2600-\u27BF\u2B00-\u2BFF\u{1F000}-\u{1FAFF}]/u;
  const MAX_SPEECH = 85;
  // The emoji that stand for a thing on the board, and the words the radio says for them.
  const NAME_EMOJI = { '🔫': ['ปืน'], '🟨': ['กระสุน'], '💣': ['ระเบิด'], '🎯': ['เป้า', 'ยิง'], '🧱': ['อิฐ', 'กำแพง'], '🪨': ['เหล็ก', 'กำแพง'], '🚨': ['เรดาร์', 'แดง'], '👾': ['บอส', 'โดรน'] };
  const EMOJI = /\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*/gu;
  const problems = [];
  const check = (where, text) => {
    const speech = api.toSpeechText(text);
    if (!speech) { problems.push(`${where}: nothing left to read aloud`); return; }
    if (SYMBOL.test(speech)) problems.push(`${where}: the voice would skip a symbol that still stands for a word: "${speech}"`);
    EMOJI.lastIndex = 0;
    let m;
    while ((m = EMOJI.exec(text))) {
      const words = NAME_EMOJI[String.fromCodePoint(m[0].codePointAt(0))];
      if (!words || text.slice(0, m.index).trim() === '') continue;      // decoration, or the icon that opens the line
      const before = (text.slice(0, m.index).match(/[\u0E00-\u0E7F]+\s*$/) || [''])[0].trim();
      const after = (text.slice(m.index + m[0].length).match(/^\s*[\u0E00-\u0E7F]+/) || [''])[0].trim();
      if (!words.some(w => before.endsWith(w) || after.startsWith(w))) {
        problems.push(`${where}: "${m[0]}" stands for a thing but its word (${words.join('/')}) is not next to it: "${text}"`);
      }
    }
    if (speech.length > MAX_SPEECH) problems.push(`${where}: speaks in ${speech.length} characters, more than ${MAX_SPEECH}: "${speech}"`);
  };
  Object.entries(LINES).forEach(([key, text]) => check(`LINES.${key}`, text));
  BUILTIN_LEVELS.forEach(cfg => { check(`${cfg.id} briefing`, cfg.briefing); check(`${cfg.id} nudge`, cfg.nudge); });
  // The briefing/nudge a new level starts from, written as literals outside BUILTIN_LEVELS.
  const levelTexts = new Set(BUILTIN_LEVELS.flatMap(cfg => [cfg.briefing, cfg.nudge]));
  lines.forEach((text, i) => {
    const m = text.match(/^\s*(briefing|nudge):\s*(["'])(.*?)\2\s*,?\s*$/);
    if (m && !levelTexts.has(m[3])) check(`line ${i + 1} ${m[1]}`, m[3]);
  });
  if (problems.length) fail('what the voice reads', problems);
  else console.log(`✅ what the voice reads — ${Object.keys(LINES).length} lines + ${BUILTIN_LEVELS.length * 2} level texts: no symbol left in a sentence, every thing-emoji next to its word, all within ${MAX_SPEECH} characters`);
}

// 6. voice pack: every speakable line recorded, and still saying the same thing
const packPath = join(root, 'voice-pack.js');
const expected = collectVoiceLines(lines);
const packSandbox = { window: {} };
if (existsSync(packPath)) vm.runInNewContext(readFileSync(packPath, 'utf8'), packSandbox);
const pack = packSandbox.window.ROBO_VOICE_PACK || null;
if (!pack) {
  fail('voice pack', ['voice-pack.js is missing - run: node tools/gen-voice.mjs']);
} else {
  const problems = [];
  Object.entries(expected).forEach(([key, { text }]) => {
    const clip = pack.lines[key];
    if (!clip || !clip.startsWith('data:audio/')) problems.push(`no clip for "${key}" - run: node tools/gen-voice.mjs`);
    else if (pack.texts[key] !== text) problems.push(`clip "${key}" is stale: recorded "${pack.texts[key]}", game now says "${text}"`);
  });
  Object.keys(pack.lines).forEach(key => {
    if (!(key in expected)) problems.push(`clip "${key}" is no longer used by the game - run: node tools/gen-voice.mjs`);
  });
  // Keys the game composes at run time must each name a recorded clip (hint 3/3 reads the solution aloud).
  const composed = new Set(['v_up', 'v_down', 'v_left', 'v_right', 'v_BREACH', 'v_SNIPE', 'then']);
  BUILTIN_LEVELS.forEach(cfg => api.solutionVoice(cfg.solution).forEach(key => composed.add(key)));
  SKINS.forEach(s => composed.add(`skin_${s.id}`));
  Object.values(TAP_LINES).forEach(key => composed.add(key));
  Object.values(HUD_LINES).forEach(group => Object.values(group).forEach(key => composed.add(key)));
  for (let n = 0; n <= 40; n++) composed.add(`n${n}`);
  composed.forEach(key => {
    if (!pack.lines[key]) problems.push(`no clip for "${key}", which the game asks for by a computed key`);
  });
  if (problems.length) fail('voice pack', problems);
  else {
    const kb = Math.round(readFileSync(packPath).length / 1024);
    console.log(`✅ voice pack — ${Object.keys(expected).length} clips (${LINES && Object.keys(LINES).length} lines + ${BUILTIN_LEVELS.length * 2} level texts + 41 numbers), ${kb} KB, every clip matches the game text`);
  }
}

if (failed) {
  console.error(`\n${failed} check group(s) FAILED`);
  process.exit(1);
}
console.log(`\nAll ${BUILTIN_LEVELS.length} levels OK — every hint path wins within par, 3 stars reachable, solver matches BFS. Voice pack in sync.`);
