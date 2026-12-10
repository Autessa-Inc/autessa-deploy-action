// Local pack step, used until the @autessa packages are on npm.
//
// package.json declares real version ranges (for example "@autessa/core": "^0.1.0"), so a packed or
// published copy of this package resolves anywhere. This script builds and packs those packages from a
// sibling autessa-js checkout into vendor/, then points package-lock.json at the tarballs. `npm ci` and
// `npm install` then install from vendor/ without touching the ranges in package.json.
//
//   npm run vendor                      # uses ../autessa-js
//   npm run vendor -- <path-to-autessa-js>
//   npm run vendor -- --no-pack         # only re-point the lockfile at the tarballs already in vendor/
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// --- per repository -------------------------------------------------------------------------------
/** autessa-js package folder -> npm name. */
const PACKAGES = { core: '@autessa/core', agents: '@autessa/agents', cdk: '@autessa/cdk' };
/** package.json files (relative to the repo root) that depend on them. */
const MANIFESTS = ['package.json'];
// ---------------------------------------------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const args = process.argv.slice(2);
const noPack = args.includes('--no-pack');
const source = resolve(repo, args.find((a) => !a.startsWith('--')) ?? '../autessa-js');
const vendor = join(repo, 'vendor');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (cmd, argv, cwd) => execFileSync(cmd, argv, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });

mkdirSync(vendor, { recursive: true });
if (!noPack) {
  if (!existsSync(join(source, 'packages', 'core'))) {
    console.error(`autessa-js not found at ${source}. Pass its path: npm run vendor -- <path>`);
    process.exit(1);
  }
  for (const [dir, name] of Object.entries(PACKAGES)) {
    const prefix = name.replace('@', '').replace('/', '-') + '-';
    for (const f of readdirSync(vendor)) if (f.startsWith(prefix) && f.endsWith('.tgz')) rmSync(join(vendor, f));
    const pkgDir = join(source, 'packages', dir);
    run(npm, ['run', 'build'], pkgDir);
    run(npm, ['pack', '--pack-destination', vendor], pkgDir);
  }
}

/** The newest tarball in vendor/ for each package. */
const tarballs = {};
for (const name of Object.values(PACKAGES)) {
  const prefix = name.replace('@', '').replace('/', '-') + '-';
  const found = readdirSync(vendor).filter((f) => f.startsWith(prefix) && /^\d/.test(f.slice(prefix.length)) && f.endsWith('.tgz')).sort();
  if (!found.length) {
    console.error(`No ${prefix}*.tgz in vendor/. Run without --no-pack first.`);
    process.exit(1);
  }
  tarballs[name] = join(vendor, found[found.length - 1]);
}

// Point the manifests at the tarballs, install (which pins the lockfile to them), then put the ranges back
// and install again: the lockfile keeps the file: resolution, package.json keeps the ranges.
const originals = new Map();
for (const m of MANIFESTS) {
  const file = join(repo, m);
  const text = readFileSync(file, 'utf8');
  originals.set(file, text);
  const pkg = JSON.parse(text);
  const direct = new Set();
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    for (const name of Object.keys(pkg[field] ?? {})) {
      if (tarballs[name]) {
        pkg[field][name] = 'file:' + relative(dirname(file), tarballs[name]).replaceAll('\\', '/');
        direct.add(name);
      }
    }
  }
  // Packages only reached through another vendored package (for example @autessa/agents under
  // @autessa/cdk) resolve to their tarball through overrides while the lockfile is written.
  if (m === 'package.json') {
    for (const [name, tgz] of Object.entries(tarballs)) {
      if (!direct.has(name)) pkg.overrides = { ...(pkg.overrides ?? {}), [name]: 'file:' + relative(dirname(file), tgz).replaceAll('\\', '/') };
    }
  }
  writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
}
const lock = join(repo, 'package-lock.json');
try {
  // Drop the old pins so the new tarballs' integrity is recorded.
  if (existsSync(lock)) {
    const l = JSON.parse(readFileSync(lock, 'utf8'));
    for (const key of Object.keys(l.packages ?? {})) {
      if (Object.keys(tarballs).some((n) => key === `node_modules/${n}` || key.endsWith(`/node_modules/${n}`))) delete l.packages[key];
    }
    writeFileSync(lock, JSON.stringify(l, null, 2) + '\n');
  }
  run(npm, ['install', '--no-audit', '--no-fund'], repo);
} finally {
  for (const [file, text] of originals) writeFileSync(file, text);
}
run(npm, ['install', '--no-audit', '--no-fund'], repo);
console.log('Vendored:', Object.values(PACKAGES).join(', '));
