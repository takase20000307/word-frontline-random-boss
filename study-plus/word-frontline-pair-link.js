/*
 * WORD FRONTLINE online battle link
 *
 * A battle message travels on one of two paths:
 *
 *   direct  A WebRTC data channel opened by PeerJS, browser to browser.
 *   relay   The PeerJS server connection that every player already has open
 *           to set up the direct channel. Messages are wrapped in the
 *           server's CANDIDATE message, which it forwards unchanged.
 *
 * A joining player tries the direct path first. Phones on mobile data and
 * many school Wi-Fi networks cannot open it (PeerJS then reports
 * "Negotiation of connection to ... failed."), so after a few seconds, or as
 * soon as the direct attempt fails, the player switches to the relay. The
 * joining side decides the path and tells the host, so both always agree:
 *
 *   direct  the joining player sends {__wfl: 'direct'} as its first message;
 *   relay   the joining player sends "hello" and the host answers "welcome".
 *
 * A link object behaves like a PeerJS DataConnection for the game code:
 * open, send(), close(), metadata, peer, and the events open, data, close,
 * error. It adds a "transport" event when a join switches to the relay.
 *
 * The same file is used by study-plus/; keep both copies identical.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.WordFrontlinePairLink = api;
})(typeof window !== 'undefined' ? window : null, () => {
  'use strict';

  const RELAY_VERSION = 1;
  const RELAY_MESSAGE_TYPE = 'CANDIDATE';
  const LINK_ID_PATTERN = /^[a-z0-9]{8,32}$/;
  const LINK_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const TRANSIENT_PEER_ERRORS = new Set([
    'network',
    'socket-error',
    'socket-closed',
    'server-error',
    'disconnected'
  ]);

  // PeerJS's own defaults plus TURN over TCP, which passes networks that
  // block UDP. When none of them work, the relay takes over.
  const ICE_SERVERS = Object.freeze([
    Object.freeze({ urls: 'stun:stun.l.google.com:19302' }),
    Object.freeze({
      urls: Object.freeze([
        'turn:eu-0.turn.peerjs.com:3478',
        'turn:us-0.turn.peerjs.com:3478',
        'turn:eu-0.turn.peerjs.com:3478?transport=tcp',
        'turn:us-0.turn.peerjs.com:3478?transport=tcp'
      ]),
      username: 'peerjs',
      credential: 'peerjsp'
    })
  ]);

  const DEFAULTS = Object.freeze({
    accept: false,              // true for the host: accept incoming links
    directTimeoutMs: 4_000,     // wait this long for the direct channel
    helloIntervalMs: 1_500,     // repeat "hello" until "welcome" arrives
    relayJoinTimeoutMs: 12_000, // give up on the relay join after this
    pendingTimeoutMs: 30_000,   // host: forget a join that never completes
    pingIntervalMs: 5_000,      // relay: send something at least this often
    idleTimeoutMs: 20_000,      // relay: treat a silent partner as gone
    tickMs: 500,
    outboxLimit: 200,           // relay messages kept while reconnecting
    outboxMaxAgeMs: 15_000,
    reconnectDelaysMs: Object.freeze([500, 1_000, 2_000, 3_000, 4_000, 5_000, 5_000]),
    tombstoneMs: 120_000
  });

  class Emitter {
    constructor() {
      this._handlers = new Map();
    }

    on(type, handler) {
      if (typeof handler !== 'function') return this;
      if (!this._handlers.has(type)) this._handlers.set(type, []);
      this._handlers.get(type).push(handler);
      return this;
    }

    off(type, handler) {
      const list = this._handlers.get(type);
      if (list) this._handlers.set(type, list.filter(item => item !== handler));
      return this;
    }

    emit(type, ...args) {
      const list = this._handlers.get(type);
      if (!list || !list.length) return false;
      for (const handler of [...list]) {
        try {
          handler(...args);
        } catch (error) {
          // A failing game handler must not break the link state machine.
          if (typeof console !== 'undefined') console.error(error);
        }
      }
      return true;
    }
  }

  function linkError(type, message) {
    const error = new Error(message);
    error.type = type;
    return error;
  }

  function isControlMessage(data) {
    return Boolean(
      data &&
      typeof data === 'object' &&
      !Array.isArray(data) &&
      typeof data.__wfl === 'string'
    );
  }

  function cleanMetadata(raw) {
    const clean = {};
    if (!raw || typeof raw !== 'object') return clean;
    for (const [key, value] of Object.entries(raw).slice(0, 20)) {
      if (!/^[A-Za-z][\w-]{0,40}$/.test(key)) continue;
      if (typeof value === 'string') clean[key] = value.slice(0, 300);
      else if (typeof value === 'number' && Number.isFinite(value)) clean[key] = value;
      else if (typeof value === 'boolean') clean[key] = value;
    }
    return clean;
  }

  function unavailablePeerId(error) {
    const match = /Could not connect to peer (\S+)/.exec(String(error?.message || ''));
    return match ? match[1] : '';
  }

  function createHub(peer, options = {}) {
    const opts = { ...DEFAULTS, ...options };
    const setTimer = opts.setTimer || ((callback, delay) => setTimeout(callback, delay));
    const clearTimer = opts.clearTimer || (id => clearTimeout(id));
    const now = opts.now || (() => Date.now());
    const log = opts.log || (() => {});
    const randomIndex = createRandomIndex(opts.random);

    const hub = new Emitter();
    const links = new Map();
    const tombstones = new Map();
    const byeReplies = new Map();
    const outbox = [];
    let closed = false;
    let everOpen = Boolean(peer.open);
    let reconnectTimer = null;
    let reconnectAttempts = 0;
    let tickTimer = null;

    hub.links = links;
    hub.connect = connect;
    hub.close = closeHub;

    const listeners = {
      open: onPeerOpen,
      disconnected: onPeerDisconnected,
      error: onPeerError,
      connection: onIncomingDirect
    };
    for (const [event, handler] of Object.entries(listeners)) peer.on(event, handler);
    const socket = peer.socket;
    socket?.on?.('message', onServerMessage);
    scheduleTick();
    return hub;

    // ---- joining side ------------------------------------------------------

    function connect(remoteId, connectOptions = {}) {
      const link = createLink({
        id: newLinkId(),
        remoteId: String(remoteId),
        role: 'guest',
        metadata: connectOptions.metadata,
        label: connectOptions.label
      });
      links.set(link.id, link);
      // Deferred, so the caller can attach its listeners first.
      const relayLater = reason => setTimer(() => startRelay(link, reason), 0);
      if (opts.forceRelay) {
        relayLater('forced');
        return link;
      }

      let channel = null;
      try {
        channel = peer.connect(link.peer, {
          ...connectOptions,
          metadata: {
            ...(connectOptions.metadata || {}),
            wflLink: link.id,
            wflRelay: RELAY_VERSION
          }
        });
      } catch (error) {
        log('direct connect failed', error);
      }
      if (!channel) {
        relayLater('no-direct-channel');
        return link;
      }

      link._channel = channel;
      channel.on('open', () => {
        if (link._channel !== channel || link.state !== 'connecting') return;
        try {
          channel.send({ __wfl: 'direct', link: link.id, v: RELAY_VERSION });
        } catch (error) {
          log('direct handshake failed', error);
          startRelay(link, 'direct-send-failed');
          return;
        }
        openLink(link, 'direct');
      });
      channel.on('data', data => {
        if (link._channel !== channel || isControlMessage(data)) return;
        if (link.state === 'open' && link.transport === 'direct') link.emit('data', data);
      });
      channel.on('close', () => {
        if (link._channel !== channel) return;
        if (link.state === 'connecting') startRelay(link, 'direct-closed');
        else if (link.state === 'open' && link.transport === 'direct') remoteGone(link, 'direct-closed');
      });
      channel.on('error', error => {
        if (link._channel !== channel) return;
        log('direct channel error', error?.type || error);
        if (link.state === 'connecting') startRelay(link, error?.type || 'direct-error');
      });
      return link;
    }

    function startRelay(link, reason) {
      if (link.state !== 'connecting' || link.role !== 'guest') return;
      log('switching to relay', reason);
      link.state = 'relay-connecting';
      link.relayStartedAt = now();
      dropChannel(link);
      link.emit('transport', 'relay', reason);
      if (link.state !== 'relay-connecting') return;
      sendHello(link);
    }

    function sendHello(link) {
      link.helloSentAt = now();
      relaySend(link, 'hello', {
        meta: cleanMetadata(link.metadata),
        label: String(link.label || '').slice(0, 80)
      });
    }

    // ---- accepting side ------------------------------------------------------

    function onIncomingDirect(channel) {
      if (closed || !opts.accept) {
        try { channel.close(); } catch {}
        return;
      }
      const metadata = channel.metadata || {};
      const announced = LINK_ID_PATTERN.test(String(metadata.wflLink || ''));
      const id = announced ? String(metadata.wflLink) : newLinkId();
      if (links.has(id) || tombstones.has(id)) {
        try { channel.close(); } catch {}
        return;
      }
      const link = createLink({
        id,
        remoteId: String(channel.peer),
        role: 'host',
        metadata,
        label: channel.label
      });
      // Older game versions do not announce a link and never use the relay:
      // their channel is in use as soon as it opens.
      link.legacy = !announced;
      link._channel = channel;
      links.set(link.id, link);

      channel.on('open', () => {
        if (link._channel !== channel) return;
        if (link.legacy && link.state === 'connecting') openLink(link, 'direct');
      });
      channel.on('data', data => {
        if (link._channel !== channel) return;
        if (isControlMessage(data)) {
          if (data.__wfl === 'direct' && link.state === 'connecting') openLink(link, 'direct');
          return;
        }
        if (link.state === 'connecting') openLink(link, 'direct');
        if (link.state === 'open' && link.transport === 'direct') link.emit('data', data);
      });
      channel.on('close', () => {
        if (link._channel !== channel) return;
        if (link.state === 'open' && link.transport === 'direct') {
          remoteGone(link, 'direct-closed');
        } else {
          // The joining player may still arrive through the relay.
          link._channel = null;
        }
      });
      channel.on('error', error => {
        log('incoming direct channel error', error?.type || error);
      });

      hub.emit('connection', link);
    }

    function onHello(src, payload) {
      const id = String(payload.link || '');
      if (!LINK_ID_PATTERN.test(id)) return;
      let link = links.get(id);
      if (link && link.peer !== src) return;
      if (!opts.accept || closed || (!link && tombstones.has(id))) {
        replyBye(src, id);
        return;
      }

      if (!link) {
        link = createLink({
          id,
          remoteId: src,
          role: 'host',
          metadata: cleanMetadata(payload.meta),
          label: payload.label
        });
        link.relayStartedAt = now();
        links.set(link.id, link);
        hub.emit('connection', link);
        if (link.state !== 'connecting') return;
        acceptRelay(link);
        return;
      }

      link.lastSeen = now();
      if (link.state === 'connecting') {
        dropChannel(link);
        acceptRelay(link);
        return;
      }
      if (link.state === 'open') {
        if (link.transport === 'direct') {
          dropChannel(link);
          link.transport = 'relay';
        }
        relaySend(link, 'welcome');
      }
    }

    function acceptRelay(link) {
      relaySend(link, 'welcome');
      openLink(link, 'relay');
    }

    // ---- both sides ------------------------------------------------------

    function createLink({ id, remoteId, role, metadata, label }) {
      const link = new Emitter();
      Object.assign(link, {
        id,
        peer: remoteId,
        role,
        metadata: metadata && typeof metadata === 'object' ? metadata : {},
        label: String(label || ''),
        transport: '',
        state: 'connecting',
        legacy: false,
        createdAt: now(),
        relayStartedAt: 0,
        helloSentAt: 0,
        lastSeen: now(),
        lastSent: 0,
        _channel: null
      });
      Object.defineProperty(link, 'open', {
        enumerable: true,
        get: () => link.state === 'open'
      });
      link.send = data => sendOnLink(link, data);
      link.close = () => closeLink(link);
      return link;
    }

    function openLink(link, transport) {
      if (link.state === 'open' || link.state === 'closed') return;
      link.state = 'open';
      link.transport = transport;
      link.lastSeen = now();
      log('link open', link.id, transport);
      link.emit('open');
    }

    function sendOnLink(link, data) {
      if (link.state !== 'open') return false;
      if (link.transport === 'direct') {
        const channel = link._channel;
        if (!channel?.open) return false;
        try {
          channel.send(data);
          return true;
        } catch (error) {
          log('direct send failed', error);
          return false;
        }
      }
      return relaySend(link, 'data', { data });
    }

    function closeLink(link) {
      if (link.state === 'closed') return;
      const wasOpen = link.state === 'open';
      if (link.transport === 'relay' || link.state === 'relay-connecting') {
        relaySend(link, 'bye');
      }
      finalize(link);
      if (wasOpen) link.emit('close');
    }

    // The partner left, or the path to it broke.
    function remoteGone(link, reason) {
      if (link.state === 'closed') return;
      log('link lost', link.id, reason);
      const wasOpen = link.state === 'open';
      finalize(link);
      if (wasOpen) link.emit('close');
    }

    function fail(link, type, message) {
      if (link.state === 'closed') return;
      finalize(link);
      link.emit('error', linkError(type, message));
    }

    function finalize(link) {
      link.state = 'closed';
      dropChannel(link);
      links.delete(link.id);
      tombstones.set(link.id, now());
    }

    function dropChannel(link) {
      const channel = link._channel;
      link._channel = null;
      if (!channel) return;
      try { channel.close(); } catch {}
    }

    function linksWith(remoteId) {
      return [...links.values()].filter(link => link.peer === remoteId);
    }

    // The server could not deliver to remoteId (EXPIRE) or found its socket
    // dead (LEAVE). Returns true when a joining link was still waiting.
    function remoteUnavailable(remoteId) {
      let waitingJoin = false;
      for (const link of linksWith(remoteId)) {
        if (link.state === 'open') {
          // A direct channel can outlive its signalling connection.
          if (link.transport === 'relay') remoteGone(link, 'unavailable');
        } else if (link.role === 'guest') {
          waitingJoin = true;
          finalize(link);
        } else {
          finalize(link);
        }
      }
      return waitingJoin;
    }

    // ---- relay transport ------------------------------------------------------

    function socketReady() {
      return Boolean(
        !closed &&
        peer.open &&
        !peer.disconnected &&
        !peer.destroyed &&
        typeof peer.socket?.send === 'function'
      );
    }

    function relaySend(link, kind, extra = {}) {
      link.lastSent = now();
      return rawSend({
        type: RELAY_MESSAGE_TYPE,
        dst: link.peer,
        payload: { wfl: RELAY_VERSION, link: link.id, kind, ...extra }
      }, kind !== 'ping');
    }

    function rawSend(message, keepWhileOffline = true) {
      if (socketReady()) {
        try {
          peer.socket.send(message);
          return true;
        } catch (error) {
          log('relay send failed', error);
        }
      }
      if (!keepWhileOffline || closed) return false;
      outbox.push({ message, at: now() });
      while (outbox.length > opts.outboxLimit) outbox.shift();
      return true;
    }

    function flushOutbox() {
      const pending = outbox.splice(0);
      for (const item of pending) {
        if (now() - item.at <= opts.outboxMaxAgeMs) rawSend(item.message);
      }
    }

    function replyBye(remoteId, id) {
      if (!LINK_ID_PATTERN.test(id)) return;
      const key = `${remoteId}|${id}`;
      if (now() - (byeReplies.get(key) || -Infinity) < 5_000) return;
      byeReplies.set(key, now());
      rawSend({
        type: RELAY_MESSAGE_TYPE,
        dst: remoteId,
        payload: { wfl: RELAY_VERSION, link: id, kind: 'bye' }
      }, false);
    }

    function onServerMessage(message) {
      if (closed || !message || typeof message !== 'object') return;
      const src = String(message.src || '');
      if (!src) return;
      if (message.type === 'LEAVE') {
        // PeerJS reports no error for LEAVE, so a waiting join must say why it ended.
        if (remoteUnavailable(src)) {
          hub.emit('error', linkError('peer-unavailable', `Could not connect to peer ${src}`));
        }
        return;
      }
      if (message.type !== RELAY_MESSAGE_TYPE) return;
      const payload = message.payload;
      // Ordinary ICE candidates have no "wfl" field and are left to PeerJS.
      if (!payload || payload.wfl !== RELAY_VERSION) return;
      handleRelay(src, payload);
    }

    function handleRelay(src, payload) {
      const kind = String(payload.kind || '');
      if (kind === 'hello') {
        onHello(src, payload);
        return;
      }
      const id = String(payload.link || '');
      const link = links.get(id);
      if (!link || link.peer !== src) {
        if (kind !== 'bye') replyBye(src, id);
        return;
      }
      link.lastSeen = now();

      if (kind === 'welcome' || kind === 'data') {
        if (link.role === 'guest' && link.state === 'relay-connecting') {
          openLink(link, 'relay');
        }
        if (
          kind === 'data' &&
          link.state === 'open' &&
          link.transport === 'relay'
        ) {
          link.emit('data', payload.data);
        }
        return;
      }

      if (kind === 'bye') {
        if (link.state === 'open') {
          remoteGone(link, 'bye');
        } else if (link.role === 'guest') {
          fail(link, 'closed-by-host', 'The host closed the connection.');
        } else {
          finalize(link);
        }
      }
      // "ping" only refreshes lastSeen.
    }

    // ---- server connection ------------------------------------------------------

    function onPeerOpen() {
      everOpen = true;
      reconnectAttempts = 0;
      if (reconnectTimer) {
        clearTimer(reconnectTimer);
        reconnectTimer = null;
      }
      flushOutbox();
    }

    function onPeerDisconnected() {
      if (closed || peer.destroyed || !everOpen) return;
      scheduleReconnect();
    }

    function scheduleReconnect() {
      if (reconnectTimer || closed) return;
      if (reconnectAttempts >= opts.reconnectDelaysMs.length) {
        giveUpOnServer();
        return;
      }
      const delay = opts.reconnectDelaysMs[reconnectAttempts++];
      log('reconnecting to the PeerJS server', reconnectAttempts);
      reconnectTimer = setTimer(() => {
        reconnectTimer = null;
        if (closed || peer.destroyed || !peer.disconnected) return;
        try {
          peer.reconnect();
        } catch (error) {
          log('reconnect failed', error);
          scheduleReconnect();
        }
      }, delay);
    }

    function giveUpOnServer() {
      for (const link of [...links.values()]) {
        if (link.state === 'open' && link.transport === 'relay') remoteGone(link, 'server-lost');
        else if (link.state !== 'open') finalize(link);
      }
      outbox.length = 0;
      hub.emit('error', linkError('network', 'Lost connection to server.'));
    }

    function onPeerError(error) {
      if (closed) return;
      const type = error?.type || '';
      if (type === 'peer-unavailable') {
        const remoteId = unavailablePeerId(error);
        const waitingJoin = remoteId ? remoteUnavailable(remoteId) : !opts.accept;
        // Expiry notices about partners who already left are expected.
        if (waitingJoin) hub.emit('error', error);
        return;
      }
      if (TRANSIENT_PEER_ERRORS.has(type) && everOpen && !peer.destroyed) {
        log('server connection problem', type);
        return;
      }
      hub.emit('error', error);
    }

    // ---- timers ------------------------------------------------------

    function scheduleTick() {
      tickTimer = setTimer(() => {
        tickTimer = null;
        if (closed) return;
        tick();
        scheduleTick();
      }, opts.tickMs);
    }

    function tick() {
      const time = now();
      for (const link of [...links.values()]) {
        if (link.state === 'connecting') {
          if (link.role === 'guest' && time - link.createdAt >= opts.directTimeoutMs) {
            startRelay(link, 'direct-timeout');
          } else if (link.role === 'host' && time - link.createdAt >= opts.pendingTimeoutMs) {
            finalize(link);
          }
        } else if (link.state === 'relay-connecting') {
          if (time - link.relayStartedAt >= opts.relayJoinTimeoutMs) {
            fail(link, 'relay-timeout', 'The host did not answer through the relay.');
          } else if (time - link.helloSentAt >= opts.helloIntervalMs) {
            sendHello(link);
          }
        } else if (link.state === 'open' && link.transport === 'relay') {
          if (time - link.lastSeen >= opts.idleTimeoutMs) {
            remoteGone(link, 'idle');
          } else if (time - link.lastSent >= opts.pingIntervalMs) {
            relaySend(link, 'ping');
          }
        }
      }
      for (const [id, at] of tombstones) {
        if (time - at > opts.tombstoneMs) tombstones.delete(id);
      }
      for (const [key, at] of byeReplies) {
        if (time - at > 10_000) byeReplies.delete(key);
      }
      while (outbox.length && time - outbox[0].at > opts.outboxMaxAgeMs) outbox.shift();
    }

    function closeHub() {
      if (closed) return;
      for (const link of [...links.values()]) closeLink(link);
      closed = true;
      if (tickTimer) clearTimer(tickTimer);
      if (reconnectTimer) clearTimer(reconnectTimer);
      tickTimer = null;
      reconnectTimer = null;
      outbox.length = 0;
      for (const [event, handler] of Object.entries(listeners)) {
        try { peer.off?.(event, handler); } catch {}
      }
      try { socket?.off?.('message', onServerMessage); } catch {}
    }

    function newLinkId() {
      let id = '';
      for (let index = 0; index < 16; index++) {
        id += LINK_ID_ALPHABET[randomIndex(LINK_ID_ALPHABET.length)];
      }
      return id;
    }
  }

  function createRandomIndex(random) {
    if (typeof random === 'function') {
      return size => Math.floor(random() * size) % size;
    }
    const cryptoApi = typeof crypto !== 'undefined' ? crypto : null;
    if (cryptoApi?.getRandomValues) {
      return size => {
        const value = new Uint32Array(1);
        cryptoApi.getRandomValues(value);
        return value[0] % size;
      };
    }
    return size => Math.floor(Math.random() * size) % size;
  }

  return Object.freeze({
    createHub,
    ICE_SERVERS,
    DEFAULTS,
    RELAY_VERSION
  });
});
