import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

const DEFAULT_SOURCE_URL =
  'https://raw.githubusercontent.com/smogon/pokemon-showdown/refs/heads/master/data';
const SOURCE_DIR = process.env.DEX_SOURCE_DIR || DEFAULT_SOURCE_URL;
const OUT_DIR = process.env.DEX_OUT_DIR || 'data';

const FILES = [
  { file: 'pokedex.ts', exportName: 'Pokedex', outName: 'pokedex-main.json', mode: 'full' },
  { file: 'learnsets.ts', exportName: 'Learnsets', outName: 'learnsets-main.json', mode: 'full' },
  { file: 'abilities.ts', exportName: 'Abilities', outName: 'abilities-main.json', mode: 'idName' },
  { file: 'items.ts', exportName: 'Items', outName: 'items-main.json', mode: 'idName' },
  { file: 'formats-data.ts', exportName: 'FormatsData', outName: 'formats-data-main.json', mode: 'full' },
  { file: 'moves.ts', exportName: 'Moves', outName: 'moves-main.json', mode: 'basicMoves' },
];

function toNormId(val) {
  return String(val || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

async function readSourceFile(fileName) {
  if (/^https?:\/\//i.test(SOURCE_DIR)) {
    const base = SOURCE_DIR.replace(/\/+$/, '');
    const url = `${base}/${fileName}`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
    }
    return await res.text();
  }
  return await fs.readFile(path.join(SOURCE_DIR, fileName), 'utf8');
}

function extractIdNameMap(rawText) {
  const result = {};
  const entryRegex = /^\t([a-z0-9]+):\s*\{[\s\S]*?\n\t\tname:\s*(["'])((?:\\.|(?!\2).)*)\2/gm;
  let match;
  while ((match = entryRegex.exec(rawText)) !== null) {
    const id = toNormId(match[1]);
    const rawName = match[3];
    if (!id) continue;
    const unescaped = rawName.replace(/\\(['"\\])/g, '$1');
    result[id] = { name: unescaped };
  }
  return result;
}

function extractBasicMovesMap(rawText) {
  const result = {};
  const lines = rawText.split(/\r?\n/);
  let curId = null;
  let braceDepth = 0;

  for (const line of lines) {
    if (curId === null) {
      const m = /^\t([a-z0-9]+):\s*\{(.*)$/.exec(line);
      if (m) {
        curId = toNormId(m[1]);
        result[curId] = {};
        const rest = m[2];
        const opens = (rest.match(/\{/g) || []).length;
        const closes = (rest.match(/\}/g) || []).length;
        braceDepth = 1 + opens - closes;
        if (braceDepth <= 0) {
          curId = null;
          braceDepth = 0;
        }
      }
      continue;
    }

    if (braceDepth === 1) {
      const strMatch = /^\t\t(name|category|isNonstandard):\s*(["'])((?:\\.|(?!\2).)*)\2/.exec(line);
      if (strMatch) {
        result[curId][strMatch[1]] = strMatch[3].replace(/\\(['"\\])/g, '$1');
      }

      const numMatch = /^\t\t(num|basePower|priority|pp|accuracy):\s*(-?\d+)/.exec(line);
      if (numMatch) {
        result[curId][numMatch[1]] = Number(numMatch[2]);
      }

      const flagMatch = /^\t\tflags:\s*\{([^}]*)\}/.exec(line);
      if (flagMatch) {
        const flags = {};
        const fRegex = /([a-zA-Z0-9_]+)\s*:\s*1/g;
        let fm;
        while ((fm = fRegex.exec(flagMatch[1])) !== null) {
          flags[fm[1]] = 1;
        }
        result[curId].flags = flags;
      }

      if (/^\t\tisZ:\s*true/.test(line)) result[curId].isZ = true;
      if (/^\t\tisMax:\s*(true|"[^"]+")/.test(line)) result[curId].isMax = true;
    }

    const opens = (line.match(/\{/g) || []).length;
    const closes = (line.match(/\}/g) || []).length;
    braceDepth += opens - closes;
    if (braceDepth <= 0) {
      curId = null;
      braceDepth = 0;
    }
  }

  return result;
}

function extractObjectLiteral(rawText, exportName) {
  const marker = `export const ${exportName}`;
  const startIdx = rawText.indexOf(marker);
  if (startIdx === -1) {
    throw new Error(`Could not find "${marker}"`);
  }

  const afterMarker = rawText.slice(startIdx + marker.length);
  let eqIdx = -1;
  for (let i = 0; i < afterMarker.length; i++) {
    const ch = afterMarker[i];
    const prev = i > 0 ? afterMarker[i - 1] : '';
    const next = i + 1 < afterMarker.length ? afterMarker[i + 1] : '';
    if (
      ch === '=' &&
      next !== '=' &&
      next !== '>' &&
      prev !== '!' &&
      prev !== '=' &&
      prev !== '<' &&
      prev !== '>'
    ) {
      eqIdx = i;
      break;
    }
  }

  if (eqIdx === -1) {
    throw new Error(`Could not find assignment "=" for "${exportName}"`);
  }

  let rhs = afterMarker.slice(eqIdx + 1).trim();
  if (rhs.endsWith(';')) {
    rhs = rhs.slice(0, -1).trim();
  }
  return rhs;
}

function stripTypeScriptSyntax(code) {
  let out = '';
  let i = 0;
  const n = code.length;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  const isIdentChar = (c) => Boolean(c) && /[A-Za-z0-9_$]/.test(c);

  while (i < n) {
    const ch = code[i];
    const nxt = i + 1 < n ? code[i + 1] : '';

    if (inLineComment) {
      out += ch;
      if (ch === '\n') inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === '*' && nxt === '/') {
        out += nxt;
        inBlockComment = false;
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += nxt;
        i += 2;
      } else {
        if (ch === "'") inSingle = false;
        i++;
      }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += nxt;
        i += 2;
      } else {
        if (ch === '"') inDouble = false;
        i++;
      }
      continue;
    }
    if (inBacktick) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += nxt;
        i += 2;
      } else {
        if (ch === '`') inBacktick = false;
        i++;
      }
      continue;
    }

    if (ch === '/' && nxt === '/') { out += '//'; inLineComment = true; i += 2; continue; }
    if (ch === '/' && nxt === '*') { out += '/*'; inBlockComment = true; i += 2; continue; }
    if (ch === "'") { out += ch; inSingle = true; i++; continue; }
    if (ch === '"') { out += ch; inDouble = true; i++; continue; }
    if (ch === '`') { out += ch; inBacktick = true; i++; continue; }

    let kwLen = 0;
    if (
      code.startsWith('satisfies', i) &&
      !isIdentChar(code[i - 1]) &&
      !isIdentChar(code[i + 9])
    ) {
      kwLen = 9;
    } else if (
      code.startsWith('as', i) &&
      !isIdentChar(code[i - 1]) &&
      !isIdentChar(code[i + 2])
    ) {
      kwLen = 2;
    }

    if (kwLen > 0) {
      let j = i + kwLen;
      while (j < n && (code[j] === ' ' || code[j] === '\t')) j++;

      let pDepth = 0;
      let aDepth = 0;
      let bDepth = 0;
      let cDepth = 0;

      while (j < n) {
        const c = code[j];
        const nc = j + 1 < n ? code[j + 1] : '';
        if (c === '(') pDepth++;
        else if (c === ')') {
          if (pDepth === 0) break;
          pDepth--;
        } else if (c === '<') aDepth++;
        else if (c === '>') {
          if (aDepth > 0) {
            aDepth--;
          } else if (j > 0 && code[j - 1] === '=') {
            // Arrow function `=>` inside type: keep scanning return type
          } else {
            break;
          }
        } else if (c === '[') bDepth++;
        else if (c === ']') {
          if (bDepth === 0) break;
          bDepth--;
        } else if (c === '{') cDepth++;
        else if (c === '}') {
          if (cDepth === 0) break;
          cDepth--;
        } else if (pDepth === 0 && aDepth === 0 && bDepth === 0 && cDepth === 0) {
          if (c === ',' || c === ';' || c === '\n' || c === '?') break;
          if (c === '&' && nc === '&') break;
          if (c === '|' && nc === '|') break;
        }
        j++;
      }
      i = j;
      continue;
    }

    out += ch;
    i++;
  }

  out = out.replace(/\)\s*:\s*[^{=\n;]+(?=\s*\{)/g, ')');
  out = out.replace(/\(([^()]*)\)/g, (_, inner) => {
    const cleanedInner = inner.replace(
      /(\b[A-Za-z_$][\w$]*)\??\s*:\s*[^,)=]+(?=[,)=])/g,
      '$1'
    );
    return `(${cleanedInner})`;
  });

  return out;
}

function evalTsObject(rawText, exportName) {
  const literal = stripTypeScriptSyntax(extractObjectLiteral(rawText, exportName));
  const sandbox = { result: null };
  vm.createContext(sandbox);
  vm.runInContext(`result = (${literal});`, sandbox, { timeout: 15000 });
  return sandbox.result;
}

function extractDirectMoves(entry, outSet) {
  if (!entry || typeof entry !== 'object') return;

  if (entry.learnset && typeof entry.learnset === 'object') {
    for (const [mv, methods] of Object.entries(entry.learnset)) {
      const mId = toNormId(mv);
      if (!mId) continue;
      if (!Array.isArray(methods) || methods.length > 0) {
        outSet.add(mId);
      }
    }
  }

  if (Array.isArray(entry.eventData)) {
    for (const ev of entry.eventData) {
      if (ev && Array.isArray(ev.moves)) {
        for (const mv of ev.moves) {
          const mId = toNormId(mv);
          if (mId) outSet.add(mId);
        }
      }
    }
  }

  if (Array.isArray(entry.encounters)) {
    for (const enc of entry.encounters) {
      if (enc && enc.move) {
        const mId = toNormId(enc.move);
        if (mId) outSet.add(mId);
      }
    }
  }
}

function buildInheritedLearnsets(learnsetsObj, pokedexObj) {
  const directMoves = {};
  for (const [rawId, entry] of Object.entries(learnsetsObj || {})) {
    const pid = toNormId(rawId);
    if (!pid) continue;
    const set = directMoves[pid] || new Set();
    extractDirectMoves(entry, set);
    directMoves[pid] = set;
  }

  const dexNorm = {};
  for (const [rawId, dex] of Object.entries(pokedexObj || {})) {
    const pid = toNormId(rawId);
    if (pid && dex && typeof dex === 'object') {
      dexNorm[pid] = dex;
    }
  }

  const prevoMap = new Map();
  for (const [pid, dex] of Object.entries(dexNorm)) {
    if (dex.prevo) {
      const prevId = toNormId(dex.prevo);
      if (prevId && prevId !== pid) prevoMap.set(pid, prevId);
    }
    if (Array.isArray(dex.evos)) {
      for (const rawEvo of dex.evos) {
        const evoId = toNormId(rawEvo);
        if (evoId && evoId !== pid && !prevoMap.has(evoId)) {
          prevoMap.set(evoId, pid);
        }
      }
    }
  }

  const allSpeciesIds = new Set([
    ...Object.keys(directMoves),
    ...Object.keys(dexNorm),
    ...prevoMap.keys(),
  ]);

  const inherited = {};
  for (const startId of allSpeciesIds) {
    const merged = new Set();
    const visited = new Set();
    const stack = [startId];

    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || visited.has(cur)) continue;
      visited.add(cur);

      if (directMoves[cur]) {
        for (const mId of directMoves[cur]) merged.add(mId);
      }

      const linkedPrevo = prevoMap.get(cur);
      if (linkedPrevo && !visited.has(linkedPrevo)) {
        stack.push(linkedPrevo);
      }

      const dex = dexNorm[cur];
      if (dex) {
        if (dex.prevo) {
          const prevId = toNormId(dex.prevo);
          if (prevId && !visited.has(prevId)) stack.push(prevId);
        }
        if (dex.baseSpecies) {
          const baseId = toNormId(dex.baseSpecies);
          if (baseId && baseId !== cur && !visited.has(baseId)) {
            stack.push(baseId);
            const basePrevo = prevoMap.get(baseId);
            if (basePrevo && !visited.has(basePrevo)) stack.push(basePrevo);
          }
        }
      }
    }

    inherited[startId] = Array.from(merged).sort();
  }

  return inherited;
}

async function run() {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const parsed = {};

  for (const item of FILES) {
    console.log(`Processing ${item.file}...`);
    const raw = await readSourceFile(item.file);
    let data;
    if (item.mode === 'idName') {
      data = extractIdNameMap(raw);
    } else if (item.mode === 'basicMoves') {
      data = extractBasicMovesMap(raw);
    } else {
      data = evalTsObject(raw, item.exportName);
    }
    parsed[item.exportName] = data;

    const outPath = path.join(OUT_DIR, item.outName);
    await fs.writeFile(outPath, JSON.stringify(data), 'utf8');
    console.log(`Wrote ${outPath}`);
  }

  const inherited = buildInheritedLearnsets(parsed.Learnsets, parsed.Pokedex);
  const inheritedPath = path.join(OUT_DIR, 'inherited-learnsets-main.json');
  await fs.writeFile(inheritedPath, JSON.stringify(inherited), 'utf8');
  console.log(`Wrote ${inheritedPath} (${Object.keys(inherited).length} species)`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
