// Shared reader for the game's source. The tools never copy game logic: they
// pull the real constants and functions out of index.html, so the checks and the
// generated voice pack always describe what the game actually runs.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

export const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export function readGameLines() {
  return readFileSync(join(root, 'index.html'), 'utf8').split('\n');
}

// Top-level statements of the game script are indented by exactly 4 spaces.
const TOP = '^ {4}';

export function makeExtractor(lines) {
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

  return { extractConst, extractFunction };
}

// Evaluates extracted source in an empty context and returns the named bindings.
// Only for code with no DOM or game-state dependencies.
export function evaluatePure(source, names, globals = {}) {
  return vm.runInNewContext(`${source}\n;({ ${names.join(', ')} })`, globals);
}

// 0 -> "ศูนย์", 11 -> "สิบเอ็ด", 21 -> "ยี่สิบเอ็ด", 40 -> "สี่สิบ"
const ONES = ['ศูนย์', 'หนึ่ง', 'สอง', 'สาม', 'สี่', 'ห้า', 'หก', 'เจ็ด', 'แปด', 'เก้า'];
export function thaiNumber(n) {
  if (!Number.isInteger(n) || n < 0 || n > 99) throw new RangeError(`thaiNumber supports 0-99, got ${n}`);
  if (n < 10) return ONES[n];
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  const tensWord = tens === 1 ? 'สิบ' : tens === 2 ? 'ยี่สิบ' : `${ONES[tens]}สิบ`;
  if (ones === 0) return tensWord;
  return tensWord + (ones === 1 ? 'เอ็ด' : ONES[ones]);
}

// Every line the game can say aloud: the LINES table, each built-in level's
// briefing + nudge, and the numbers 0-40 (queue length is capped at 26).
// Returns { key: { text, speech } } where `speech` is what gets recorded.
export function collectVoiceLines(lines) {
  const { extractConst, extractFunction } = makeExtractor(lines);
  const LINES = evaluatePure(extractConst('LINES'), ['LINES']).LINES;
  const BUILTIN_LEVELS = evaluatePure(extractConst('BUILTIN_LEVELS'), ['BUILTIN_LEVELS']).BUILTIN_LEVELS;
  const toSpeechText = evaluatePure(extractFunction('toSpeechText'), ['toSpeechText']).toSpeechText;

  const out = {};
  const add = (key, text) => {
    const speech = toSpeechText(text);
    if (!speech) throw new Error(`line "${key}" has nothing left to read aloud: ${text}`);
    out[key] = { text, speech };
  };
  Object.entries(LINES).forEach(([key, text]) => add(key, text));
  BUILTIN_LEVELS.forEach((level, i) => {
    add(`lv${i + 1}_brief`, level.briefing);
    add(`lv${i + 1}_nudge`, level.nudge);
  });
  for (let n = 0; n <= 40; n++) add(`n${n}`, thaiNumber(n));
  return out;
}
