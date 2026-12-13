import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix as path } from 'node:path';

const root = new URL('../', import.meta.url);
const tracked = new Set(
  execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
);
const entries = ['README.md', 'AGENTS.md', 'docs/development.md', 'docs/prompt-governance.md'];
const problems = [];

for (const entry of entries) {
  if (!tracked.has(entry)) {
    problems.push(entry + ' is not tracked');
    continue;
  }
  const markdown = readFileSync(new URL(entry, root), 'utf8').replace(
    /^\s*```[\s\S]*?^\s*```/gm,
    ''
  );
  for (const [, raw] of markdown.matchAll(/\]\((<[^>]+>|[^\s)]+)\)/g)) {
    const target = raw.replace(/^<|>$/g, '').split('#')[0];
    if (!target || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) continue;
    const decoded = decodeURIComponent(target);
    const file = path
      .normalize(
        decoded.startsWith('/') ? decoded.slice(1) : path.join(path.dirname(entry), decoded)
      )
      .replace(/\/$/, '');
    const exists =
      tracked.has(file) || [...tracked].some((candidate) => candidate.startsWith(file + '/'));
    if (!exists) problems.push(entry + ' → ' + target + ' is not backed by tracked files');
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else {
  console.log('Development entry links resolve to tracked files.');
}
