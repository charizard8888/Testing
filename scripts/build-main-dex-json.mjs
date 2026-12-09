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

function parseBasicMoves(raw) {
  const out = {};
  let cur = null;
  let depth = 0;

  for (const line of raw.split(/\r?\n/)) {
    if (!cur) {
      const m = /^\t([a-z0-9]+):\s*\{(.*)$/.exec(line);
      if (m) {
        cur = toId(m[1]);
        out[cur] = {};
        depth = 1 + (m[2].match(/\{/g) || []).length - (m[2].match(/\}/g) || []).length;
        if (depth <= 0) { cur = null; depth = 0; }
      }
      continue;
    }

    if (depth === 1) {
      const s = /^\t\t(name|category|isNonstandard):\s*(["'])((?:\\.|(?!\2).)*)\2/.exec(line);
      if (s) out[cur][s[1]] = s[3].replace(/\\(['"\\])/g, '$1');

      const n = /^\t\t(num|basePower|priority|pp|accuracy):\s*(-?\d+)/.exec(line);
      if (n) out[cur][n[1]] = Number(n[2]);

      const f = /^\t\tflags:\s*\{([^}]*)\}/.exec(line);
      if (f) {
        const flags = {};
        for (const fm of f[1].matchAll(/([a-zA-Z0-9_]+)\s*:\s*1/g)) flags[fm[1]] = 1;
        out[cur].flags = flags;
      }

      if (/^\t\tisZ:\s*true/.test(line)) out[cur].isZ = true;
      if (/^\t\tisMax:\s*(true|"[^"]+")/.test(line)) out[cur].isMax = true;
    }

    depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
    if (depth <= 0) { cur = null; depth = 0; }
  }
  return out;
}

function parseTsObject(raw, exportName) {
  const idx = raw.indexOf(`export const ${exportName}`);
  if (idx === -1) throw new Error(`Missing export const ${exportName}`);
  const after = raw.slice(idx);
  const eq = after.indexOf('=');
  if (eq === -1) throw new Error(`Missing '=' for ${exportName}`);
  let rhs = after.slice(eq + 1).trim();
  if (rhs.endsWith(';')) rhs = rhs.slice(0, -1).trim();

  const ctx = { res: null };
  vm.createContext(ctx);
  vm.runInContext(`res = (${rhs});`, ctx, { timeout: 15000 });
  return ctx.res;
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
  await writeJson('moves-main.json', parseBasicMoves(await fetchTs('moves.ts')));

  const inherited = buildInheritedLearnsets(learnsets, pokedex);
  await writeJson('inherited-learnsets-main.json', inherited);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
