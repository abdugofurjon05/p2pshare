// Messages between two peers over a WebRTC data channel (or anything that behaves like one).
//
// One message = [4 bytes: header length][header as JSON text][body bytes]
// Data channels only carry small messages (Chrome: at most 256 KB), so every message is cut into
// fragments of up to 64 KB:  [1 byte: 1 = last fragment, 0 = more coming][up to 64 KB of the message]
//
// A request has an "id". The answer has "re" = that id, so many requests can run at the same time.
import { encoder, decoder, concatBytes } from './bytes.js';

const FRAGMENT_SIZE = 64 * 1024;
const MAX_MESSAGE = 16 * 1024 * 1024; // protection: refuse messages bigger than 16 MB
const HIGH_WATER = 1024 * 1024; // pause sending while this much data is still waiting to go out
const LOW_WATER = 256 * 1024; // (measured in Chrome: a small buffer is faster than a big one)

export class Channel {
  #transport;
  #handlers = { request: [], close: [] };
  #pending = new Map(); // our requests that wait for an answer
  #nextId = 1;
  #inFlight = 0; // their requests that we are still answering
  #fragments = [];
  #fragmentBytes = 0;
  #sendQueue = Promise.resolve();

  constructor(transport, { label = 'peer', requestTimeout = 60_000, maxInFlight = 16 } = {}) {
    this.#transport = transport;
    this.label = label;
    this.closed = false;
    this.requestTimeout = requestTimeout;
    this.maxInFlight = maxInFlight;
    transport.binaryType = 'arraybuffer';
    transport.bufferedAmountLowThreshold = LOW_WATER;
    transport.addEventListener('message', (event) => this.#onFragment(event.data));
    transport.addEventListener('close', () => this.close());
  }

  /** event: "request" (header, body, reply) or "close" (error?) */
  on(event, handler) {
    this.#handlers[event].push(handler);
    return this;
  }

  /** Sends a request and waits for the answer. Rejects if the peer answers with an error. */
  request(header, timeout = this.requestTimeout) {
    if (this.closed) return Promise.reject(new Error('connection is closed'));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error('did not answer in time'));
      }, timeout);
      this.#pending.set(id, { resolve, reject, timer });
      this.#send({ ...header, id }).catch((err) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(err);
      });
    });
  }

  close(err) {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(err ?? new Error('connection closed'));
    }
    this.#pending.clear();
    try {
      this.#transport.close();
    } catch {
      // it was already closed
    }
    for (const handler of this.#handlers.close) handler(err);
  }

  #send(header, body = new Uint8Array(0)) {
    const json = encoder.encode(JSON.stringify(header));
    const message = new Uint8Array(4 + json.length + body.byteLength);
    new DataView(message.buffer).setUint32(0, json.length);
    message.set(json, 4);
    message.set(body, 4 + json.length);
    // One message at a time, so the fragments of two messages never get mixed up.
    const job = this.#sendQueue.then(() => this.#sendFragments(message));
    this.#sendQueue = job.catch(() => {});
    return job;
  }

  async #sendFragments(message) {
    for (let offset = 0; offset < message.length; offset += FRAGMENT_SIZE) {
      if (this.closed) throw new Error('connection is closed');
      if (this.#transport.bufferedAmount > HIGH_WATER) await this.#waitForDrain();
      const end = Math.min(offset + FRAGMENT_SIZE, message.length);
      const fragment = new Uint8Array(1 + end - offset);
      fragment[0] = end === message.length ? 1 : 0;
      fragment.set(message.subarray(offset, end), 1);
      this.#transport.send(fragment);
    }
  }

  // Wait until most of the queued data has really been sent (otherwise memory fills up).
  #waitForDrain() {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (this.closed) finish(new Error('connection is closed'));
        else if (this.#transport.bufferedAmount <= LOW_WATER) finish();
      };
      const finish = (err) => {
        this.#transport.removeEventListener('bufferedamountlow', check);
        clearInterval(timer);
        if (err) reject(err);
        else resolve();
      };
      this.#transport.addEventListener('bufferedamountlow', check);
      const timer = setInterval(check, 200); // in case the event was missed
    });
  }

  #onFragment(data) {
    if (this.closed) return;
    if (!(data instanceof ArrayBuffer) || data.byteLength < 1) return this.close(new Error('sent a broken message'));
    const fragment = new Uint8Array(data);
    if (fragment[0] > 1) return this.close(new Error('sent a broken message'));
    this.#fragmentBytes += fragment.length - 1;
    // Protection: a bad peer could send fragments forever to fill up our memory.
    if (this.#fragmentBytes > MAX_MESSAGE) return this.close(new Error('sent a message that is too big'));
    this.#fragments.push(fragment.subarray(1));
    if (fragment[0] === 0) return;
    const message = concatBytes(this.#fragments, this.#fragmentBytes);
    this.#fragments = [];
    this.#fragmentBytes = 0;
    this.#onMessage(message);
  }

  #onMessage(message) {
    let header;
    let body;
    try {
      const headerLength = new DataView(message.buffer, message.byteOffset, 4).getUint32(0);
      if (headerLength > message.length - 4) throw new Error('bad header length');
      header = JSON.parse(decoder.decode(message.subarray(4, 4 + headerLength)));
      if (header === null || typeof header !== 'object' || typeof header.type !== 'string') throw new Error('bad header');
      body = message.subarray(4 + headerLength);
    } catch {
      return this.close(new Error('sent a broken message'));
    }

    if (header.re !== undefined) {
      // An answer to one of our requests.
      const waiting = this.#pending.get(header.re);
      if (!waiting) return; // it came too late, we already gave up
      this.#pending.delete(header.re);
      clearTimeout(waiting.timer);
      if (header.type === 'error') {
        const err = new Error(String(header.message ?? 'answered with an error').slice(0, 200));
        err.code = String(header.code ?? '');
        waiting.reject(err);
      } else {
        waiting.resolve({ header, body });
      }
      return;
    }

    // A new request from the other side.
    if (!Number.isSafeInteger(header.id)) return this.close(new Error('sent a request without an id'));
    if (this.#inFlight >= this.maxInFlight) return this.close(new Error('sent too many requests at once'));
    this.#inFlight++;
    let answered = false;
    const reply = (answer, answerBody) => {
      if (answered) return;
      answered = true;
      this.#send({ ...answer, re: header.id }, answerBody)
        .catch(() => {})
        .finally(() => this.#inFlight--);
    };
    for (const handler of this.#handlers.request) handler(header, body, reply);
  }
}
