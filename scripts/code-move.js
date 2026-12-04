#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');

// Maps common plain-English phrases to Showdown/DH2 TypeScript property/hook terms
const SYNONYM_MAP = [
  [/\bswitch(?:es)?\s+out\b|\bpivot\b/i, ['selfSwitch']],
  [/\bhits?\s+(?:twice|2\s*times|multi|multiple)\b/i, ['multihit']],
  [/\b(?:always\s+)?crit(?:ical)?\b/i, ['willCrit', 'critRatio']],
  [/\bpriority\b|\bgoes?\s+first\b/i, ['priority']],
  [/\bheal(?:s|ing)?\b|\brecover(?:s|y)?\b|\brestore(?:s)?\b/i, ['heal', 'drain']],
  [/\bdrain(?:s)?\b|\bleech\b/i, ['drain']],
  [/\brecoil\b/i, ['recoil']],
  [/\bflinch\b/i, ['flinch']],
  [/\bburn(?:s|ed)?\b/i, ['brn']],
  [/\bparalyz(?:e|es|ed)\b|\bparalysis\b/i, ['par']],
  [/\bpoison(?:s|ed)?\b/i, ['psn', 'tox']],
  [/\bsleep\b|\basleep\b/i, ['slp']],
  [/\bfreeze\b|\bfrozen\b/i, ['frz']],
  [/\bbypass(?:es)?\s+protect\b|\bbreaks?\s+protect\b/i, ['breaksProtect']],
  [/\bboost(?:s)?\b|\braise(?:s)?\b/i, ['boosts']],
  [/\blower(?:s)?\b|\bdrop(?:s)?\b/i, ['boosts']],
  [/\bweather\b|\bsun\b|\brain\b|\bsand\b|\bsnow\b/i, ['weather', 'effectiveWeather']],
  [/\bterrain\b/i, ['terrain', 'isGrounded']],
  [/\bhazard(?:s)?\b|\bentry\b|\bspikes\b|\bstealth\s+rock\b/i, ['sideCondition', 'addSideCondition']],
  [/\bremove(?:s)?\s+hazard|\bclear(?:s)?\s+hazard/i, ['removeSideCondition']],
  [/\bitem\b|\bknock\s+off\b|\bsteal\b/i, ['takeItem', 'item']],
  [/\bsubstitute\b|\bbypass(?:es)?\s+sub/i, ['bypasssub']],
  [/\bsound\b/i, ['sound']],
  [/\bpunch\b/i, ['punch']],
  [/\bslice\b|\bslicing\b/i, ['slicing']],
  [/\bbite\b|\bbiting\b/i, ['bite']],
  [/\bpulse\b/i, ['pulse']],
];

function toId(str) {
  return String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function parseArgs(argv) {
  const opts = {
    jsonl: path.join(REPO_ROOT, 'dist', 'moves.jsonl'),
    model: 'qwen2.5-coder:3b',
    ollamaUrl: 'http://localhost:11434/api/generate',
    name: 'Custom Move',
    effect: '',
    shortdesc: '',
    type: 'Normal',
    category: 'Physical',
    basePower: 80,
    accuracy: 100,
    pp: 15,
    limit: 6,
    noLlm: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--jsonl') { opts.jsonl = v; i += 1; }
    else if (k === '--model') { opts.model = v; i += 1; }
    else if (k === '--url') { opts.ollamaUrl = v; i += 1; }
    else if (k === '--name') { opts.name = v; i += 1; }
    else if (k === '--effect') { opts.effect = v; i += 1; }
    else if (k === '--shortdesc') { opts.shortdesc = v; i += 1; }
    else if (k === '--type') { opts.type = v; i += 1; }
    else if (k === '--category') { opts.category = v; i += 1; }
    else if (k === '--bp') { opts.basePower = Number(v); i += 1; }
    else if (k === '--acc') { opts.accuracy = v === 'true' ? true : Number(v); i += 1; }
    else if (k === '--pp') { opts.pp = Number(v); i += 1; }
    else if (k === '--limit') { opts.limit = Number(v); i += 1; }
    else if (k === '--no-llm') { opts.noLlm = true; }
  }
  return opts;
}

function expandSearchTokens(effectText) {
  const baseTokens = effectText
    .toLowerCase()
    .replace(/[^a-z0-9\s%+-]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3);

  const extraTokens = [];
  for (const [regex, terms] of SYNONYM_MAP) {
    if (regex.test(effectText)) {
      extraTokens.push(...terms.map((t) => t.toLowerCase()));
    }
  }

  return [...new Set([...extraTokens, ...baseTokens])];
}

function queryMatchesWithDuckDB(jsonlPath, tokens, limit) {
  const safePath = path.resolve(jsonlPath).replace(/'/g, "''");

  const scoreExpr =
    tokens.length > 0
      ? tokens
          .map((t) => {
            const esc = t.replace(/'/g, "''");
            return `(CASE WHEN lower(coalesce(shortdesc, '') || ' ' || coalesce(rawBlock, '')) LIKE '%${esc}%' THEN 1 ELSE 0 END)`;
          })
          .join(' + ')
      : '0';

  const sql = `
    SELECT
      source,
      mod,
      moveId,
      name,
      shortdesc,
      callbacks,
      rawBlock,
      (${scoreExpr}) AS score
    FROM read_json_auto('${safePath}')
    WHERE inherit = false
      AND (${scoreExpr}) > 0
    ORDER BY score DESC, length(rawBlock) ASC
    LIMIT ${Number(limit) || 6}
    FORMAT JSON;
  `;

  try {
    const rawOut = execFileSync('duckdb', ['-c', sql], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
    return JSON.parse(rawOut);
  } catch {
    const lines = fs.readFileSync(jsonlPath, 'utf8').trim().split('\n').filter(Boolean);
    return lines
      .map((line) => JSON.parse(line))
      .filter((row) => !row.inherit)
      .map((row) => {
        const hay = `${row.shortdesc || ''} ${row.rawBlock || ''}`.toLowerCase();
        const score = tokens.reduce((acc, tok) => acc + (hay.includes(tok) ? 1 : 0), 0);
        return { ...row, score };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score || a.rawBlock.length - b.rawBlock.length)
      .slice(0, limit);
  }
}

async function generateWithOllama(opts, matches) {
  const examples = matches
    .map(
      (m) =>
        `// [${m.source}/${m.mod}] ${m.moveId}${m.shortdesc ? ` - ${m.shortdesc}` : ''}\n${m.moveId}: ${m.rawBlock}`
    )
    .join('\n\n');

  const prompt = `You are a Pokemon Showdown and Dragon Heaven (DH2) TypeScript move coder.
Output ONLY a valid TypeScript move entry for moves.ts (no markdown code fences, no explanation).

Target Move:
- Key: ${toId(opts.name)}
- Name: "${opts.name}"
- Type: "${opts.type}"
- Category: "${opts.category}"
- Base Power: ${opts.basePower}
- Accuracy: ${opts.accuracy}
- PP: ${opts.pp}
- Shortdesc: "${opts.shortdesc || opts.effect}"
- Desired Effect: "${opts.effect}"

Reference moves from existing Showdown / DH2 mods:
${examples}

Write the complete TypeScript move entry now:`;

  const res = await fetch(opts.ollamaUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: opts.model,
      prompt,
      stream: false,
      options: { temperature: 0.1 },
    }),
  });

  if (!res.ok) {
    throw new Error(`Ollama API failed (${res.status}): ${await res.text()}`);
  }

  const data = await res.json();
  return data.response.trim();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.effect && !opts.shortdesc) {
    console.error('Usage: node scripts/code-move.js --name "Move Name" --type Fire --category Special --bp 85 --effect "plain english effect"');
    process.exit(1);
  }

  const queryText = opts.effect || opts.shortdesc;
  const tokens = expandSearchTokens(queryText);
  const matches = queryMatchesWithDuckDB(opts.jsonl, tokens, opts.limit);

  console.error(`Matched ${matches.length} reference moves using tokens: [${tokens.join(', ')}]`);

  if (opts.noLlm) {
    for (const m of matches) {
      console.log(`\n// [${m.source}/${m.mod}] ${m.moveId} (score=${m.score})`);
      console.log(`${m.moveId}: ${m.rawBlock},`);
    }
    return;
  }

  const generated = await generateWithOllama(opts, matches);
  console.log(generated);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
