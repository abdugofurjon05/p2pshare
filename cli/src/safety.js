// Protection against dangerous files.
// A fingerprint proves that a file was not changed on its way to you. It cannot prove that the file
// is harmless: if the publisher shared a virus, you get a perfectly verified virus. So we add layers.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';

// Invisible characters: control codes, zero-width characters and "text direction" marks.
// Example trick: Windows displays "photo\u202Egnp.exe" as "photoexe.png".
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** Makes text that came from a stranger safe to print in the terminal. */
export function printable(text, maxLength = 200) {
  const clean = String(text ?? '').replace(INVISIBLE, '');
  return clean.length > maxLength ? `${clean.slice(0, maxLength)}…` : clean;
}

/** Turns a file name chosen by a stranger into a safe Windows file name. */
export function safeFileName(name) {
  let n = String(name ?? '').normalize('NFC').replace(INVISIBLE, '');
  n = n.split(/[\\/]/).pop(); // "..\..\Windows\evil.dll" -> "evil.dll": it must stay in the downloads folder
  n = n.replace(/[<>:"|?*]/g, '_'); // characters Windows does not allow (":" could also hide data)
  n = n.replace(/\s+/g, ' ').trim(); // "movie.mp4                .exe" hides the real file type
  n = n.replace(/[. ]+$/, ''); // Windows silently removes dots and spaces at the end
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) n = `_${n}`; // special Windows device names
  if (!n) n = 'download';
  if (n.length > 180) {
    const ext = path.extname(n).slice(0, 20);
    n = n.slice(0, 180 - ext.length) + ext;
  }
  return n;
}

const words = (text) => new Set(text.trim().split(/\s+/));

// Opening one of these runs code on your computer.
const DANGEROUS = words(`exe msi msix msixbundle appx appxbundle msp bat cmd com scr pif cpl ps1 psm1 vbs vbe
  js jse wsf wsh hta lnk url scf dll sys ocx jar reg msc inf chm iso img vhd vhdx application appref-ms
  gadget xll apk`);
// These can hide programs or macros inside.
const RISKY = words('zip rar 7z tar gz tgz bz2 xz cab docm dotm xlsm xltm xlam pptm potm ppsm html htm xhtml mht mhtml svg one');
// Ordinary media and documents.
const COMMON = words(`mp4 mkv avi mov wmv webm flv m4v mpg mpeg 3gp mp3 wav flac aac ogg opus m4a wma
  jpg jpeg png gif bmp webp heic tif tiff txt md srt vtt csv json pdf epub docx xlsx pptx odt ods odp rtf`);

/** How risky is it to open this file? Returns { level: 'low' | 'medium' | 'high', ext, reasons } */
export function fileRisk(fileName) {
  const parts = fileName.toLowerCase().split('.').map((part) => part.trim());
  const ext = parts.length > 1 ? parts.at(-1) : '';
  const disguise = parts.length > 2 ? parts.at(-2) : '';
  if (DANGEROUS.has(ext)) {
    const reasons = [`.${ext} files can run programs on your computer. Only open it if you trust the publisher.`];
    if (COMMON.has(disguise)) {
      reasons.unshift(`It pretends to be a .${disguise} file, but it is really a .${ext} program. This is a common virus trick!`);
    }
    return { level: 'high', ext, reasons };
  }
  if (RISKY.has(ext)) {
    return { level: 'medium', ext, reasons: [`.${ext} files can hide programs or macros inside. Be careful with what you open.`] };
  }
  if (COMMON.has(ext)) return { level: 'low', ext, reasons: [] };
  return { level: 'medium', ext, reasons: [ext ? `.${ext} is a file type we do not know.` : 'This file has no type (no extension).'] };
}

/**
 * Adds Windows' "Mark of the Web", like browsers do for downloads. Windows SmartScreen will then
 * warn before running the file, and Office opens it in Protected View.
 */
export async function markAsDownloaded(filePath) {
  if (process.platform !== 'win32') return false;
  try {
    await fsp.writeFile(`${filePath}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
    return true;
  } catch {
    return false; // for example, USB sticks formatted as FAT32 cannot store the mark
  }
}

/** Scans one file with Microsoft Defender, which is built into Windows. */
export function scanWithDefender(filePath) {
  const exe = findDefender();
  if (!exe) return Promise.resolve({ status: 'unavailable', detail: 'Windows Defender was not found' });
  return new Promise((resolve) => {
    const args = ['-Scan', '-ScanType', '3', '-File', filePath];
    execFile(exe, args, { windowsHide: true, timeout: 15 * 60_000 }, (err, stdout) => {
      const exitCode = err ? err.code : 0;
      if (exitCode === 2 || /found [1-9]\d* threat/i.test(String(stdout))) {
        resolve({ status: 'threat', detail: String(stdout).trim() });
      } else if (exitCode === 0) {
        resolve({ status: 'clean' });
      } else {
        resolve({ status: 'unavailable', detail: `Defender could not scan it (exit code ${exitCode})` });
      }
    });
  });
}

function findDefender() {
  if (process.platform !== 'win32') return null;
  const candidates = [path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Windows Defender', 'MpCmdRun.exe')];
  const platformDir = path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'Microsoft', 'Windows Defender', 'Platform');
  try {
    const versions = fs.readdirSync(platformDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    candidates.push(...versions.map((version) => path.join(platformDir, version, 'MpCmdRun.exe')));
  } catch {
    // no Platform folder: fine, try the other location
  }
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}
