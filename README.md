# p2pshare

A Chrome extension to share files **directly between browsers, anywhere in the world**. No server stores your files. Every piece is checked, so nobody can slip in a changed or fake file.

> **Version 0.4:** the Chrome extension and the tracker. The old command-line version (v0.1, same network only) is in [`cli/`](cli/).

## What you can do

- **Share** any file and get a link like `p2pshare:3fa29c…`. Send the link to anyone. Several files at once, or drop them anywhere on the big page.
- **Download** a file from that link. It comes from several people at the same time, the closest and fastest first.
- **Play videos and music, and look at pictures**, right inside p2pshare, without saving them first. They play in a locked sandbox (see Security).
- **Pause and resume** downloads. If nobody who has the file is online, the download **waits** and continues by itself later, even after Chrome restarts.
- **Right-click a p2pshare link** on any web page (or select text that contains one) and choose **Download with p2pshare**.
- See the number of running downloads on the toolbar icon, and get a **notification** when a download is finished.
- See how much you **sent to others**. Turn **sharing off** for a file without deleting it.
- **Trust** publishers you know, and **block** files or publishers you do not want.

## How it works

```
             ┌──────────── Tracker (a "phone book") ─────────────┐
             │  "Who has file 3fa2…?"  →  "Alice, Tashkent, ..." │
             └──────▲─────────────────────────────────────▲──────┘
                    │ only small messages, never files    │
                    │                                     │
   Alice's browser ◄════ WebRTC: direct and encrypted ════► Bob's browser
   (shares the file)      the file pieces travel here       (downloads it)
```

1. **Share:** your file is cut into 1 MB **pieces**. Every piece gets a **fingerprint** (a SHA-256 hash). The list of fingerprints (the **manifest**) is signed with your private key. You get a link like `p2pshare:3fa29c…`.
2. **Find:** Bob pastes the link. His extension asks the **tracker** who has the file. The tracker answers with the peers **closest to Bob first** (it compares time zones).
3. **Connect:** the two browsers connect **directly** with WebRTC. STUN servers help them get through home routers, and WebRTC connections are always encrypted.
4. **Download:** pieces come from several peers at the same time. The extension measures the **ping** to each peer, and the fastest peers send the most.
5. **Check:** every piece, and then the whole file, is checked against the fingerprints. A peer that sends bad data is banned.
6. **Share again:** like in BitTorrent, Bob shares the pieces he has **while he is still downloading**, and the whole file afterwards. The more people have it, the faster it gets.

If nobody who has the file is online, the download **waits** and keeps trying by itself, even after Chrome restarts. It continues from where it stopped.

## Install the extension

1. Run `npm install` once in this folder.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and choose the **`extension`** folder.
5. Click the puzzle icon 🧩 in the toolbar and pin **p2pshare**.

Click the p2pshare icon to open the popup. The **⤢** button opens it in a big tab, like MetaMask's "expand view". On the big page, you can drop files anywhere to share them.

## Try it on one computer

1. Start the tracker in a terminal, and keep it running:
   ```powershell
   npm run tracker
   ```
2. You need two "people". In Chrome, open the profile menu (your picture, top right), click **Add**, and create a second profile. Load the extension in that profile too (steps 2-5 above).
3. **Profile 1:** p2pshare → **Share a file** → choose a file → **Copy link**.
4. **Profile 2:** p2pshare → **Download** → paste the link → **Get file**. Then click **Save**.

## Put the tracker online (to share with anyone in the world)

The extension already works across the internet. It only needs a tracker that everyone can reach. Right now the tracker runs on your PC (`ws://localhost:8080`), so only your own computer can use it.

1. Choose a host that keeps a Node.js program running all the time and supports WebSockets. Examples: Render, Fly.io, Railway, or a small VPS.
2. Connect the host to your GitHub repository and use these settings:
   - **Build command:** `npm ci --omit=dev`
   - **Start command:** `npm run tracker`
   - **Environment variable:** `TRUST_PROXY=1`. The host's proxy then tells the tracker each peer's real address.
3. The host gives you an address like `https://my-tracker.example.com`. Open it in a browser: it should say *"p2pshare tracker is running"*.
4. Your tracker address is the same, with `wss://` instead of `https://`. Put it in `extension/config.js` (`DEFAULT_TRACKERS`) and reload the extension. Everyone who installs the extension will then find each other automatically. You can also paste the address in **Settings → Trackers**.

Vercel works well for the project's website. It is not a good home for the tracker: Vercel closes WebSocket connections after a few minutes, and every copy of the server has its own memory, so peers on different copies could not find each other.

## Security

| Danger | Protection |
|---|---|
| A peer sends a fake or broken piece | Every piece is checked against its fingerprint, and that peer is banned |
| A peer sends a fake manifest | The manifest must match the file ID exactly |
| Someone pretends to be a publisher you trust | Manifests are signed with Ed25519. Your private key is "not extractable": the browser signs with it, but no code (not even this extension's own) can read it |
| A publisher lies about the file's SHA-256 to fool a VirusTotal check | After downloading, the whole file is fingerprinted again |
| The file contains a virus | When you save, Chrome's download protection checks it and Windows scans it with your antivirus. There is a **VirusTotal** button for every download |
| A program pretends to be a video (`movie.mp4.exe`) | It is detected, you see a red warning, and you must click **Save anyway** |
| A file name like `..\..\Windows\evil.dll` | File names are cleaned before saving |
| A file name that tries to run code in the extension | Names are only ever shown as plain text, never as HTML |
| A video or picture made to attack the browser | Videos, music and pictures play in a **sandbox**: a page with its own private origin that cannot reach the extension, your keys or your files. Files that can contain code (like SVG or HTML) are never played |
| Someone listens to your connection | WebRTC connections are always encrypted |
| A stranger floods you with connection requests | At most 16 peers download from you at the same time, and one peer can take at most 2 of those places |
| Floods and giant messages | Size limits everywhere. The tracker limits how fast each peer can send, and allows at most 20 connections per internet address |
| Files or publishers you know are bad | Your block list: blocked files are never downloaded or shared |

**Honest note:** no system can promise that a file is 100% safe. p2pshare shows you *who* published a file and helps you check it. Only open programs from publishers you trust.

## Permissions (what the extension may do, and why)

| Permission | Why p2pshare needs it |
|---|---|
| `offscreen` | To run the engine in a hidden page, so files are shared even when the popup is closed |
| `downloads` | To save a file to your Downloads folder when you click **Save** |
| `unlimitedStorage` | Shared and downloaded files are kept inside Chrome, so others can download them from you |
| `notifications` | To tell you when a download is finished (you can turn this off in Settings) |
| `contextMenus` | For the right-click menu **Download with p2pshare** |

p2pshare does **not** ask to read or change the web pages you visit.

## Privacy

- **Peers** you connect with see your IP address. That is true for every peer-to-peer app.
- **The tracker** sees your IP address, the IDs of the files you share, and your time zone (for example `Asia/Tashkent`). The time zone is how it finds peers close to you. It never sees the files themselves, and it does not log addresses.
- Your peer ID is new for every tracker connection, and it is not linked to your publisher ID.

## What does not work yet

- **A public tracker:** see "Put the tracker online" above.
- **Very strict networks** (some offices and mobile networks) block direct connections. These need a TURN relay server, which can be added in `extension/config.js` once you have one.
- **Chrome must be open** for your files to be shared.
- **It is not in the Chrome Web Store yet:** for now you install it with "Load unpacked".

## For developers

```powershell
npm install
npm test                          # 27 tests: extension core, tracker, old CLI
npx playwright install chromium   # only once
npm run test:e2e                  # real browsers send files to each other over WebRTC
npm run tracker                   # start a tracker on port 8080 (or the PORT variable)
```

| Folder / file | What it does |
|---|---|
| `extension/manifest.json` | Tells Chrome what the extension is and which permissions it needs |
| `extension/config.js` | Settings to check before you share the extension: default trackers, STUN/TURN servers |
| `extension/background.js` | Starts the engine. Toolbar number, notifications and the right-click menu |
| `extension/viewer.html`, `viewer.js` | The sandbox that plays videos and music and shows pictures |
| `extension/engine.js` | The engine: a hidden page that shares and downloads, and keeps track of everything |
| `extension/net/tracker-client.js` | The connection to a tracker (reconnects by itself) |
| `extension/net/peer-network.js` | Direct WebRTC connections to other peers |
| `extension/ui.js`, `popup.html`, `app.html`, `styles.css` | The popup and the big view |
| `extension/storage.js` | Saves settings (IndexedDB) and file pieces (the browser's private file system) |
| `extension/lib/` | Code shared with the tests: fingerprints and signatures, manifests, messages, downloading and sharing pieces, closest peers, links, safety |
| `extension/vendor/noble-hashes/` | A copy of the audited SHA-256 code from `@noble/hashes` (`npm run vendor` updates it) |
| `tracker/server.js` | The tracker ("phone book") |
| `test/` | The tests |
| `cli/` | The old command-line version (v0.1) |
