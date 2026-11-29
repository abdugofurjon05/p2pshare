// Protection against dangerous files and dangerous text.
// A fingerprint proves that a file was not changed on its way to you. It cannot prove that the file
// is harmless: if the publisher shared a virus, you get a perfectly verified virus. So we add layers.

// Invisible characters: control codes, zero-width characters and "text direction" marks.
// Example trick: Windows displays "photo‮gnp.exe" as "photoexe.png".
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g;

/** Makes text that came from a stranger safe to show. */
export function printable(text, maxLength = 200) {
  const clean = String(text ?? '').replace(INVISIBLE, '');
  return clean.length > maxLength ? `${clean.slice(0, maxLength)}…` : clean;
}

/** Turns a file name chosen by a stranger into a safe file name. */
export function safeFileName(name) {
  let n = String(name ?? '').normalize('NFC').replace(INVISIBLE, '');
  n = n.split(/[\\/]/).pop(); // "..\..\Windows\evil.dll" -> "evil.dll"
  n = n.replace(/[<>:"|?*~]/g, '_'); // characters Windows (or Chrome) does not allow
  n = n.replace(/\s+/g, ' ').trim(); // "movie.mp4                .exe" hides the real file type
  n = n.replace(/[. ]+$/, ''); // Windows silently removes dots and spaces at the end
  n = n.replace(/^[. ]+/, ''); // no hidden files like ".config"
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) n = `_${n}`; // special Windows device names
  if (!n) n = 'download';
  if (n.length > 180) {
    const ext = extensionOf(n).slice(0, 20);
    n = n.slice(0, 180 - ext.length) + ext;
  }
  return n;
}

function extensionOf(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot) : '';
}

const words = (text) => new Set(text.trim().split(/\s+/));

// Opening one of these runs code on your computer.
const DANGEROUS = words(`exe msi msix msixbundle appx appxbundle msp bat cmd com scr pif cpl ps1 psm1 vbs vbe
  js jse wsf wsh hta lnk url scf dll sys ocx jar reg msc inf chm iso img vhd vhdx application appref-ms
  gadget xll apk dmg pkg app sh deb rpm crx xpi`);
// These can hide programs or macros inside.
const RISKY = words('zip rar 7z tar gz tgz bz2 xz cab docm dotm xlsm xltm xlam pptm potm ppsm html htm xhtml mht mhtml svg one');

const KINDS = {
  video: words('mp4 mkv avi mov wmv webm flv m4v mpg mpeg 3gp'),
  audio: words('mp3 wav flac aac ogg oga opus m4a wma'),
  image: words('jpg jpeg png gif bmp webp heic heif tif tiff avif'),
  document: words('txt md srt vtt csv json pdf epub docx xlsx pptx odt ods odp rtf'),
};

// Videos, music and pictures that Chrome can play or show by itself. (No SVG or HTML: those can contain code.)
const MEDIA_TYPES = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime', ogv: 'video/ogg',
  mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', avif: 'image/avif',
};

/** The media type ("video/mp4", "image/png", ...) of a file that can be played inside p2pshare, or null. */
export function mediaType(fileName) {
  const ext = extensionOf(String(fileName).toLowerCase()).slice(1);
  return Object.hasOwn(MEDIA_TYPES, ext) ? MEDIA_TYPES[ext] : null;
}

/** "video", "audio", "image", "document", "archive", "program" or "other" */
export function fileKind(fileName) {
  const ext = extensionOf(String(fileName).toLowerCase()).slice(1);
  if (DANGEROUS.has(ext)) return 'program';
  if (RISKY.has(ext)) return 'archive';
  for (const [kind, extensions] of Object.entries(KINDS)) if (extensions.has(ext)) return kind;
  return 'other';
}

/** How risky is it to open this file? -> { level: 'low' | 'medium' | 'high', ext, reasons } */
export function fileRisk(fileName) {
  const parts = String(fileName).toLowerCase().split('.').map((part) => part.trim());
  const ext = parts.length > 1 ? parts.at(-1) : '';
  const disguise = parts.length > 2 ? parts.at(-2) : '';
  const isCommon = (e) => Object.values(KINDS).some((set) => set.has(e));
  if (DANGEROUS.has(ext)) {
    const reasons = [`.${ext} files can run programs on your computer. Only open it if you trust the publisher.`];
    if (isCommon(disguise)) {
      reasons.unshift(`It pretends to be a .${disguise} file, but it is really a .${ext} program. This is a common virus trick!`);
    }
    return { level: 'high', ext, reasons };
  }
  if (RISKY.has(ext)) {
    return { level: 'medium', ext, reasons: [`.${ext} files can hide programs or macros inside. Be careful with what you open.`] };
  }
  if (isCommon(ext)) return { level: 'low', ext, reasons: [] };
  return { level: 'medium', ext, reasons: [ext ? `.${ext} is a file type we do not know.` : 'This file has no type (no extension).'] };
}
