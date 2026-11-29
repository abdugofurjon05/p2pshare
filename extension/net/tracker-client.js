// The connection to one tracker (a "phone book" server). It reconnects by itself when the
// connection drops, waiting a little longer after each failed try.
import { randomHex } from '../lib/bytes.js';

export class TrackerClient {
  /**
   * region       -> our time zone, so the tracker can find peers close to us
   * sharedFiles  -> function that returns the IDs of the files we share
   * onSignal     -> called with (tracker, from, data) when another peer sends us a message
   * onChange     -> called when we connect or disconnect
   */
  constructor(url, { region, sharedFiles, onSignal, onChange }) {
    this.url = url;
    this.region = region;
    this.sharedFiles = sharedFiles;
    this.onSignal = onSignal;
    this.onChange = onChange;
    this.connected = false;
    this.peerId = null;
    this.stopped = false;
    this.delay = 1000;
    this.waiting = new Map();
    this.open();
  }

  open() {
    if (this.stopped) return;
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch {
      return this.retry();
    }
    this.ws = ws;
    // A new random ID for every connection. It is not linked to your publisher ID, and after a short
    // network problem the tracker never refuses us because it still remembers our old connection.
    const peerId = randomHex(16);
    ws.addEventListener('open', () => {
      this.peerId = peerId;
      this.connected = true;
      this.delay = 1000;
      this.send({ type: 'hello', peerId, region: this.region });
      this.announce();
      this.onChange();
    });
    ws.addEventListener('message', (event) => this.onMessage(event.data));
    ws.addEventListener('close', () => {
      this.connected = false;
      for (const { reject } of this.waiting.values()) reject(new Error('lost the connection to the tracker'));
      this.waiting.clear();
      this.onChange();
      this.retry();
    });
  }

  retry() {
    if (this.stopped) return;
    this.timer = setTimeout(() => this.open(), this.delay);
    this.delay = Math.min(this.delay * 2, 30_000); // wait longer after each failed try
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.ws?.close();
  }

  send(message) {
    if (!this.connected || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  /** Tells the tracker which files we share (the whole list, every time it changes). */
  announce() {
    this.send({ type: 'announce', files: this.sharedFiles() });
  }

  /** Asks who shares a file. The tracker answers with the closest peers first. */
  async find(fileId) {
    const rid = randomHex(8);
    const answer = this.#wait(`find:${rid}`, 8000);
    this.send({ type: 'find', rid, fileId });
    const { peers } = await answer;
    return Array.isArray(peers) ? peers : [];
  }

  /** Sends our WebRTC "offer" to a peer and waits for its "answer". */
  async exchange(to, data) {
    const answer = this.#wait(`conn:${data.connId}`, 15_000);
    this.send({ type: 'signal', to, data });
    const reply = await answer;
    if (reply.from !== to) throw new Error('got an answer from the wrong peer');
    return reply;
  }

  /** Delivers an answer that someone is waiting for (used for WebRTC answers). */
  settle(key, outcome, value) {
    const waiter = this.waiting.get(key);
    if (!waiter) return;
    this.waiting.delete(key);
    waiter[outcome](value);
  }

  #wait(key, timeout) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(key);
        reject(new Error('the tracker did not answer in time'));
      }, timeout);
      this.waiting.set(key, {
        resolve: (value) => (clearTimeout(timer), resolve(value)),
        reject: (err) => (clearTimeout(timer), reject(err)),
      });
    });
  }

  onMessage(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message?.type === 'peers') {
      this.settle(`find:${message.rid}`, 'resolve', message);
    } else if (message?.type === 'signal') {
      this.onSignal(this, message.from, message.data);
    } else if (message?.type === 'error') {
      if (message.rid) this.settle(`find:${message.rid}`, 'reject', new Error(String(message.message ?? 'tracker error')));
      if (message.connId) this.settle(`conn:${message.connId}`, 'reject', new Error('that peer went offline'));
    }
  }
}
