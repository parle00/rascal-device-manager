// Creates release/rascal-device-manager-<version>.tar.gz containing everything needed to run
// on the device without building there (useful for the Pi Zero 2 W with 512 MB RAM).
// Usage: npm run build && npm run package
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const name = `rascal-device-manager-${pkg.version}`;
const stage = path.join('release', name);

if (!fs.existsSync('dist/server/index.js') || !fs.existsSync('dist/client/index.html')) {
  console.error('Build output missing. Run "npm run build" first.');
  process.exit(1);
}

fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
for (const item of ['dist', 'scripts', 'deploy', 'package.json', 'package-lock.json', '.env.example', 'README.md', 'docs']) {
  if (fs.existsSync(item)) fs.cpSync(item, path.join(stage, item), { recursive: true });
}
execFileSync('tar', ['-czf', `${name}.tar.gz`, name], { cwd: 'release', stdio: 'inherit' });
console.log(`Created release/${name}.tar.gz`);
