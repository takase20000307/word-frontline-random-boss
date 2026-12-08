// Tests for word-frontline-pair-link.js with a simulated PeerJS server.
// Run: node tests/word-frontline-pair-link.test.cjs
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHub, DEFAULTS } = require('../word-frontline-pair-link.js');

// ---- simulated clock ----------------------------------------------------

function createClock() {
  let time = 0;
  let sequence = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimer(callback, delay) {
      const id = ++sequence;
      timers.set(id, { callback, at: time + Math.max(0, delay) });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    // Runs everything due within the next `ms`, in time order.
    advance(ms) {
      const end = time + ms;
      for (;;) {
        let nextId = 0;
        let next = null;
        for (const [id, timer] of timers) {
          if (timer.at <= end && (!next || timer.at < next.at || (timer.at === next.at && id < nextId))) {
            next = timer;
            nextId = id;
          }
        }
        if (!next) break;
        timers.delete(nextId);
        time = Math.max(time, next.at);
        next.callback();
      }
      time = end;
    }
  };
}

class Emitter {
  constructor() { this.handlers = {}; }
  on(type, handler) { (this.handlers[type] ||= []).push({ handler, once: false }); return this; }
  once(type, handler) { (this.handlers[type] ||= []).push({ handler, once: true }); return this; }
  off(type, handler) {
    this.handlers[type] = (this.handlers[type] || []).filter(item => item.handler !== handler);
    return this;
  }
  emit(type, ...args) {
    const list = [...(this.handlers[type] || [])];
    this.handlers[type] = (this.handlers[type] || []).filter(item => !item.once);
    for (const item of list) item.handler(...args);
    return list.length > 0;
  }
}

// ---- simulated PeerJS server, peers and data channels -------------------------

const LATENCY = 40;

function createNetwork(clock) {
  const network = {
    clock,
    clients: new Map(),   // id -> peer currently connected to the server
    held: new Map(),      // id -> [{ message, at }] waiting for that peer
    relayLog: [],         // every relay ("wfl") message the server forwarded
    directMode: 'ok',     // ok | fail | stall
    serverUp: true
  };

  network.deliver = (fromPeer, message) => {
    const forwarded = { ...message, src: fromPeer.id };
    if (forwarded.payload?.wfl) network.relayLog.push(forwarded);
    const target = network.clients.get(forwarded.dst);
    if (target) {
      clock.setTimer(() => {
        if (network.clients.get(forwarded.dst) === target) target.socket.emit('message', forwarded);
      }, LATENCY);
      return;
    }
    if (['LEAVE', 'EXPIRE'].includes(forwarded.type)) return;
    const list = network.held.get(forwarded.dst) || [];
    list.push({ message: forwarded, at: clock.now() });
    network.held.set(forwarded.dst, list);
  };

  // The real server sends EXPIRE to the sender once a held message is 5 s old.
  const expireLoop = () => {
    for (const [dst, list] of network.held) {
      if (!list.length || clock.now() - list[0].at < 5_000) continue;
      network.held.delete(dst);
      const senders = new Set(list.map(item => item.message.src));
      for (const src of senders) {
        const sender = network.clients.get(src);
        if (sender) {
          clock.setTimer(() => sender.socket.emit('message', { type: 'EXPIRE', src: dst, dst: src }), LATENCY);
        }
      }
    }
    clock.setTimer(expireLoop, 1_000);
  };
  clock.setTimer(expireLoop, 1_000);

  network.register = peer => {
    clock.setTimer(() => {
      if (peer.destroyed || peer.disconnected && !peer.reconnecting) return;
      if (!network.serverUp) {
        peer.reconnecting = false;
        peer.lostServer();
        return;
      }
      peer.reconnecting = false;
      network.clients.set(peer.id, peer);
      peer._open = true;
      peer.emit('open', peer.id);
      const held = network.held.get(peer.id) || [];
      network.held.delete(peer.id);
      for (const item of held) {
        clock.setTimer(() => peer.socket.emit('message', item.message), LATENCY);
      }
    }, LATENCY);
  };

  network.unregister = peer => {
    if (network.clients.get(peer.id) === peer) network.clients.delete(peer.id);
  };

  network.connectDirect = (fromPeer, remoteId, options) => {
    const local = new FakeChannel(remoteId, options);
    const target = network.clients.get(remoteId);
    // PeerJS sends an OFFER through the server first.
    network.deliver(fromPeer, { type: 'OFFER', dst: remoteId, payload: { type: 'data' } });
    if (!target) return local;
    const remote = new FakeChannel(fromPeer.id, options);
    local.partner = remote;
    remote.partner = local;
    fromPeer.channels.push(local);
    target.channels.push(remote);
    clock.setTimer(() => target.emit('connection', remote), LATENCY);
    const mode = network.directMode;
    if (mode === 'ok') {
      clock.setTimer(() => {
        if (!local.dead && !remote.dead) {
          remote.markOpen();
          local.markOpen();
        }
      }, 300);
    } else if (mode === 'fail') {
      clock.setTimer(() => {
        for (const channel of [local, remote]) {
          if (channel.dead) continue;
          channel.emit('error', Object.assign(new Error(`Negotiation of connection to ${channel.peer} failed.`), { type: 'negotiation-failed' }));
          channel.close();
        }
      }, 2_500);
    }
    return local;
  };

  return network;
}

class FakeChannel extends Emitter {
  constructor(remoteId, options = {}) {
    super();
    this.peer = remoteId;
    this.metadata = options.metadata;
    this.label = options.label || '';
    this.open = false;
    this.dead = false;
    this.partner = null;
    this.received = [];
  }

  markOpen() {
    if (this.dead || this.open) return;
    this.open = true;
    this.emit('open');
  }

  send(data) {
    if (!this.open) throw new Error('not open');
    const partner = this.partner;
    const copy = JSON.parse(JSON.stringify(data));
    clockRef.setTimer(() => {
      if (partner && partner.open && !partner.dead) partner.emit('data', copy);
    }, LATENCY);
  }

  close() {
    if (this.dead) return;
    this.dead = true;
    const wasOpen = this.open;
    this.open = false;
    if (wasOpen) {
      this.emit('close');
      const partner = this.partner;
      clockRef.setTimer(() => {
        if (partner && partner.open) partner.close();
      }, LATENCY);
    }
  }
}

let clockRef = null;

class FakePeer extends Emitter {
  constructor(network, id = '') {
    super();
    this.network = network;
    this.id = id || `guest-${Math.random().toString(36).slice(2, 10)}`;
    this._open = false;
    this.disconnected = false;
    this.destroyed = false;
    this.reconnecting = false;
    this.channels = [];
    this.socket = new Emitter();
    this.socket.sent = [];
    this.socket.send = message => {
      this.socket.sent.push(message);
      if (!this._open || this.disconnected) return;   // PeerJS drops silently
      network.deliver(this, message);
    };
    // PeerJS's own handler is registered before anything else.
    this.socket.on('message', message => {
      if (message.type === 'EXPIRE') {
        this.emit('error', Object.assign(new Error(`Could not connect to peer ${message.src}`), { type: 'peer-unavailable' }));
      } else if (message.type === 'LEAVE') {
        for (const channel of this.channels) if (channel.peer === message.src) channel.close();
      }
    });
    network.register(this);
  }

  get open() { return this._open; }

  connect(remoteId, options) {
    if (this.disconnected) {
      this.emit('error', Object.assign(new Error('Cannot connect to new Peer after disconnecting from server.'), { type: 'disconnected' }));
      return undefined;
    }
    return this.network.connectDirect(this, remoteId, options);
  }

  // The server connection broke (PeerJS: error "network", then "disconnected").
  lostServer() {
    if (this.disconnected && !this.reconnecting) return;
    this.network.unregister(this);
    this._open = false;
    this.disconnected = true;
    this.emit('error', Object.assign(new Error('Lost connection to server.'), { type: 'network' }));
    this.emit('disconnected', this.id);
  }

  reconnect() {
    if (this.destroyed) throw new Error('destroyed');
    if (!this.disconnected) throw new Error('not disconnected');
    this.disconnected = false;
    this.reconnecting = true;
    this.network.register(this);
  }

  destroy() {
    if (this.destroyed) return;
    this.network.unregister(this);
    this._open = false;
    if (!this.disconnected) {
      this.disconnected = true;
      this.emit('disconnected', this.id);
    }
    for (const channel of this.channels) channel.close();
    this.destroyed = true;
    this.emit('close');
  }
}

// ---- helpers ------------------------------------------------------

function setup({ directMode = 'ok', hostOptions = {}, guestOptions = {} } = {}) {
  const clock = createClock();
  clockRef = clock;
  const network = createNetwork(clock);
  network.directMode = directMode;
  const timing = { setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now };
  const hostPeer = new FakePeer(network, 'wf3-abc234');
  const host = createHub(hostPeer, { accept: true, ...timing, ...hostOptions });
  const hostLinks = [];
  const hostEvents = [];
  host.on('connection', link => {
    hostLinks.push(link);
    link.received = [];
    link.on('open', () => hostEvents.push(`open:${link.transport}`));
    link.on('data', data => link.received.push(data));
    link.on('close', () => hostEvents.push('close'));
    link.on('error', error => hostEvents.push(`error:${error.type}`));
  });
  const hostErrors = [];
  host.on('error', error => hostErrors.push(error.type));
  clock.advance(100);
  return { clock, network, timing, hostPeer, host, hostLinks, hostEvents, hostErrors };
}

function addGuest(env, { options = {}, target = 'wf3-abc234', metadata = { protocol: 4 } } = {}) {
  const peer = new FakePeer(env.network);
  const hub = createHub(peer, { accept: false, ...env.timing, ...options });
  const guest = { peer, hub, events: [], received: [], errors: [], link: null };
  hub.on('error', error => guest.errors.push(error.type));
  peer.once('open', () => {
    const link = hub.connect(target, { label: 'test', serialization: 'json', reliable: true, metadata });
    guest.link = link;
    link.on('open', () => guest.events.push(`open:${link.transport}`));
    link.on('transport', mode => guest.events.push(`transport:${mode}`));
    link.on('data', data => guest.received.push(data));
    link.on('close', () => guest.events.push('close'));
    link.on('error', error => guest.events.push(`error:${error.type}`));
  });
  env.clock.advance(100);
  return guest;
}

function relayKinds(env, from) {
  return env.network.relayLog
    .filter(message => !from || message.src === from)
    .map(message => message.payload.kind);
}

const tests = [];
function test(name, run) { tests.push({ name, run }); }

// ---- tests ------------------------------------------------------

test('direct channel opens and carries data both ways without the relay', () => {
  const env = setup({ directMode: 'ok' });
  const guest = addGuest(env);
  env.clock.advance(1_000);
  assert.deepEqual(guest.events, ['open:direct']);
  assert.deepEqual(env.hostEvents, ['open:direct']);
  guest.link.send({ type: 'hello' });
  env.hostLinks[0].send({ type: 'join-accepted' });
  env.clock.advance(500);
  assert.deepEqual(env.hostLinks[0].received, [{ type: 'hello' }]);
  assert.deepEqual(guest.received, [{ type: 'join-accepted' }]);
  assert.equal(env.network.relayLog.length, 0);
  assert.equal(env.hostLinks[0].metadata.protocol, 4);
});

test('a failed direct channel ("Negotiation ... failed") switches to the relay', () => {
  const env = setup({ directMode: 'fail' });
  const guest = addGuest(env);
  env.clock.advance(3_000);
  assert.deepEqual(guest.events, ['transport:relay', 'open:relay']);
  assert.deepEqual(env.hostEvents, ['open:relay']);
  assert.equal(env.hostLinks.length, 1, 'the pending direct link is reused');
  assert.equal(env.hostLinks[0].metadata.protocol, 4);
  guest.link.send({ type: 'hello', n: 1 });
  env.hostLinks[0].send({ type: 'question', round: 1 });
  env.clock.advance(500);
  assert.deepEqual(env.hostLinks[0].received, [{ type: 'hello', n: 1 }]);
  assert.deepEqual(guest.received, [{ type: 'question', round: 1 }]);
  assert.deepEqual(guest.errors, []);
  assert.deepEqual(env.hostErrors, []);
});

test('a direct channel that never opens switches to the relay after the timeout', () => {
  const env = setup({ directMode: 'stall' });
  const guest = addGuest(env);
  env.clock.advance(DEFAULTS.directTimeoutMs - 600);
  assert.deepEqual(guest.events, []);
  env.clock.advance(1_200);
  assert.deepEqual(guest.events, ['transport:relay', 'open:relay']);
  assert.deepEqual(env.hostEvents, ['open:relay']);
});

test('older players without the relay still join over the direct channel', () => {
  const env = setup({ directMode: 'ok' });
  const peer = new FakePeer(env.network);
  env.clock.advance(100);
  const channel = peer.connect('wf3-abc234', { metadata: { protocol: 4 } });
  const received = [];
  channel.on('data', data => received.push(data));
  env.clock.advance(400);
  assert.equal(channel.open, true);
  assert.deepEqual(env.hostEvents, ['open:direct']);
  channel.send({ type: 'hello' });
  env.hostLinks[0].send({ type: 'join-accepted' });
  env.clock.advance(200);
  assert.deepEqual(env.hostLinks[0].received, [{ type: 'hello' }]);
  assert.deepEqual(received, [{ type: 'join-accepted' }]);
});

test('the host waits for the joining side to choose before opening', () => {
  const env = setup({ directMode: 'stall' });
  const guest = addGuest(env);
  env.clock.advance(1_000);
  assert.equal(env.hostLinks.length, 1);
  const hostChannel = env.hostLinks[0]._channel;
  assert.ok(hostChannel, 'the host holds the pending direct channel');
  // The channel opens on the host side only: the guest has not chosen it.
  hostChannel.markOpen();
  env.clock.advance(500);
  assert.equal(env.hostLinks[0].open, false, 'an opened channel alone does not open the link');
  assert.deepEqual(env.hostEvents, []);
  env.clock.advance(DEFAULTS.directTimeoutMs);
  assert.equal(hostChannel.dead, true, 'the unused channel is closed');
  assert.deepEqual(env.hostEvents, ['open:relay']);
  assert.equal(env.hostLinks[0].transport, 'relay');
  assert.equal(guest.link.transport, 'relay');
});

test('without a direct channel the relay starts after listeners are attached', () => {
  const env = setup({ directMode: 'ok', guestOptions: {} });
  const guest = addGuest(env, { options: { forceRelay: true } });
  env.clock.advance(1_000);
  assert.deepEqual(guest.events, ['transport:relay', 'open:relay']);
  assert.deepEqual(env.hostEvents, ['open:relay']);
});

test('a wrong code reports peer-unavailable once and stops asking', () => {
  const env = setup({ directMode: 'ok' });
  const guest = addGuest(env, { target: 'wf3-zzzzzz' });
  env.clock.advance(15_000);
  assert.deepEqual(guest.errors, ['peer-unavailable']);
  assert.equal(guest.link.open, false);
  const hellos = relayKinds(env).filter(kind => kind === 'hello').length;
  env.clock.advance(20_000);
  assert.equal(relayKinds(env).filter(kind => kind === 'hello').length, hellos);
  assert.deepEqual(guest.errors, ['peer-unavailable']);
});

test('a LEAVE notice about the host ends a waiting join with an error', () => {
  const env = setup({ directMode: 'stall' });
  const guest = addGuest(env);
  env.clock.advance(1_000);
  guest.peer.socket.emit('message', { type: 'LEAVE', src: 'wf3-abc234', dst: guest.peer.id });
  assert.deepEqual(guest.errors, ['peer-unavailable']);
  assert.equal(guest.link.open, false);
  env.clock.advance(30_000);
  assert.deepEqual(guest.events, [], 'no relay attempt after the host is gone');
});

test('a LEAVE notice about a relay partner closes that link', () => {
  const env = setup({ directMode: 'fail' });
  const guest = addGuest(env);
  env.clock.advance(3_000);
  env.hostPeer.socket.emit('message', { type: 'LEAVE', src: guest.peer.id, dst: 'wf3-abc234' });
  assert.deepEqual(env.hostEvents, ['open:relay', 'close']);
  assert.deepEqual(env.hostErrors, []);
});

test('a host without relay support makes the join time out with a clear error', () => {
  const clock = createClock();
  clockRef = clock;
  const network = createNetwork(clock);
  network.directMode = 'fail';
  const oldHost = new FakePeer(network, 'wf3-abc234');
  oldHost.on('connection', () => {});
  clock.advance(100);
  const env = { clock, network, timing: { setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now } };
  const guest = addGuest(env);
  clock.advance(DEFAULTS.directTimeoutMs + DEFAULTS.relayJoinTimeoutMs + 2_000);
  assert.deepEqual(guest.events, ['transport:relay', 'error:relay-timeout']);
  assert.ok(relayKinds(env).filter(kind => kind === 'hello').length >= 5, 'hello is repeated');
});

test('leaving over the relay closes the other side once', () => {
  const env = setup({ directMode: 'fail' });
  const guest = addGuest(env);
  env.clock.advance(3_000);
  guest.link.close();
  env.clock.advance(500);
  assert.deepEqual(env.hostEvents, ['open:relay', 'close']);
  assert.deepEqual(guest.events, ['transport:relay', 'open:relay', 'close']);
  // A late packet for the closed link is answered with "bye", not reopened.
  guest.peer.socket.send({ type: 'CANDIDATE', dst: 'wf3-abc234', payload: { wfl: 1, link: guest.link.id, kind: 'hello', meta: {} } });
  env.clock.advance(500);
  assert.equal(env.hostLinks.length, 1);
  assert.equal(relayKinds(env, 'wf3-abc234').at(-1), 'bye');
});

test('the host closing a relay link closes the guest link', () => {
  const env = setup({ directMode: 'fail' });
  const guest = addGuest(env);
  env.clock.advance(3_000);
  env.hostLinks[0].send({ type: 'join-rejected', reason: 'full' });
  env.hostLinks[0].close();
  env.clock.advance(500);
  assert.deepEqual(guest.received, [{ type: 'join-rejected', reason: 'full' }]);
  assert.deepEqual(guest.events, ['transport:relay', 'open:relay', 'close']);
});

test('relay links ping while idle and stay open', () => {
  const env = setup({ directMode: 'fail' });
  const guest = addGuest(env);
  env.clock.advance(3_000);
  env.clock.advance(60_000);
  assert.equal(guest.link.open, true);
  assert.equal(env.hostLinks[0].open, true);
  assert.ok(relayKinds(env).filter(kind => kind === 'ping').length >= 20);
});

test('a partner that vanished from the server is detected through EXPIRE', () => {
  const env = setup({ directMode: 'fail' });
  const guest = addGuest(env);
  env.clock.advance(3_000);
  // The guest's tab is closed without a goodbye.
  env.network.unregister(guest.peer);
  guest.peer._open = false;
  guest.peer.disconnected = true;
  env.clock.advance(DEFAULTS.pingIntervalMs + 8_000);
  assert.deepEqual(env.hostEvents, ['open:relay', 'close']);
  assert.deepEqual(env.hostErrors, [], 'expiry notices are not shown to the host');
});

test('a silent partner is dropped after the idle timeout', () => {
  const env = setup({ directMode: 'fail' });
  const guest = addGuest(env);
  env.clock.advance(3_000);
  // Still connected to the server, but sends nothing (frozen page).
  guest.hub.close = () => {};
  guest.peer.socket.send = () => {};
  env.clock.advance(DEFAULTS.idleTimeoutMs + 1_000);
  assert.deepEqual(env.hostEvents, ['open:relay', 'close']);
});

test('a short server outage keeps relay links open and delivers queued messages', () => {
  const env = setup({ directMode: 'fail' });
  const guest = addGuest(env);
  env.clock.advance(3_000);
  env.network.serverUp = false;
  guest.peer.lostServer();
  guest.link.send({ type: 'answer', round: 3 });
  env.clock.advance(300);
  assert.deepEqual(env.hostLinks[0].received, []);
  env.network.serverUp = true;
  env.clock.advance(3_000);
  assert.equal(guest.link.open, true);
  assert.deepEqual(env.hostLinks[0].received, [{ type: 'answer', round: 3 }]);
  assert.deepEqual(guest.errors, [], 'reconnecting is silent');
});

test('a long server outage closes relay links and reports a network error', () => {
  const env = setup({ directMode: 'fail' });
  const guest = addGuest(env);
  env.clock.advance(3_000);
  env.network.serverUp = false;
  guest.peer.lostServer();
  env.clock.advance(60_000);
  assert.deepEqual(guest.events, ['transport:relay', 'open:relay', 'close']);
  assert.deepEqual(guest.errors, ['network']);
});

test('direct links survive the server connection dropping', () => {
  const env = setup({ directMode: 'ok' });
  const guest = addGuest(env);
  env.clock.advance(1_000);
  env.network.serverUp = false;
  guest.peer.lostServer();
  env.clock.advance(60_000);
  assert.equal(guest.link.open, true);
  guest.link.send({ type: 'answer' });
  env.clock.advance(200);
  assert.deepEqual(env.hostLinks[0].received, [{ type: 'answer' }]);
});

test('mixed players: one direct and one relay in the same room', () => {
  const env = setup({ directMode: 'ok' });
  const first = addGuest(env);
  env.clock.advance(1_000);
  env.network.directMode = 'fail';
  const second = addGuest(env);
  env.clock.advance(3_000);
  assert.deepEqual(first.events, ['open:direct']);
  assert.deepEqual(second.events, ['transport:relay', 'open:relay']);
  assert.deepEqual(env.hostLinks.map(link => link.transport), ['direct', 'relay']);
  for (const link of env.hostLinks) link.send({ type: 'question', round: 1 });
  env.clock.advance(300);
  assert.deepEqual(first.received, [{ type: 'question', round: 1 }]);
  assert.deepEqual(second.received, [{ type: 'question', round: 1 }]);
});

test('closing the hub says goodbye and stops all events', () => {
  const env = setup({ directMode: 'fail' });
  const guest = addGuest(env);
  env.clock.advance(3_000);
  const before = env.hostEvents.length;
  env.host.close();
  env.hostPeer.destroy();
  env.clock.advance(1_000);
  assert.deepEqual(guest.events, ['transport:relay', 'open:relay', 'close']);
  assert.deepEqual(env.hostEvents.slice(before), ['close']);
  env.clock.advance(60_000);
  assert.deepEqual(env.hostErrors, []);
});

test('messages for unknown links are refused', () => {
  const env = setup({ directMode: 'fail' });
  const peer = new FakePeer(env.network);
  env.clock.advance(100);
  for (let index = 0; index < 5; index++) {
    peer.socket.send({ type: 'CANDIDATE', dst: 'wf3-abc234', payload: { wfl: 1, link: 'abcdefgh12345678', kind: 'data', data: { type: 'answer' } } });
  }
  env.clock.advance(500);
  assert.equal(env.hostLinks.length, 0);
  assert.deepEqual(relayKinds(env, 'wf3-abc234'), ['bye'], 'one rate-limited bye');
});

test('ordinary ICE candidates are left to PeerJS', () => {
  const env = setup({ directMode: 'ok' });
  const peer = new FakePeer(env.network);
  env.clock.advance(100);
  peer.socket.send({ type: 'CANDIDATE', dst: 'wf3-abc234', payload: { candidate: { candidate: 'candidate:1 1 udp 1 192.0.2.1 9 typ host' }, connectionId: 'dc_x' } });
  env.clock.advance(500);
  assert.equal(env.hostLinks.length, 0);
  assert.equal(relayKinds(env).length, 0);
});

test('study-plus uses an identical copy of the link file', () => {
  const root = path.join(__dirname, '..');
  const main = fs.readFileSync(path.join(root, 'word-frontline-pair-link.js'), 'utf8');
  const copy = fs.readFileSync(path.join(root, 'study-plus', 'word-frontline-pair-link.js'), 'utf8');
  assert.equal(copy, main);
});

// ---- run ------------------------------------------------------

let failed = 0;
for (const { name, run } of tests) {
  try {
    run();
    console.log(`PASS ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${name}`);
    console.log(error);
  }
}
console.log(`${tests.length - failed}/${tests.length} pair link tests passed`);
process.exitCode = failed ? 1 : 0;
