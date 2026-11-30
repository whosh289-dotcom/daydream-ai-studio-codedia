import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const skip = new Set(['node_modules', 'dist', '.wrangler', '.git', 'bun.lockb']);

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    if (skip.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files;
}

const files = walk(root).filter((file) => /\.(js|jsx|html|txt|toml|css|json|webmanifest)$/.test(file));
const read = (file) => readFileSync(file, 'utf8');
const failures = [];

for (const file of files) {
  if (file.endsWith('scripts/audit.js')) continue;
  const source = read(file);
  const relative = file.replace(root, '');

  if (/sk_(test|live)_[A-Za-z0-9]+/.test(source)) failures.push(`${relative}: secret key in file`);
  if (/ADAPTION_API_KEY\s*=/.test(source)) failures.push(`${relative}: Adaption key assigned in file`);
  if (!['.env', 'wrangler.toml', 'worker/wrangler.toml', 'tests/routes.test.js'].includes(relative) && /pk_(test|live)_/.test(source)) {
    failures.push(`${relative}: publishable key outside approved config`);
  }
  if (/\bmodel\s*:/.test(source)) {
    failures.push(`${relative}: model field in request/config`);
  }
  if (/<select\b/i.test(source)) failures.push(`${relative}: native select element`);
}

for (const required of ['/index.html', '/public/robots.txt', '/public/_headers', '/worker/index.js']) {
  if (!read(root + required).toLowerCase().includes('noindex')) failures.push(`${required}: missing noindex directive`);
}

if (failures.length) {
  console.error('Audit failed:\n' + failures.map((line) => ` - ${line}`).join('\n'));
  process.exit(1);
}

console.log(`Audit passed: ${files.length} files checked — no secrets, no model fields, no native selects, noindex present.`);
