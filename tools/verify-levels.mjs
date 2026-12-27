#!/usr/bin/env node
// Level checker for Robo-Sniper — zero dependencies.
//
//   node tools/verify-levels.mjs
//
// Loads the real level data and rule functions straight out of index.html (no
// copy of the game logic) and checks every built-in level for:
//   1. schema sanity (cells inside the grid, no overlaps, hint fields present)
//   2. the stored `solution` wins when replayed through executeSingleCommand
//   3. the stored solution is within par (hint 3/3 earns 3 stars)
//   4. an independent BFS finds a win within par (3 stars are reachable at all)
//   5. the in-page solver (used when a level has no stored solution) agrees with the BFS
// Exit code 1 when any level fails.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const lines = readFileSync(join(root, 'index.html'), 'utf8').split('\n');

// Top-level statements of the game script are indented by exactly 4 spaces.
const TOP = '^ {4}';

function lineIndex(re, what) {
  const i = lines.findIndex(l => re.test(l));
  if (i === -1) throw new Error(`cannot find ${what} in index.html`);
  return i;
}

// "function name(" through its top-level closing "    }"
function extractFunction(name) {
  const start = lineIndex(new RegExp(`${TOP}function ${name}\\(`), `function ${name}()`);
  const end = lines.findIndex((l, i) => i > start && /^ {4}\}\s*$/.test(l));
  if (end === -1) throw new Error(`cannot find the end of function ${name}()`);
  return lines.slice(start, end + 1).join('\n');
}

// "const name = ..." on one line, or through the top-level "    ];" / "    };"
function extractConst(name) {
  const start = lineIndex(new RegExp(`${TOP}const ${name} = `), `const ${name}`);
  const head = lines[start].trimEnd();
  const closer = head.endsWith('[') ? ']' : head.endsWith('{') ? '}' : null;
  if (!closer) return lines[start];
  const end = lines.findIndex((l, i) => i > start && new RegExp(`^ {4}\\${closer};\\s*$`).test(l));
  if (end === -1) throw new Error(`cannot find the end of const ${name}`);
  return lines.slice(start, end + 1).join('\n');
}

const CONSTS = ['GRID_SIZE', 'BUILTIN_LEVELS', 'COMMANDS', 'MOVE_CMDS', 'CMD_LABELS', 'BEAM_STEP_MS', 'SOLVER_NODE_LIMIT'];
const FUNCTIONS = [
  'checkLineOfSight', 'buildInitialState', 'executeSingleCommand',
  'cloneState', 'stateKey', 'beginSilentSim', 'endSilentSim',
  'solveFrom', 'solveLevel', 'getSolution', 'traceSolution', 'describeSolution',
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

const { BUILTIN_LEVELS, GRID_SIZE, COMMANDS } = api;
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
BUILTIN_LEVELS.forEach((cfg, idx) => {
  const problems = [];
  const label = `L${idx + 1} ${typeof cfg.name === 'string' ? cfg.name : '(no name)'}`;

  // 1. schema
  if (typeof cfg.name !== 'string' || !cfg.name.trim()) problems.push('name is missing');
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
  if (problems.length) {
    failed++;
    console.error(`❌ ${label}`);
    problems.forEach(p => console.error(`     - ${p}`));
    return;
  }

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

  if (problems.length) {
    failed++;
    console.error(`❌ ${label}`);
    problems.forEach(p => console.error(`     - ${p}`));
    return;
  }
  const stars = starsFor(used, cfg.par);
  console.log(`✅ ${label} — par ${cfg.par} · solution ${used} (${'★'.repeat(stars)}) · shortest ${shortest} · solver ${solverLen}`);
});

const total = BUILTIN_LEVELS.length;
if (failed) {
  console.error(`\n${failed}/${total} level(s) FAILED`);
  process.exit(1);
}
console.log(`\nAll ${total} levels OK — every hint path wins within par, 3 stars reachable, solver matches BFS.`);
