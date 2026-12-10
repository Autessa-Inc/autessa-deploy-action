// Writes dist/licenses.txt: the name, license and license text of every production dependency.
//
// ncc's --license only lists the packages of one output chunk, and this bundle has several (the CDK
// loads jiti lazily), so it dropped @actions/*, @octokit/*, yaml and the rest. This lists them all.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const out = execFileSync(npm, ['ls', '--omit=dev', '--all', '--parseable'], { cwd: repo, encoding: 'utf8', shell: process.platform === 'win32' });

const seen = new Map();
for (const dir of out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
  if (resolve(dir) === repo) continue;
  const pkgFile = join(dir, 'package.json');
  if (!existsSync(pkgFile)) continue;
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
  if (seen.has(pkg.name)) continue;
  const licenseFile = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
  const license = typeof pkg.license === 'string' ? pkg.license : (pkg.license?.type ?? 'UNKNOWN');
  if (/\bA?GPL\b/i.test(license) && !/LGPL/i.test(license)) throw new Error(`${pkg.name} is ${license}: not allowed in this bundle.`);
  seen.set(pkg.name, [pkg.name, license, licenseFile ? readFileSync(join(dir, licenseFile), 'utf8').trim() : ''].join('\n'));
}
const names = [...seen.keys()].sort();
writeFileSync(join(repo, 'dist', 'licenses.txt'), names.map((n) => seen.get(n)).join('\n\n') + '\n');
console.log(`dist/licenses.txt: ${names.length} packages`);
