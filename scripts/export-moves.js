#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = {
    dh2: '',
    ps: '',
    outDir: path.join(REPO_ROOT, 'dist'),
    pretty: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dh2') {
      args.dh2 = argv[++i];
    } else if (token === '--ps') {
      args.ps = argv[++i];
    } else if (token === '--out' || token === '-o') {
      args.outDir = argv[++i];
    } else if (token === '--pretty' || token === '-p') {
      args.pretty = true;
    }
  }

  return args;
}

/**
 * Extracts top-level `moveid: { ... }` blocks from `export const Moves ... = { ... }`
 * while safely ignoring braces inside comments, strings, template literals, and regexes.
 */
function extractMoveBlocks(tsSource) {
  const movesStartMatch = tsSource.match(/export\s+const\s+Moves\b[^=]*=\s*\{/);
  if (!movesStartMatch) return [];

  const startBraceIdx = movesStartMatch.index + movesStartMatch[0].length - 1;
  const blocks = [];

  let i = startBraceIdx + 1;
  let depth = 1;
  let entryKey = null;
  let entryStart = null;

  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let inRegex = false;
  let inRegexCharClass = false;
  let prevNonSpace = '{';

  while (i < tsSource.length && depth > 0) {
    const ch = tsSource[i];
    const next = tsSource[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      i += 1;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (inSingle) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === "'") { inSingle = false; prevNonSpace = "'"; }
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '"') { inDouble = false; prevNonSpace = '"'; }
      i += 1;
      continue;
    }
    if (inTemplate) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '`') { inTemplate = false; prevNonSpace = '`'; }
      i += 1;
      continue;
    }
    if (inRegex) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '[' && !inRegexCharClass) { inRegexCharClass = true; i += 1; continue; }
      if (ch === ']' && inRegexCharClass) { inRegexCharClass = false; i += 1; continue; }
      if (ch === '/' && !inRegexCharClass) {
        inRegex = false;
        prevNonSpace = '/';
      }
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === '/' && '([{:;,=!?&|+-*%^~<>'.includes(prevNonSpace)) {
      inRegex = true;
      inRegexCharClass = false;
      i += 1;
      continue;
    }
    if (ch === "'") { inSingle = true; i += 1; continue; }
    if (ch === '"') { inDouble = true; i += 1; continue; }
    if (ch === '`') { inTemplate = true; i += 1; continue; }

    if (depth === 1 && entryKey === null) {
      const slice = tsSource.slice(i);
      const keyMatch = slice.match(/^([a-zA-Z0-9_$-]+|'[^']+'|"[^"]+")\s*:\s*\{/);
      if (keyMatch) {
        entryKey = keyMatch[1].replace(/^['"]|['"]$/g, '');
        entryStart = i + keyMatch[0].length - 1;
        i += keyMatch[0].length;
        depth += 1;
        prevNonSpace = '{';
        continue;
      }
    }

    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 1 && entryKey !== null && entryStart !== null) {
        const rawBlock = tsSource.slice(entryStart, i + 1);
        blocks.push({ moveId: entryKey, rawBlock });
        entryKey = null;
        entryStart = null;
      }
    }

    if (!/\s/.test(ch)) {
      prevNonSpace = ch;
    }
    i += 1;
  }

  return blocks;
}

function extractStringProp(block, propName) {
  const re = new RegExp(`\\b${propName}\\s*:\\s*(['"\`])([\\s\\S]*?)\\1`);
  const m = block.match(re);
  return m ? m[2].replace(/\\(['"\`])/g, '$1') : null;
}

function extractNumberProp(block, propName) {
  const re = new RegExp(`\\b${propName}\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`);
  const m = block.match(re);
  return m ? Number(m[1]) : null;
}

function extractBooleanProp(block, propName) {
  const re = new RegExp(`\\b${propName}\\s*:\\s*(true|false)`);
  const m = block.match(re);
  return m ? m[1] === 'true' : null;
}

function extractAccuracyProp(block) {
  if (/\baccuracy\s*:\s*true\b/.test(block)) return true;
  return extractNumberProp(block, 'accuracy');
}

function extractCallbacks(block) {
  const hooks = new Set();
  const re = /\b(on[A-Z][A-Za-z0-9_]*)\s*(?::|\()/g;
  let m;
  while ((m = re.exec(block)) !== null) {
    hooks.add(m[1]);
  }
  return [...hooks].sort();
}

function parseMovesFile({ filePath, sourceRepo, scope, modId }) {
  if (!fs.existsSync(filePath)) return [];
  const source = fs.readFileSync(filePath, 'utf8');
  const blocks = extractMoveBlocks(source);

  return blocks.map(({ moveId, rawBlock }) => ({
    source: sourceRepo,
    scope,
    mod: modId,
    moveId,
    name: extractStringProp(rawBlock, 'name') || moveId,
    inherit: extractBooleanProp(rawBlock, 'inherit') || false,
    shortdesc: extractStringProp(rawBlock, 'shortdesc'),
    desc: extractStringProp(rawBlock, 'desc'),
    type: extractStringProp(rawBlock, 'type'),
    category: extractStringProp(rawBlock, 'category'),
    basePower: extractNumberProp(rawBlock, 'basePower'),
    accuracy: extractAccuracyProp(rawBlock),
    pp: extractNumberProp(rawBlock, 'pp'),
    priority: extractNumberProp(rawBlock, 'priority'),
    callbacks: extractCallbacks(rawBlock),
    rawBlock,
  }));
}

function collectFromRepo({ repoDir, sourceRepo, includeBase }) {
  const resolved = path.resolve(repoDir);
  if (!fs.existsSync(resolved)) {
    console.warn(`Skipping missing repository directory: ${resolved}`);
    return [];
  }

  const records = [];

  if (includeBase) {
    const baseMovesPath = path.join(resolved, 'data', 'moves.ts');
    records.push(
      ...parseMovesFile({
        filePath: baseMovesPath,
        sourceRepo,
        scope: 'base',
        modId: 'base',
      })
    );
  }

  const modsDir = path.join(resolved, 'data', 'mods');
  if (fs.existsSync(modsDir)) {
    const modFolders = fs
      .readdirSync(modsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    for (const modId of modFolders) {
      const modMovesPath = path.join(modsDir, modId, 'moves.ts');
      records.push(
        ...parseMovesFile({
          filePath: modMovesPath,
          sourceRepo,
          scope: 'mod',
          modId,
        })
      );
    }
  }

  return records;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dh2 && !args.ps) {
    console.error('Usage: node scripts/export-moves.js --dh2 <path/to/DH2> --ps <path/to/pokemon-showdown> [--out <outDir>]');
    process.exit(1);
  }

  const allRecords = [];

  if (args.ps) {
    allRecords.push(
      ...collectFromRepo({
        repoDir: args.ps,
        sourceRepo: 'pokemon-showdown',
        includeBase: true,
      })
    );
  }

  if (args.dh2) {
    allRecords.push(
      ...collectFromRepo({
        repoDir: args.dh2,
        sourceRepo: 'dh2',
        includeBase: false,
      })
    );
  }

  const bySource = {};
  for (const rec of allRecords) {
    if (!bySource[rec.source]) bySource[rec.source] = {};
    if (!bySource[rec.source][rec.mod]) bySource[rec.source][rec.mod] = {};
    bySource[rec.source][rec.mod][rec.moveId] = rec;
  }

  const outDir = path.resolve(args.outDir);
  fs.mkdirSync(outDir, { recursive: true });

  const jsonPath = path.join(outDir, 'moves.json');
  const jsonlPath = path.join(outDir, 'moves.jsonl');

  const summary = {
    generatedAt: new Date().toISOString(),
    totalEntries: allRecords.length,
    countsBySource: {
      'pokemon-showdown': allRecords.filter((r) => r.source === 'pokemon-showdown').length,
      dh2: allRecords.filter((r) => r.source === 'dh2').length,
    },
    withShortdesc: allRecords.filter((r) => Boolean(r.shortdesc)).length,
    bySource,
    moves: allRecords,
  };

  fs.writeFileSync(jsonPath, JSON.stringify(summary, null, args.pretty ? 2 : 0), 'utf8');
  fs.writeFileSync(
    jsonlPath,
    allRecords.map((row) => JSON.stringify(row)).join('\n') + (allRecords.length ? '\n' : ''),
    'utf8'
  );

  console.log(
    `Exported ${allRecords.length} total move entries (PS: ${summary.countsBySource['pokemon-showdown']}, DH2: ${summary.countsBySource.dh2}) to ${jsonPath} and ${jsonlPath}`
  );
}

main();
