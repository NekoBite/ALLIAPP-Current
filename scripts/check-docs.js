// The documentation check: the drift between code and documents that a machine can see.
//
//   npm run docs:check
//
// It reads no database. It runs with `npm test` (test/docs.test.js), so CI fails when a pull request adds a setting,
// permission, migration, npm script or environment variable without writing it down. It cannot tell whether a sentence
// is true: that is what the review is for (docs/project-spec.md, section 15).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ID = /\b([A-Z]{2,6})-(\d+)\b/g;

const read = (rel, root = ROOT) => fs.readFileSync(path.join(root, rel), 'utf8');

/**
 * Requirement, decision and change-request IDs in a specification: defined by `- **ID**` lines (a retired one is struck
 * through after the ID) or by a table row that starts with the ID. Returns problems for an ID defined twice and for an
 * ID that is referred to (with a prefix that has definitions) but never defined.
 */
export function idProblems(text, name = 'the specification') {
  const defs = new Map();
  const problems = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^- \*\*([A-Z]{2,6}-\d+)\*\*/) || line.match(/^\| ([A-Z]{2,6}-\d+) \|/);
    if (!m) continue;
    defs.set(m[1], (defs.get(m[1]) ?? 0) + 1);
  }
  for (const [id, n] of defs) if (n > 1) problems.push(`${name}: ${id} is defined ${n} times. IDs are stable and unique.`);
  const prefixes = new Set([...defs.keys()].map((id) => id.split('-')[0]));
  const missing = new Set();
  for (const m of text.matchAll(ID)) {
    if (prefixes.has(m[1]) && !defs.has(`${m[1]}-${m[2]}`)) missing.add(`${m[1]}-${m[2]}`);
  }
  for (const id of missing) problems.push(`${name}: ${id} is referred to but never defined.`);
  return problems;
}

/** Relative markdown links that point at nothing: `[text](path)` or `[text](path#anchor)`. */
export function linkProblems(files, root = ROOT) {
  const problems = [];
  for (const rel of files) {
    const text = read(rel, root);
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = m[1];
      if (/^(https?:|mailto:|#)/.test(target)) continue;
      const file = decodeURIComponent(target.split('#')[0]);
      if (!file) continue;
      if (!fs.existsSync(path.resolve(root, path.dirname(rel), file))) problems.push(`${rel}: the link (${target}) points at a file that does not exist.`);
    }
  }
  return problems;
}

/** Every markdown file the repository documents itself with. */
export function markdownFiles(root = ROOT) {
  const out = ['README.md'];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) walk(rel);
      else if (e.name.endsWith('.md')) out.push(rel);
    }
  };
  if (fs.existsSync(path.join(root, 'docs'))) walk('docs');
  return out;
}

const between = (text, from, to) => {
  const a = text.indexOf(from);
  if (a < 0) return '';
  const b = text.indexOf(to, a + from.length);
  return text.slice(a, b < 0 ? undefined : b);
};

/** Everything checked, as a list of problems (empty when the documents agree with the code). */
export async function checkDocs(root = ROOT) {
  const problems = [];
  const spec = read('docs/project-spec.md', root);
  const readme = read('README.md', root);
  const handoff = read('docs/handoff/live-site.md', root);

  problems.push(...idProblems(spec, 'docs/project-spec.md'));

  // Settings and permissions: every one is in the specification.
  const { SETTING_DEFAULTS } = await import(path.join(root, 'src/services/settings.js'));
  const { PERMISSIONS } = await import(path.join(root, 'src/services/staff.js'));
  const settings = between(spec, '## 5. Configurable numbers', '## 6. Data model');
  for (const key of Object.keys(SETTING_DEFAULTS)) {
    if (!settings.includes(`\`${key}\``)) problems.push(`docs/project-spec.md, section 5: the setting \`${key}\` has no row. Add it with its default and meaning.`);
  }
  for (const key of Object.keys(PERMISSIONS)) {
    if (!spec.includes(`\`${key}\``)) problems.push(`docs/project-spec.md: the permission \`${key}\` is not named (ADM-2).`);
  }

  // Migrations: the highest number is what the documents say it is.
  const numbers = fs.readdirSync(path.join(root, 'migrations')).map((f) => f.match(/^(\d{3})_/)?.[1]).filter(Boolean).sort();
  const highest = numbers.at(-1);
  const next = String(Number(highest) + 1).padStart(3, '0');
  const sectionThree = spec.match(/migrations `001` to `(\d{3})`/)?.[1];
  if (sectionThree !== highest) problems.push(`docs/project-spec.md, section 3 says migrations run to ${sectionThree ?? '(not found)'}; the highest is ${highest}.`);
  const garden = spec.match(/Garden v2 migrations start at \*\*(\d{3})\*\*/)?.[1];
  if (garden !== next) problems.push(`docs/project-spec.md, section 6 says Garden migrations start at ${garden ?? '(not found)'}; the next free number is ${next}.`);
  const handoffNext = handoff.match(/The next one is \*\*(\d{3})\*\*/)?.[1];
  if (handoffNext !== next) problems.push(`docs/handoff/live-site.md says the next migration is ${handoffNext ?? '(not found)'}; the next free number is ${next}.`);

  // npm scripts: all in the README except the ones nobody types by hand.
  const scripts = JSON.parse(read('package.json', root)).scripts;
  for (const name of Object.keys(scripts)) {
    if (name === 'start' || name === 'test' || name.startsWith('worker:')) continue;
    if (!readme.includes(`npm run ${name}`) && !readme.includes(`npm run -s ${name}`)) problems.push(`README.md: \`npm run ${name}\` is not documented. Add it to the SSH cheat sheet or the section it belongs to.`);
  }

  // Environment variables the server reads: each is in .env.example, the README, the specification or the handoff.
  const documented = [read('.env.example', root), readme, spec, handoff].join('\n');
  const vars = new Set();
  const scan = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'testnet') scan(rel); continue; }
      if (!e.name.endsWith('.js')) continue;
      const text = read(rel, root);
      for (const m of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) vars.add(m[1]);
      for (const m of text.matchAll(/\b(?:int|bool|str)\('([A-Z][A-Z0-9_]+)'/g)) vars.add(m[1]);
    }
  };
  scan('src');
  scan('scripts');
  for (const v of [...vars].sort()) {
    if (v === 'NODE_ENV' || v === 'HOME' || v === 'PATH') continue;
    if (!new RegExp(`\\b${v}\\b`).test(documented)) problems.push(`The code reads ${v} but no document mentions it. Add it to .env.example (commented, with its default).`);
  }

  problems.push(...linkProblems(markdownFiles(root), root));
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = await checkDocs();
  if (problems.length) {
    console.error(`${problems.length} documentation problem${problems.length === 1 ? '' : 's'}:\n`);
    for (const p of problems) console.error(`  - ${p}`);
    console.error('\nSee docs/project-spec.md, section 15, for how the documents are kept current.');
    process.exit(1);
  }
  console.log('Documentation agrees with the code: IDs, settings, permissions, migrations, npm scripts, environment variables and links.');
}
