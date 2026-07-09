// Load ~/.gbrain/.env into process.env at startup.
//
// gbrain reads keys like OPENAI_API_KEY (vector embeddings) from process.env.
// Historically those arrived via a GLOBAL shell export (~/.env sourced by
// ~/.zshrc), which leaked the key into every process — including the codex/claude
// CLIs, making them bill the metered API instead of the paid subscription.
//
// By loading gbrain's OWN dotfile here, gbrain becomes self-sufficient for its
// keys and the global export can be removed. Side-effect import: keep it FIRST in
// cli.ts so the env is populated before any module reads process.env.
//
// An already-present env var ALWAYS wins — we only fill gaps, never override an
// explicitly-provided value (so inherited/launchd env still takes precedence).
import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

try {
  const text = readFileSync(join(homedir(), '.gbrain', '.env'), 'utf8');
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
    if (process.env[key] !== undefined) continue; // inherited env wins
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
} catch {
  // ~/.gbrain/.env absent or unreadable — fine; env may still come from elsewhere.
}
