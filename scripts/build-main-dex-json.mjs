import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

const SOURCE_URL =
  process.env.DEX_SOURCE_DIR ||
  'https://raw.githubusercontent.com/smogon/pokemon-showdown/refs/heads/master/data';
const OUT_DIR = process.env.DEX_OUT_DIR || 'data';

const toId = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

async function fetchTs(file) {
  const res = await fetch(`${SOURCE_URL.replace(/\/+$/, '')}/${file}`);
  if (!res.ok) throw new Error(`${file} HTTP ${res.status}`);
  return res.text();
}

function parseIdNames(raw) {
  const out = {};
  const re = /^\t([a-z0-9]+):\s*\{[\s\S]*?\n\t\tname:\s*(["'])((?:\\.|(?!\2).)*)\2/gm;
  let m;
  while ((m = re.exec(raw)) !== null) {
    out[toId(m[1])] = { name: m[3].replace(/\\(['"\\])/g, '$1') };
  }
  return out;
}

function extractBalancedObject(src, startIdx) {
  let depth = 0;
  let inStr = false;
  let quote = '';
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = startIdx; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        inStr = false;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = true;
      quote = ch;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(startIdx, i + 1);
    }
  }
  throw new Error('Unbalanced object literal');
}

function stripTsFromCodeChunk(chunk) {
  return chunk
    .replace(/\s+satisfies\s+[A-Za-z0-9_$.<>[\]]+/g, '')
    .replace(/\s+as\s+(?:const\b|[A-Za-z0-9_$.<>[\]|&\s]+?)(?=[,;)\]}\n])/g, '')
    .replace(
      /(\b(?:const|let|var)\s+[A-Za-z0-9_$]+)\s*:\s*[^=;\n]+(?==)/g,
      '$1'
    )
    .replace(
      /([(,]\s*[A-Za-z0-9_$]+)\??\s*:\s*[^,)=]+(?=[,)])/g,
      '$1'
    )
    .replace(/\)\s*:\s*[A-Za-z0-9_$.<>[\]|&\s]+(?=\s*\{)/g, ')')
    .replace(/\b(Map|Set|Record)<[^>()\n]+>/g, '$1');
}

// Strips TS syntax only outside strings and comments so move names like "10,000,000 Volt Thunderbolt" stay intact.
function stripTsSyntax(src) {
  let out = '';
  let codeStart = 0;
  let inStr = false;
  let quote = '';
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        codeStart = i + 1;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
        codeStart = i + 1;
      }
      continue;
    }

    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        inStr = false;
        codeStart = i + 1;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      out += stripTsFromCodeChunk(src.slice(codeStart, i)) + '//';
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      out += stripTsFromCodeChunk(src.slice(codeStart, i)) + '/*';
      inBlockComment = true;
      i++;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      out += stripTsFromCodeChunk(src.slice(codeStart, i)) + ch;
      inStr = true;
      quote = ch;
      continue;
    }
  }

  if (!inStr && !inLineComment && !inBlockComment) {
    out += stripTsFromCodeChunk(src.slice(codeStart));
  } else {
    out += src.slice(codeStart);
  }
  return out;
}

function parseTsObject(raw, exportName) {
  const re = new RegExp(`export\\s+(?:const|let|var)\\s+${exportName}\\b[^=]*=\\s*`);
  const match = re.exec(raw);
  if (!match) throw new Error(`Missing export const ${exportName}`);

  const afterEq = raw.slice(match.index + match[0].length).trimStart();
  const braceIdx = afterEq.indexOf('{');
  if (braceIdx === -1) throw new Error(`Missing object literal for ${exportName}`);

  const literal = extractBalancedObject(afterEq, braceIdx);
  const jsLiteral = exportName === 'Moves' ? stripTsSyntax(literal) : literal;

  const ctx = {
    res: null,
    Dex: {},
    toID: toId,
  };
  vm.createContext(ctx);
  vm.runInContext(`res = (${jsLiteral});`, ctx, { timeout: 15000 });
  return ctx.res;
}

function normalizeMovesMap(movesObj) {
  const out = {};
  for (const [key, val] of Object.entries(movesObj || {})) {
    if (!val || typeof val !== 'object') continue;
    const id = toId(key || val.name);
    if (!id) continue;
    out[id] = {
      ...val,
      id,
      name: val.name || key,
    };
  }
  return out;
}

function buildInheritedLearnsets(learnsets, pokedex) {
  const direct = {};
  for (const [k, v] of Object.entries(learnsets || {})) {
    const pid = toId(k);
    if (!pid || !v) continue;
    const set = direct[pid] || new Set();
    if (v.learnset) {
      for (const mv of Object.keys(v.learnset)) {
        const mid = toId(mv);
        if (mid) set.add(mid);
      }
    }
    if (Array.isArray(v.eventData)) {
      for (const ev of v.eventData) {
        for (const mv of ev?.moves || []) {
          const mid = toId(mv);
          if (mid) set.add(mid);
        }
      }
    }
    direct[pid] = set;
  }

  const dexMap = {};
  const prevoOf = new Map();
  for (const [k, d] of Object.entries(pokedex || {})) {
    const pid = toId(k);
    if (!pid || !d) continue;
    dexMap[pid] = d;
    if (d.prevo && toId(d.prevo) !== pid) prevoOf.set(pid, toId(d.prevo));
    for (const evo of d.evos || []) {
      const eid = toId(evo);
      if (eid && eid !== pid && !prevoOf.has(eid)) prevoOf.set(eid, pid);
    }
  }

  const allIds = new Set([...Object.keys(direct), ...Object.keys(dexMap), ...prevoOf.keys()]);
  const out = {};

  for (const start of allIds) {
    const merged = new Set();
    const seen = new Set();
    const stack = [start];

    while (stack.length) {
      const cur = stack.pop();
      if (!cur || seen.has(cur)) continue;
      seen.add(cur);

      for (const m of direct[cur] || []) merged.add(m);
      if (prevoOf.has(cur)) stack.push(prevoOf.get(cur));

      const d = dexMap[cur];
      if (d?.prevo) stack.push(toId(d.prevo));
      if (d?.baseSpecies && toId(d.baseSpecies) !== cur) {
        const base = toId(d.baseSpecies);
        stack.push(base);
        if (prevoOf.has(base)) stack.push(prevoOf.get(base));
      }
    }
    out[start] = [...merged].sort();
  }
  return out;
}

async function writeJson(name, obj) {
  await fs.writeFile(path.join(OUT_DIR, name), JSON.stringify(obj), 'utf8');
  console.log(`Wrote ${path.join(OUT_DIR, name)}`);
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });

  console.log('Processing pokedex.ts...');
  const pokedex = parseTsObject(await fetchTs('pokedex.ts'), 'Pokedex');
  await writeJson('pokedex-main.json', pokedex);

  console.log('Processing learnsets.ts...');
  const learnsets = parseTsObject(await fetchTs('learnsets.ts'), 'Learnsets');
  await writeJson('learnsets-main.json', learnsets);

  console.log('Processing abilities.ts...');
  await writeJson('abilities-main.json', parseIdNames(await fetchTs('abilities.ts')));

  console.log('Processing items.ts...');
  await writeJson('items-main.json', parseIdNames(await fetchTs('items.ts')));

  console.log('Processing formats-data.ts...');
  await writeJson('formats-data-main.json', parseTsObject(await fetchTs('formats-data.ts'), 'FormatsData'));

  console.log('Processing moves.ts...');
  const moves = normalizeMovesMap(parseTsObject(await fetchTs('moves.ts'), 'Moves'));
  await writeJson('moves-main.json', moves);

  const inherited = buildInheritedLearnsets(learnsets, pokedex);
  await writeJson('inherited-learnsets-main.json', inherited);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
