'use strict';

// npm run package     builds release/nearest-surveyor-app.zip, ready to upload to the server
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const release = path.join(root, 'release');
const zip = path.join(release, 'nearest-surveyor-app.zip');
const contents = ['server.js', 'package.json', 'package-lock.json', '.env.example', 'src', 'public', 'scripts/make-admin.js', 'scripts/import-legacy.js'];

const missing = contents.filter((name) => !fs.existsSync(path.join(root, name)));
if (missing.length) {
  console.error(`Missing: ${missing.join(', ')}.${missing.includes('public') ? ' Build the website first (npm run build in frontend).' : ''}`);
  process.exit(1);
}
fs.mkdirSync(release, { recursive: true });
fs.rmSync(zip, { force: true });
// The tar that comes with Windows writes real zip files; the one in Git Bash does not.
const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'bsdtar';
execFileSync(tar, ['-a', '-c', '-f', zip, ...contents], { cwd: root, stdio: 'inherit' });
console.log(`${path.relative(root, zip)}: ${(fs.statSync(zip).size / 1024 / 1024).toFixed(1)} MB`);
