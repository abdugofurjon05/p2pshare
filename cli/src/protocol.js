// How peers talk to each other over the internet (TCP).
//
// Every message looks like this:
//   [4 bytes: length of the rest][4 bytes: header length][header as JSON text][body: raw bytes, optional]
//
// A request carries an "id". The answer carries "re" (the id it answers), so one connection can
// have many requests going at the same time.
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { DEFAULT_PORT, MAX_MESSAGE } from './config.js';

const EMPTY = Buffer.alloc(0);

export function encodeMessage(header, body = EMPTY) {
  const json = Buffer.from(JSON.stringify(header));
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32BE(4 + json.length + body.length, 0);
  prefix.writeUInt32BE(json.length, 4);
  return Buffer.concat([prefix, json, body]);
}

function decodeMessage(frame) {
  try {
    const headerLength = frame.readUInt32BE(0);
    if (headerLength > frame.length - 4) return null;
    const header = JSON.parse(frame.toString('utf8', 4, 4 + headerLength));
    if (header === null || typeof header !== 'object' || typeof header.type !== 'string') return null;
    return { header, body: frame.subarray(4 + headerLength) };
  } catch {
    return null;
  }
}

/**
 * Wraps a TCP socket.
 *   request(header)  sends a request and waits for its answer
 *   'request' event  (header, body, reply) when the other side asks us something
 *   'close' event    (error?) when the connection ends
 */
export class Connection extends EventEmitter {
  #buffers = [];
  #buffered = 0;
  #frameLength = null;
  #pending = new Map(); // our requests that are waiting for an answer
  #nextId = 1;
  #inFlight = 0; // their requests that we have not answered yet

  constructor(socket, { requestTimeout = 60_000, idleTimeout = 120_000, maxInFlight = 32 } = {}) {
    super();
    this.socket = socket;
    this.remote = `${socket.remoteAddress}:${socket.remotePort}`;
    this.label = this.remote;
    this.closed = false;
    this.requestTimeout = requestTimeout;
    this.maxInFlight = maxInFlight;
    socket.setNoDelay(true);
    socket.setTimeout(idleTimeout, () => this.close(new Error('connection was idle for too long')));
    socket.on('data', (data) => this.#onData(data));
    socket.on('error', (err) => this.close(err));
    socket.on('close', () => this.close());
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
      this.socket.write(encodeMessage({ ...header, id }));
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
    this.socket.destroy();
    this.emit('close', err);
  }

  // TCP delivers a stream of bytes in random-sized pieces. Collect them until a whole message is here.
  #onData(data) {
    this.#buffers.push(data);
    this.#buffered += data.length;
    while (!this.closed) {
      if (this.#frameLength === null) {
        if (this.#buffered < 4) return;
        const length = this.#take(4).readUInt32BE(0);
        // Protection: a bad peer could say "a 4 GB message is coming" to fill up our memory.
        if (length < 4 || length > MAX_MESSAGE) return this.close(new Error('sent a message that is too big'));
        this.#frameLength = length;
      }
      if (this.#buffered < this.#frameLength) return;
      const frame = this.#take(this.#frameLength);
      this.#frameLength = null;
      this.#onMessage(frame);
    }
  }

  #take(n) {
    const all = this.#buffers.length === 1 ? this.#buffers[0] : Buffer.concat(this.#buffers, this.#buffered);
    const rest = all.subarray(n);
    this.#buffers = rest.length ? [rest] : [];
    this.#buffered = rest.length;
    return all.subarray(0, n);
  }

  #onMessage(frame) {
    const message = decodeMessage(frame);
    if (!message) return this.close(new Error('sent a broken message'));
    const { header, body } = message;

    if (header.re !== undefined) {
      // An answer to one of our requests.
      const waiting = this.#pending.get(header.re);
      if (!waiting) return; // it came too late, we already gave up
      this.#pending.delete(header.re);
      clearTimeout(waiting.timer);
      if (header.type === 'error') {
        const err = new Error(String(header.message ?? 'answered with an error').slice(0, 200));
        err.code = header.code;
        waiting.reject(err);
      } else {
        waiting.resolve({ header, body });
      }
      return;
    }

    // A new request from the other side.
    if (!Number.isSafeInteger(header.id)) return this.close(new Error('sent a request without an id'));
    if (++this.#inFlight > this.maxInFlight) return this.close(new Error('sent too many requests at once'));
    let answered = false;
    const reply = (answer, answerBody) => {
      if (answered) return;
      answered = true;
      this.#inFlight--;
      if (!this.closed) this.socket.write(encodeMessage({ ...answer, re: header.id }, answerBody));
    };
    this.emit('request', header, body, reply);
  }
}

/** "192.168.1.20:7001" -> { host: '192.168.1.20', port: 7001 } */
export function parseAddress(text) {
  const s = String(text ?? '').trim();
  let host = s;
  let port = DEFAULT_PORT;
  const ipv6 = /^\[(.+)\](?::(\d+))?$/.exec(s);
  if (ipv6) {
    host = ipv6[1];
    if (ipv6[2]) port = Number(ipv6[2]);
  } else if (s.split(':').length === 2) {
    [host, port] = [s.slice(0, s.lastIndexOf(':')), Number(s.slice(s.lastIndexOf(':') + 1))];
  }
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`"${text}" is not a peer address. Use ip:port, for example 192.168.1.20:7001`);
  }
  return { host, port };
}

const FRIENDLY_ERRORS = {
  ECONNREFUSED: 'nobody is listening there (is "p2pshare start" running on that computer?)',
  ETIMEDOUT: 'no answer (wrong address, or blocked by a firewall?)',
  EHOSTUNREACH: 'that address cannot be reached from here',
  ENETUNREACH: 'that network cannot be reached from here',
  ENOTFOUND: 'unknown computer name',
};

export function connect(address, { timeout = 10_000, ...options } = {}) {
  const { host, port } = parseAddress(address);
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const fail = (reason) => {
      clearTimeout(timer);
      socket.destroy();
      reject(new Error(`could not connect: ${reason}`));
    };
    const timer = setTimeout(() => fail(FRIENDLY_ERRORS.ETIMEDOUT), timeout);
    const onError = (err) => fail(FRIENDLY_ERRORS[err.code] ?? err.code ?? err.message);
    socket.once('error', onError);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.off('error', onError);
      const connection = new Connection(socket, options);
      connection.label = String(address).trim();
      resolve(connection);
    });
  });
}
