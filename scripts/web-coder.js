cat << 'EOF' > scripts/web-coder.js
#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_JSONL = path.join(REPO_ROOT, 'dist', 'moves.jsonl');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';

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
  [/\bparalyz(?:e|es|ed)\b|\bparalysis\b/i, ['par', 'onBasePower']],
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
  [/\bdouble(?:s)?\s+(?:base\s+)?power\b|\b2x\s+power\b/i, ['onBasePower', 'chainModify']],
  [/\bsound\b/i, ['sound']],
  [/\bpunch\b/i, ['punch']],
  [/\bslice\b|\bslicing\b/i, ['slicing']],
  [/\bbite\b|\bbiting\b/i, ['bite']],
  [/\bpulse\b/i, ['pulse']],
];

function expandSearchTokens(effectText) {
  const baseTokens = String(effectText || '')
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

function queryMatchesWithDuckDB(jsonlPath, tokens, limit = 4) {
  if (!fs.existsSync(jsonlPath)) {
    throw new Error(`JSONL file not found: ${jsonlPath}`);
  }

  const safePath = path.resolve(jsonlPath).replace(/'/g, "''");
  const safeLimit = Math.max(1, Math.min(20, Number(limit) || 4));

  const scoreExpr =
    tokens.length > 0
      ? tokens
          .map((t) => {
            const esc = String(t).replace(/'/g, "''");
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
    LIMIT ${safeLimit};
  `;

  try {
    const rawOut = execFileSync('duckdb', ['-json', '-c', sql], {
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
      .slice(0, safeLimit);
  }
}

const HTML_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DH2 / Showdown Move Coder (DuckDB + Ollama)</title>
  <style>
    body {
      font-family: system-ui, -apple-system, sans-serif;
      max-width: 900px;
      margin: 2rem auto;
      padding: 0 1rem;
      background: #0f172a;
      color: #e2e8f0;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 0.75rem;
      margin-bottom: 1rem;
    }
    label {
      display: flex;
      flex-direction: column;
      gap: 0.3rem;
      font-size: 0.85rem;
      color: #94a3b8;
    }
    input, select, textarea {
      background: #1e293b;
      color: #f8fafc;
      border: 1px solid #334155;
      border-radius: 6px;
      padding: 0.55rem 0.65rem;
      font-size: 0.95rem;
    }
    textarea.effect-box {
      width: 100%;
      min-height: 76px;
      box-sizing: border-box;
      margin-bottom: 1rem;
    }
    .row {
      display: flex;
      gap: 0.85rem;
      align-items: center;
      flex-wrap: wrap;
      margin-bottom: 1rem;
    }
    button {
      background: #2563eb;
      color: white;
      border: none;
      border-radius: 6px;
      padding: 0.6rem 1.1rem;
      font-size: 0.95rem;
      font-weight: 600;
      cursor: pointer;
    }
    button.secondary { background: #334155; }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    pre {
      background: #020617;
      border: 1px solid #1e293b;
      border-radius: 8px;
      padding: 1rem;
      overflow-x: auto;
      white-space: pre-wrap;
      line-height: 1.45;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.88rem;
    }
    details {
      margin-bottom: 1rem;
      background: #111827;
      border: 1px solid #1e293b;
      border-radius: 8px;
      padding: 0.65rem 0.9rem;
    }
    summary { cursor: pointer; color: #93c5fd; font-weight: 600; }
    .status { font-size: 0.85rem; color: #94a3b8; }
  </style>
</head>
<body>
  <h2>DH2 / Showdown Move Coder (DuckDB + Ollama)</h2>

  <div class="grid">
    <label>Move Name <input id="name" value="Volt Pivot" /></label>
    <label>Type <input id="type" value="Electric" /></label>
    <label>Category
      <select id="category">
        <option>Physical</option>
        <option selected>Special</option>
        <option>Status</option>
      </select>
    </label>
    <label>Base Power <input id="bp" type="number" value="75" /></label>
    <label>Accuracy <input id="acc" value="100" /></label>
    <label>PP <input id="pp" type="number" value="20" /></label>
    <label>Model <input id="model" value="qwen2.5-coder:3b" /></label>
    <label>Reference Limit <input id="limit" type="number" value="4" min="1" max="12" /></label>
  </div>

  <label style="display:block; margin-bottom:0.35rem;">Effect Description
    <textarea id="effect" class="effect-box">User switches out after damaging target, doubles power if target is paralyzed</textarea>
  </label>

  <div class="row">
    <label style="flex-direction:row; align-items:center; gap:0.4rem; color:#e2e8f0;">
      <input id="effectsOnly" type="checkbox" checked />
      Effects only (omit boilerplate fields)
    </label>
    <button id="generateBtn" onclick="generateMove()">Query DuckDB & Generate</button>
    <button class="secondary" onclick="copyOutput()">Copy Output</button>
    <span id="status" class="status">Ready</span>
  </div>

  <details>
    <summary>DuckDB Reference Moves Retrieved from dist/moves.jsonl</summary>
    <pre id="refs">// Reference blocks will appear here after querying</pre>
  </details>

  <pre id="output">// Generated TypeScript will appear here</pre>

  <script>
    function toId(str) {
      return String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    }

    function cleanEffectSnippet(raw) {
      let text = raw.replace(/^\`\`\`[a-zA-Z]*\s*/m, '').replace(/\`\`\`\s*$/m, '').trim();
      const wrapped = text.match(/^[a-z0-9_]+\s*:\s*\{([\s\S]*)\},?$/i);
      if (wrapped) text = wrapped[1].trim();
      const boilerplateKeys = new Set([
        'num', 'accuracy', 'basePower', 'category', 'name',
        'shortdesc', 'shortDesc', 'desc', 'pp', 'priority',
        'flags', 'target', 'type', 'contestType',
      ]);
      return text
        .split('\n')
        .filter((line) => {
          const m = line.match(/^\s*([a-zA-Z0-9_]+)\s*:/);
          return !(m && boilerplateKeys.has(m[1]));
        })
        .join('\n')
        .trim();
    }

    function formatFullMove(opts, effectLines) {
      const id = toId(opts.name);
      const shortdesc = opts.effect.replace(/"/g, '\\"');
      const flags = opts.category === 'Status' ? '{reflectable: 1, mirror: 1}' : '{protect: 1, mirror: 1}';
      const indentedEffect = effectLines
        ? effectLines.split('\n').map((l) => (l.startsWith('\t') ? l : '\t' + l.trimStart())).join('\n')
        : '\tsecondary: null,';

      return id + ': {\n' +
        '\tnum: -1,\n' +
        '\taccuracy: ' + opts.acc + ',\n' +
        '\tbasePower: ' + opts.bp + ',\n' +
        '\tcategory: "' + opts.category + '",\n' +
        '\tname: "' + opts.name + '",\n' +
        '\tshortdesc: "' + shortdesc + '",\n' +
        '\tpp: ' + opts.pp + ',\n' +
        '\tpriority: 0,\n' +
        '\tflags: ' + flags + ',\n' +
        indentedEffect + '\n' +
        '\ttarget: "normal",\n' +
        '\ttype: "' + opts.type + '",\n' +
        '},';
    }

    async function generateMove() {
      const btn = document.getElementById('generateBtn');
      const status = document.getElementById('status');
      const refsEl = document.getElementById('refs');
      const outputEl = document.getElementById('output');

      const opts = {
        name: document.getElementById('name').value.trim() || 'Custom Move',
        type: document.getElementById('type').value.trim() || 'Normal',
        category: document.getElementById('category').value,
        bp: document.getElementById('bp').value.trim() || '80',
        acc: document.getElementById('acc').value.trim() || '100',
        pp: document.getElementById('pp').value.trim() || '15',
        model: document.getElementById('model').value.trim() || 'qwen2.5-coder:3b',
        limit: Number(document.getElementById('limit').value) || 4,
        effect: document.getElementById('effect').value.trim(),
        effectsOnly: document.getElementById('effectsOnly').checked,
      };

      if (!opts.effect) {
        status.textContent = 'Enter an effect description first.';
        return;
      }

      btn.disabled = true;
      status.textContent = 'Querying DuckDB...';
      outputEl.textContent = '';

      try {
        const matchRes = await fetch('/api/matches', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ effect: opts.effect, limit: opts.limit }),
        });
        const matchData = await matchRes.json();
        if (!matchRes.ok) throw new Error(matchData.error || 'DuckDB query failed');

        const matches = matchData.matches || [];
        refsEl.textContent = matches.length
          ? matches.map((m) => '// [' + m.source + '/' + m.mod + '] ' + m.moveId + ' (score=' + m.score + ')\n' + m.moveId + ': ' + m.rawBlock).join('\n\n')
          : '// No matching blocks found in dist/moves.jsonl';

        const examples = matches.slice(0, 4)
          .map((m) => '// [' + m.source + '/' + m.mod + '] ' + m.moveId + '\n' + m.moveId + ': ' + m.rawBlock)
          .join('\n\n');

        const prompt = opts.effectsOnly
          ? 'You are a Pokemon Showdown and Dragon Heaven (DH2) TypeScript move effect coder.\n' +
            'Output ONLY the TypeScript effect properties and callbacks needed inside a MoveData object.\n' +
            'Do NOT output num, name, type, category, basePower, accuracy, pp, priority, flags, target, shortdesc, or contestType.\n' +
            'Do NOT use markdown fences.\n\n' +
            'Category: ' + opts.category + '\n' +
            'Type: ' + opts.type + '\n' +
            'Effect: "' + opts.effect + '"\n\n' +
            'Reference moves:\n' + examples
          : 'You are a Pokemon Showdown and Dragon Heaven (DH2) TypeScript move coder.\n' +
            'Output ONLY a valid TypeScript move entry for moves.ts (no markdown fences, no explanation).\n\n' +
            'Key: ' + toId(opts.name) + '\n' +
            'Name: "' + opts.name + '"\n' +
            'Type: "' + opts.type + '"\n' +
            'Category: "' + opts.category + '"\n' +
            'Base Power: ' + opts.bp + '\n' +
            'Accuracy: ' + opts.acc + '\n' +
            'PP: ' + opts.pp + '\n' +
            'Effect: "' + opts.effect + '"\n\n' +
            'Reference moves:\n' + examples;

        status.textContent = 'Generating via Ollama...';
        const res = await fetch('http://127.0.0.1:11434/api/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: opts.model,
            prompt,
            stream: true,
            options: { temperature: 0.1 },
          }),
        });

        if (!res.ok) throw new Error('Ollama HTTP ' + res.status + ': ' + (await res.text()));

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let rawText = '';

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const line of lines) {
            if (!line.trim()) continue;
            const chunk = JSON.parse(line);
            if (chunk.response) {
              rawText += chunk.response;
              outputEl.textContent = rawText;
            }
          }
        }

        outputEl.textContent = opts.effectsOnly
          ? cleanEffectSnippet(rawText)
          : formatFullMove(opts, cleanEffectSnippet(rawText));
        status.textContent = 'Done (' + matches.length + ' DuckDB refs)';
      } catch (err) {
        status.textContent = 'Error';
        outputEl.textContent = 'Error: ' + err.message;
      } finally {
        btn.disabled = false;
      }
    }

    function copyOutput() {
      navigator.clipboard?.writeText(document.getElementById('output').textContent);
      document.getElementById('status').textContent = 'Copied to clipboard';
    }
  </script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML_PAGE);
    return;
  }

  if (req.method === 'POST' && req.url === '/api/matches') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
        const tokens = expandSearchTokens(parsed.effect || '');
        const matches = queryMatchesWithDuckDB(DEFAULT_JSONL, tokens, parsed.limit || 4);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ tokens, matches }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.listen(PORT, HOST, () => {
  console.log(`Move Coder UI running at http://${HOST}:${PORT}`);
});
EOF
chmod +x scripts/web-coder.js
