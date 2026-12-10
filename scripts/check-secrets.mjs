#!/usr/bin/env node
// P3-12 secret guard: scan tracked files for token-shaped strings before push. Fails CI-style (exit 1) on hits.
import { execSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

const PATTERNS = [
  { name: 'telegram bot token', re: /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/ },
  { name: 'github token', re: /(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/ },
  { name: 'generic secret assignment', re: /(TELEGRAM_BOT_TOKEN|SEC_USER_AGENT)\s*=\s*\S+(?!\s*$)/ },
];
let files = [];
try { files = execSync('git ls-files', { encoding: 'utf8' }).trim().split(/\r?\n/).filter(Boolean); }
catch { console.log('[check-secrets] not a git repo or no tracked files — skipping'); process.exit(0); }

let hits = 0;
for (const f of files) {
  if (f === '.env.example' || f.endsWith('check-secrets.mjs')) continue;
  if (!existsSync(f)) continue;
  const text = readFileSync(f, 'utf8');
  for (const p of PATTERNS) {
    // .env.example legitimately contains "KEY=" with empty value -- pattern above requires a value char.
    if (p.re.test(text)) {
      if (f === '.env.example') continue;
      console.error(`SECRET-LIKE: ${f} matches ${p.name} — rotate it (BotFather /revoke) and remove from repo history`);
      hits++;
    }
  }
}
if (hits) { console.error(`[check-secrets] ${hits} hit(s) — refusing`); process.exit(1); }
console.log(`[check-secrets] OK — scanned ${files.length} tracked files, no token-shaped strings`);
