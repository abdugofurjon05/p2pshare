# p2pshare command line (old version 0.1)

> **This is the old version.** The main app is now the **Chrome extension**, which works across the internet. See [../README.md](../README.md).
> To use this old version, open your terminal in this `cli` folder.

Share files directly between computers. There is **no central server**. Every computer is a *peer*: it downloads files and also shares them with others.

> **Version 0.1** works on one PC, or between PCs on the same Wi-Fi or home network.

## How it works

```
   Alice (has the file)        Bob (downloaded it, now shares it too)
          │ chunks 1, 3, 5...          │ chunks 2, 4, 6...
          └─────────────┬──────────────┘
                        ▼
                      Carol (downloads from both at the same time)
```

1. **Share:** the file is cut into 1 MB **chunks**. Each chunk gets a **fingerprint** (a SHA-256 hash). The list of fingerprints is called the **manifest**. The publisher signs the manifest with their private key.
2. **File ID:** this is the fingerprint of the manifest. You give it to your friends.
3. **Download:** your computer asks peers for the manifest, then for the chunks. It asks several peers at the same time.
4. **Check:** every chunk is checked against its fingerprint. A peer that sends a bad chunk is banned.
5. **Share again:** after you download a file, you share it too. The more people have it, the faster downloads get.

## Security

| Danger | Protection |
|---|---|
| A peer sends a fake or broken chunk | Every chunk is checked against its fingerprint, and bad peers are banned |
| A peer sends a fake manifest | The manifest must match the file ID exactly |
| Someone pretends to be a publisher you trust | Manifests are signed (Ed25519). Nobody can fake a signature without the publisher's private key |
| The file contains a virus | Windows Defender scans every download. If it finds a threat, the file is deleted and blocked |
| A program pretends to be a video (`movie.mp4.exe`) | Risky file types are detected and you see a clear warning |
| You open a downloaded program by mistake | Downloads get the Windows "Mark of the Web", so SmartScreen warns you before the program runs |
| A file name like `..\..\Windows\evil.dll` | File names are cleaned, so a file can only be saved in your downloads folder |
| A peer tries to read other files on your PC | Peers can only ask for shared files by their ID, never by path |
| A peer floods you with huge messages | Messages over 16 MB are refused and that peer is disconnected |
| Files or publishers you know are bad | Your block list. Blocked files are never downloaded or shared again |

**Honest note:** no system can promise that a file is 100% safe. p2pshare shows you *who* published a file and scans it with antivirus. Only open programs from publishers you trust.

## Try it on one computer

You need [Node.js](https://nodejs.org) 20 or newer and **two terminals** open in this folder. In VS Code, click **+** in the terminal panel to open the second one.

The `--data` folder decides who you are: `--data demo\alice` makes you Alice and `--data demo\bob` makes you Bob, in any terminal.

**Terminal 1: Alice shares this README file and goes online.** Copy these lines exactly as they are:

```powershell
.\p2pshare --data demo\alice share README.md
.\p2pshare --data demo\alice start
```

**Terminal 2: Bob asks Alice what she shares.**

```powershell
.\p2pshare --data demo\bob browse --peer 127.0.0.1:7001
```

`browse` prints a ready-made `get` command for each file. Copy that line, run it, and Bob downloads the file into `demo\bob\downloads`.

**To share one of your own files**, type `.\p2pshare --data demo\alice share` and a space. Then drag the file into the terminal (this pastes its path) and press Enter. This works even while `start` is running.

**To stop `start`**, press **Ctrl+C**. If it asks `Terminate batch job (Y/N)?`, type `Y` and press Enter.

> In the help text, words in `<angle brackets>` are placeholders. Replace them with real values, and don't type the `<` and `>`.

## Try it with two computers on the same Wi-Fi

1. Copy this folder to both computers. Both need Node.js.
2. On computer A, type `.\p2pshare share` and a space, drag a file into the terminal, and press Enter. Then run `.\p2pshare start`.
   `start` prints addresses like `192.168.1.20:7001`. If Windows Firewall asks, allow Node.js on **Private networks**.
3. On computer B, run `.\p2pshare browse --peer 192.168.1.20:7001` with the address that computer A printed. Then copy and run the `get` command that it prints.
   The file is saved in `Downloads\p2pshare`.

Without `--data`, your keys and your list of shared files are kept in `%APPDATA%\p2pshare`. Keep `identity.json` secret: it is your publisher signature.

Run `.\p2pshare help` to see all commands (`share`, `start`, `list`, `unshare`, `browse`, `get`, `whoami`, `trust`, `block`).

## Run the tests

```powershell
npm test
```

The tests start several peers on this computer, including fake "attacker" peers, and check that every protection works.

## Code map

| File | What it does |
|---|---|
| `src/cli.js` | The commands you type |
| `src/manifest.js` | Cuts files into chunks, fingerprints and signs them, and checks manifests from other peers |
| `src/downloader.js` | Downloads from many peers at once and checks every chunk |
| `src/server.js` | Answers requests from other peers |
| `src/protocol.js` | How messages travel over the network (TCP) |
| `src/safety.js` | File name cleaning, risky file types, Mark of the Web, and the Defender scan |
| `src/crypto.js` | Fingerprints and signatures |
| `src/store.js` | Saves your keys, your shared files, and your trusted and blocked lists |

## What v0.1 cannot do yet

- **You have to type the peer's address.** Peers are not found automatically yet.
- **It only works on the same network.** Most home routers block incoming connections from the internet (this is called NAT).
- **Connections are not encrypted yet.** People on your network could see *what* you download. They cannot change it, because the fingerprints would catch that.
- **There is no resume.** If a download stops, it starts again from the beginning.
- **It is command line only.** There is no window app yet.

## Roadmap

1. **Find peers automatically** on the same Wi-Fi, and let peers tell each other about other peers.
2. **Encrypt connections.**
3. **Build a real Windows app**: a window instead of commands, packaged as an installer (.exe).
4. **Work across the internet**: a DHT (a "phone book" shared by all peers) and NAT traversal, probably using libp2p.
5. **Put a website on Vercel**: a landing page, a download button for the Windows app, and help pages.
   Vercel only runs websites and short functions. It cannot be a peer, and it should not store files, because that would make it a central server again.
6. **Make a Chrome extension** that talks to the p2pshare app running on your own computer through a small local API, for example to download a p2pshare link with one click.
   Chrome extensions cannot open these direct peer-to-peer connections by themselves.
