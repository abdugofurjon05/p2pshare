// Settings to check before you give the extension to other people.

// Trackers: the "phone book" servers that help peers find each other. After you put your tracker
// online, put its address here (it starts with wss://), so new users can find each other right away.
// Users can still change the list in Settings.
export const DEFAULT_TRACKERS = ['ws://localhost:8080'];

// STUN servers tell a browser its public internet address, so peers behind home routers can connect.
// For very strict networks, a TURN relay server can be added here later, like this:
//   { urls: 'turn:turn.example.com:3478', username: '...', credential: '...' }
export const ICE_SERVERS = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];

// How many peers may download from you at the same time.
export const MAX_UPLOAD_PEERS = 16;
