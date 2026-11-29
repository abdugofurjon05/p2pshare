// Copies the SHA-256 code from the @noble/hashes package into the extension.
// Chrome extensions may only run code that is inside the extension, so we keep a copy of it.
// Run this again after updating the package:  npm run vendor
import fs from 'node:fs';
import path from 'node:path';

const from = path.resolve('node_modules/@noble/hashes');
const to = path.resolve('extension/vendor/noble-hashes');
fs.rmSync(to, { recursive: true, force: true });
fs.mkdirSync(to, { recursive: true });

const copied = new Set();
function copy(file) {
  if (copied.has(file)) return;
  copied.add(file);
  const code = fs.readFileSync(path.join(from, file), 'utf8').replace(/^\/\/# sourceMappingURL=.*$/m, '');
  fs.writeFileSync(path.join(to, file), code);
  for (const [, dependency] of code.matchAll(/from\s+["'](\.\/[^"']+)["']/g)) copy(path.posix.normalize(dependency));
}

copy('sha2.js');
fs.copyFileSync(path.join(from, 'LICENSE'), path.join(to, 'LICENSE'));
const { version } = JSON.parse(fs.readFileSync(path.join(from, 'package.json'), 'utf8'));
fs.writeFileSync(path.join(to, 'VERSION'), `@noble/hashes ${version}\n`);
console.log(`Copied ${[...copied].join(', ')} from @noble/hashes ${version}`);
