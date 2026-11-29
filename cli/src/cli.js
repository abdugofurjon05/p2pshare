#!/usr/bin/env node
// The p2pshare command line. Run "p2pshare help" to see every command.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_PORT, defaultDataDir } from './config.js';
import { Store } from './store.js';
import { createManifest, isHex } from './manifest.js';
import { startServer } from './server.js';
import { connect } from './protocol.js';
import { download } from './downloader.js';
import { printable, safeFileName } from './safety.js';

const HELP = `
p2pshare - share files directly between computers. No central server.

Run it from the project folder like this:   .\\p2pshare <command>
Words in <angle brackets> are placeholders: replace them with real values, without the < >.

SHARING
  share <file>                      Start sharing a file (prints its file ID)
  start [--port 7001]               Go online, so others can download from you
        [--host 127.0.0.1]          (optional) only accept connections from this PC
  list                              Show the files you share
  unshare <file ID>                 Stop sharing a file

DOWNLOADING
  browse --peer <ip:port>           See which files a peer shares
  get <file ID> --peer <ip:port>    Download a file. Add more --peer options to
                                    download from several peers at the same time.
      --out <folder>                Where to save it (default: Downloads\\p2pshare)
      --no-scan                     Skip the Windows Defender virus scan

SAFETY
  whoami                            Show your publisher ID
  trust <publisher ID> <name>       Mark a publisher you know as trusted
  block file <file ID>              Never download or share this file
  block publisher <publisher ID>    Never download anything from this publisher

FOR ALL COMMANDS
  --data <folder>                   Use another data folder. Lets you pretend to be
                                    a second computer when testing on one PC.
`;

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : String(text));
const bold = paint(1);
const dim = paint(2);
const red = paint(31);
const green = paint(32);
const yellow = paint(33);
const cyan = paint(36);
const OK = green('✔');
const WARN = yellow('⚠');
const BAD = red('✖');

const DRAG_TIP = 'Tip: type the command and a space, then drag a file into the terminal to paste its path.';

async function share(store, [file], opts) {
  if (!file) throw new Error(`which file?\n  ${DRAG_TIP}`);
  const filePath = path.resolve(file);
  const stat = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!stat) throw new Error(`there is no file at "${filePath}".\n  Use the path of a real file on your computer. ${DRAG_TIP}`);
  if (!stat.isFile()) throw new Error(`"${filePath}" is a folder. You can share one file at a time.`);
  console.log(dim('Cutting the file into chunks and fingerprinting every chunk...'));
  const { fileId, manifest } = await createManifest(filePath, store.identity());
  store.addShared(fileId, filePath, manifest);
  const [ip = '127.0.0.1'] = lanAddresses();
  console.log(`${OK} Sharing ${bold(manifest.name)} (${formatBytes(manifest.size)}, ${manifest.chunks.length} chunks)\n`);
  console.log(`  File ID: ${bold(fileId)}\n`);
  console.log('  Next, go online so others can download it (skip this if it is already running):');
  console.log(cyan(`    ${runnable(opts, 'start')}\n`));
  console.log('  Then a friend can download it with:');
  console.log(cyan(`    .\\p2pshare get ${fileId} --peer ${ip}:${DEFAULT_PORT}`));
}

function list(store) {
  const files = Object.entries(store.library());
  if (!files.length) return console.log('You do not share any files yet. Try: p2pshare share <file>');
  console.log(`You share ${files.length} file(s):\n`);
  for (const [fileId, { path: filePath, manifest }] of files) {
    const missing = fs.existsSync(filePath) ? '' : red('  (the file is missing!)');
    console.log(`  ${bold(printable(manifest.name))}  ${dim(formatBytes(manifest.size))}${missing}`);
    console.log(dim(`  ${fileId}\n`));
  }
}

function unshare(store, [fileId]) {
  if (!store.removeShared(String(fileId ?? '').toLowerCase())) {
    throw new Error('you do not share a file with that ID (see: p2pshare list)');
  }
  console.log(`${OK} Stopped sharing it. The file itself was not deleted.`);
}

async function start(store, args, opts) {
  const port = opts.port === undefined ? DEFAULT_PORT : Number(opts.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port must be a number from 1 to 65535');
  const host = opts.host ?? '0.0.0.0';
  const log = (message) => console.log(dim(`[${new Date().toLocaleTimeString()}] ${message}`));
  const server = await startServer(store, { port, host, log }).catch((err) => {
    if (err.code === 'EADDRINUSE') throw new Error(`port ${port} is already in use. Is p2pshare already running? Or try --port ${port + 1}`);
    throw err;
  });
  const fileCount = Object.keys(store.library()).length;
  console.log(`${OK} Online! Sharing ${fileCount} file(s) on port ${server.port}`);
  if (fileCount === 0) {
    console.log(`${WARN} You do not share any files yet. You can add some while this keeps running:`);
    console.log('  in another terminal, type the line below and a space, then drag a file into the terminal and press Enter.');
    console.log(cyan(`    ${runnable(opts, 'share')}`));
  }
  if (host === '0.0.0.0') {
    console.log('  Other computers on your network can connect to:');
    for (const ip of lanAddresses()) console.log(cyan(`    ${ip}:${server.port}`));
    console.log(dim('  If Windows Firewall asks, allow Node.js on "Private networks".'));
  }
  console.log(dim('  Press Ctrl+C to stop.\n'));
}

async function browse(store, args, opts) {
  const peers = [...(opts.peer ?? []), ...args];
  if (!peers.length) throw new Error('which peer? Example: p2pshare browse --peer 192.168.1.20:7001');
  for (const address of peers) {
    const conn = await connect(address);
    try {
      const { header } = await conn.request({ type: 'list' });
      const files = Array.isArray(header.files) ? header.files : [];
      console.log(`${bold(address)} shares ${files.length} file(s)${files.length ? '. To download one, copy and run its command:' : '.'}\n`);
      for (const file of files) {
        // Everything here comes from a stranger, so it is cleaned before printing.
        console.log(`  ${bold(printable(file?.name))}  ${dim(formatBytes(Number(file?.size) || 0))}  ${publisherLabel(store, file?.publisher)}`);
        // Only print a command if the ID is really an ID. A bad peer could otherwise send an "ID" like
        // "x; del C:\..." and trick you into running it when you copy the command.
        const command = isHex(file?.fileId, 64) ? runnable(opts, `get ${file.fileId} --peer ${address}`) : red('(invalid file ID)');
        console.log(`    ${cyan(command)}\n`);
      }
    } finally {
      conn.close();
    }
  }
}

async function get(store, [fileId], opts) {
  if (!fileId) throw new Error('which file? Example: p2pshare get <file ID> --peer 192.168.1.20:7001');
  const outDir = opts.out
    ? path.resolve(opts.out)
    : opts.data
      ? path.join(store.dir, 'downloads')
      : path.join(os.homedir(), 'Downloads', 'p2pshare');
  const bar = new ProgressBar();
  let result;
  try {
    result = await download({
      fileId,
      peers: opts.peer ?? [],
      outDir,
      store,
      scan: !opts['no-scan'],
      onEvent(event) {
        if (event.type === 'progress') return bar.update(event);
        if (event.type === 'found') {
          const { manifest } = event;
          bar.start();
          return bar.log(`${OK} Found ${bold(safeFileName(manifest.name))} (${formatBytes(manifest.size)}) on ${event.peers.length} peer(s), ${publisherLabel(store, manifest.publisher)}`);
        }
        if (event.type === 'peer-failed') return bar.log(`${WARN} ${event.peer}: ${printable(event.reason)}`);
        if (event.type === 'peer-banned') return bar.log(`${BAD} ${event.peer} ${printable(event.reason)}`);
        if (event.type === 'verifying') return bar.log(dim('Checking the whole file...'));
        if (event.type === 'scanning') return bar.log(dim('Scanning it with Windows Defender...'));
      },
    });
  } finally {
    bar.stop();
  }

  if (result.alreadyHad) return console.log(`${OK} You already have this file: ${result.path}`);
  const { manifest, risk, scan } = result;
  console.log(`\n${OK} Saved to ${bold(result.path)}`);
  console.log(`${OK} Every chunk matched its fingerprint, and the publisher's signature is real`);
  if (scan.status === 'clean') console.log(`${OK} Windows Defender: no threats found`);
  else if (scan.status === 'skipped') console.log(`${WARN} Virus scan skipped (--no-scan)`);
  else console.log(`${WARN} Virus scan was not possible: ${printable(scan.detail)}`);
  if (risk.level === 'low') console.log(`${OK} File type .${risk.ext}: low risk`);
  for (const reason of risk.reasons) console.log(risk.level === 'high' ? red(`⚠ ${reason}`) : `${WARN} ${reason}`);
  if (risk.level !== 'low' && result.markedAsInternet) {
    console.log(dim('  Windows will also warn you before running it, because it is marked as downloaded from the internet.'));
  }
  if (manifest.publisher !== store.identity().publisherId && !Object.hasOwn(store.trusted(), manifest.publisher)) {
    console.log(dim(`\n  Do you know who published this? If you trust them, run:\n    ${runnable(opts, `trust ${manifest.publisher} "Their name"`)}`));
  }
  console.log(dim(`\n  SHA-256: ${manifest.fileHash}`));
  console.log(dim(`  Check it on VirusTotal: https://www.virustotal.com/gui/file/${manifest.fileHash}`));
  console.log(dim(`  You now share this file too, whenever "${runnable(opts, 'start')}" is running.`));
}

function whoami(store) {
  const { publisherId } = store.identity();
  console.log(`Your publisher ID:\n  ${bold(publisherId)}\n`);
  console.log(dim(`Friends can trust your files with:  .\\p2pshare trust ${publisherId} "Your name"`));
  console.log(dim(`Your data folder: ${store.dir}  (keep identity.json in there secret!)`));
}

function trust(store, [publisherId, ...nameParts]) {
  const id = String(publisherId ?? '').toLowerCase();
  if (!isHex(id, 64)) throw new Error('usage: p2pshare trust <publisher ID> "Their name"');
  const name = nameParts.join(' ').trim() || 'trusted publisher';
  store.trust(id, name);
  console.log(`${OK} You now trust ${bold(name)}. Files they publish will show as "by ${name} (trusted)".`);
}

function block(store, [kind, id, ...reasonParts]) {
  const lists = { file: 'files', publisher: 'publishers' };
  const cleanId = String(id ?? '').toLowerCase();
  if (!Object.hasOwn(lists, kind) || !isHex(cleanId, 64)) {
    throw new Error('usage: p2pshare block file <file ID>   or   p2pshare block publisher <publisher ID>');
  }
  store.block(lists[kind], cleanId, reasonParts.join(' ') || 'blocked by you');
  // We never share something we blocked.
  for (const [fileId, { manifest }] of Object.entries(store.library())) {
    if (fileId === cleanId || manifest.publisher === cleanId) store.removeShared(fileId);
  }
  console.log(`${OK} Blocked. p2pshare will refuse to download ${kind === 'file' ? 'this file' : 'anything from this publisher'}.`);
}

class ProgressBar {
  #visible = false;
  #lastDraw = 0;
  #startedAt = Date.now();

  start() {
    this.#startedAt = Date.now();
  }

  update({ bytes, size }) {
    if (!process.stdout.isTTY) return;
    const now = Date.now();
    const finished = bytes >= size;
    if (now - this.#lastDraw < 100 && !finished) return;
    this.#lastDraw = now;
    const ratio = size ? bytes / size : 1;
    const filled = Math.round(ratio * 24);
    const speed = bytes / Math.max((now - this.#startedAt) / 1000, 0.001);
    process.stdout.write(
      `\r\x1b[2K  ${cyan('█'.repeat(filled))}${dim('░'.repeat(24 - filled))} ${Math.floor(ratio * 100)}%  ` +
        `${formatBytes(bytes)} of ${formatBytes(size)}  ${formatBytes(speed)}/s`,
    );
    this.#visible = true;
    if (finished) {
      process.stdout.write('\n');
      this.#visible = false;
    }
  }

  log(line) {
    this.stop();
    console.log(line);
  }

  stop() {
    if (this.#visible) process.stdout.write('\r\x1b[2K');
    this.#visible = false;
  }
}

function publisherLabel(store, publisherId) {
  const id = String(publisherId ?? '');
  if (!isHex(id, 64)) return red('(invalid publisher)');
  if (id === store.identity().publisherId) return green('published by you');
  if (Object.hasOwn(store.blocked().publishers, id)) return red('by a BLOCKED publisher');
  const trusted = store.trusted();
  if (Object.hasOwn(trusted, id)) return green(`by ${printable(trusted[id], 60)} (trusted)`);
  return yellow(`by an unknown publisher (${id.slice(0, 12)}…)`);
}

function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function lanAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((a) => a && (a.family === 'IPv4' || a.family === 4) && !a.internal)
    .map((a) => a.address);
}

// A command the user can copy and run exactly as printed (from the project folder, as the README says).
function runnable(opts, args) {
  const data = opts.data ? `--data ${/\s/.test(opts.data) ? `"${opts.data}"` : opts.data} ` : '';
  return `.\\p2pshare ${data}${args}`;
}

const COMMANDS = { share, list, unshare, start, browse, get, whoami, trust, block };

async function main() {
  const { values: opts, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      data: { type: 'string' },
      peer: { type: 'string', short: 'p', multiple: true },
      port: { type: 'string' },
      host: { type: 'string' },
      out: { type: 'string', short: 'o' },
      'no-scan': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command = 'help', ...args] = positionals;
  if (opts.help || command === 'help') return console.log(HELP);
  if (!Object.hasOwn(COMMANDS, command)) {
    process.exitCode = 1;
    return console.log(`${BAD} Unknown command "${command}".\n${HELP}`);
  }
  const store = new Store(opts.data ? path.resolve(opts.data) : defaultDataDir());
  await COMMANDS[command](store, args, opts);
}

main().catch((err) => {
  console.error(`${BAD} ${err.message}`);
  process.exitCode = 1;
});
