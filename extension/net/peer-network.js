// Direct connections to other peers with WebRTC (they work across the world and are always encrypted).
// The tracker only carries the two short messages the browsers need to find a way to each other:
// an "offer" from the downloader and an "answer" from the peer who has the file.
import { Channel } from '../lib/channel.js';
import { isHex, randomHex } from '../lib/bytes.js';

const MAX_PENDING_PER_PEER = 2; // one stranger cannot take all our upload places

export class PeerNetwork {
  #iceServers;
  #maxUploads;
  #onUpload;
  #onChange;
  #uploads = new Set(); // open channels of peers that download from us
  #pending = 0; // connections we are still setting up for others
  #pendingFrom = new Map(); // peer -> how many of those are for that peer

  /**
   * iceServers -> STUN (and later TURN) servers
   * maxUploads -> how many peers may download from us at the same time
   * onUpload   -> called with the Channel of every peer that connects to download from us
   * onChange   -> called when the number of uploads changes
   */
  constructor({ iceServers, maxUploads, onUpload, onChange }) {
    this.#iceServers = iceServers;
    this.#maxUploads = maxUploads;
    this.#onUpload = onUpload;
    this.#onChange = onChange;
  }

  get uploads() {
    return this.#uploads.size;
  }

  /** Connects to another peer, to download from it. */
  async connect(tracker, remoteId, label) {
    const pc = new RTCPeerConnection({ iceServers: this.#iceServers });
    const dataChannel = pc.createDataChannel('p2pshare');
    const connId = randomHex(8);
    try {
      await pc.setLocalDescription(await pc.createOffer());
      await iceGathered(pc);
      const { data } = await tracker.exchange(remoteId, { kind: 'offer', connId, sdp: pc.localDescription.sdp });
      if (data.kind === 'busy') throw new Error('this peer is busy right now');
      if (typeof data.sdp !== 'string') throw new Error('sent a broken answer');
      await pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
      await channelOpen(dataChannel, 15_000);
    } catch (err) {
      pc.close();
      throw err;
    }
    const channel = new Channel(dataChannel, { label });
    watch(pc, channel);
    return channel;
  }

  /** A message from another peer, passed on by a tracker. It comes from a stranger: check everything. */
  handleSignal(tracker, from, data) {
    if (!isHex(from, 32) || data === null || typeof data !== 'object' || !isHex(data.connId, 16)) return;
    if (data.kind === 'offer' && typeof data.sdp === 'string' && data.sdp.length < 50_000) {
      this.#accept(tracker, from, data);
    } else if (data.kind === 'answer' || data.kind === 'busy') {
      tracker.settle(`conn:${data.connId}`, 'resolve', { from, data });
    }
  }

  // Another peer wants to download from us.
  async #accept(tracker, from, { connId, sdp }) {
    const busy = () => tracker.send({ type: 'signal', to: from, data: { kind: 'busy', connId } });
    if (this.#uploads.size + this.#pending >= this.#maxUploads) return busy();
    if ((this.#pendingFrom.get(from) ?? 0) >= MAX_PENDING_PER_PEER) return busy();
    this.#pending++;
    this.#pendingFrom.set(from, (this.#pendingFrom.get(from) ?? 0) + 1);
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      this.#pending--;
      const left = this.#pendingFrom.get(from) - 1;
      if (left > 0) this.#pendingFrom.set(from, left);
      else this.#pendingFrom.delete(from);
    };

    const pc = new RTCPeerConnection({ iceServers: this.#iceServers });
    const giveUp = setTimeout(() => {
      settle();
      pc.close();
    }, 30_000); // the peer must connect within 30 seconds
    let accepted = false;
    pc.addEventListener('datachannel', ({ channel: dataChannel }) => {
      if (accepted) return dataChannel.close(); // only one data channel per connection
      accepted = true;
      const channel = new Channel(dataChannel, { label: `peer #${from.slice(0, 4)}`, maxInFlight: 8 });
      this.#onUpload(channel);
      watch(pc, channel);
      const opened = () => {
        clearTimeout(giveUp);
        settle();
        this.#uploads.add(channel);
        this.#onChange();
      };
      if (dataChannel.readyState === 'open') opened();
      else dataChannel.addEventListener('open', opened, { once: true });
      channel.on('close', () => {
        clearTimeout(giveUp);
        settle();
        this.#uploads.delete(channel);
        this.#onChange();
      });
    });

    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await iceGathered(pc);
      tracker.send({ type: 'signal', to: from, data: { kind: 'answer', connId, sdp: pc.localDescription.sdp } });
    } catch {
      clearTimeout(giveUp);
      settle();
      pc.close();
    }
  }
}

function watch(pc, channel) {
  channel.on('close', () => pc.close());
  pc.addEventListener('connectionstatechange', () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') channel.close(new Error('the connection was lost'));
  });
}

// Wait (at most 3 seconds) until the browser has found all the ways it can be reached.
function iceGathered(pc, timeout = 3000) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const finish = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => pc.iceGatheringState === 'complete' && finish();
    const timer = setTimeout(finish, timeout);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

function channelOpen(dataChannel, timeout) {
  return new Promise((resolve, reject) => {
    if (dataChannel.readyState === 'open') return resolve();
    const timer = setTimeout(() => reject(new Error('could not connect (a firewall or router may block it)')), timeout);
    dataChannel.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
    dataChannel.addEventListener('close', () => {
      clearTimeout(timer);
      reject(new Error('the connection was closed'));
    }, { once: true });
  });
}
