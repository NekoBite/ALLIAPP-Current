import { zeroPadValue } from 'ethers';
import { TRANSFER_TOPIC, creditDepositTx, tokenFilterAddress } from './deposits.js';

// RPC providers cap OR-lists in topic filters; one subscription per batch of addresses.
const ADDRESS_BATCH = 200;

/**
 * Live deposits: a WebSocket subscription (eth_subscribe "logs") to USDT and ALLI Transfer events into members' deposit
 * addresses. The RPC pushes each one as soon as its block is made, and it is credited as soon as it has the
 * confirmations deposits wait for: seconds, not the next poll.
 *
 * Every pushed log is only a hint. It is credited through creditDepositTx, which reads the transaction receipt over
 * the ordinary HTTPS provider, checks it succeeded, has its confirmations and moved USDT or ALLI into a member's deposit
 * address. Credits are one per (transaction, log index), so the polling watcher, which keeps running as a backstop
 * for anything missed while the socket was down, never credits a deposit twice.
 *
 * The socket is kept honest: a heartbeat (eth_blockNumber) that gets no answer drops and reopens it, a closed socket
 * reopens with backoff, and the address list is re-read so new members' deposit addresses are watched within
 * `refreshMs`. Providers close sockets now and then, so a drop is only a line in the process log; a warning (and with it
 * an Error Logs entry) is raised when the feed is still down `outageMs` later.
 *
 * Returns { status(), stop() }. `WebSocketImpl` is the browser-style WebSocket (Node 22's global); tests pass a fake.
 */
export function startLiveDeposits({
  db, url, chain, provider, log = console, WebSocketImpl = globalThis.WebSocket,
  refreshMs = 30_000, heartbeatMs = 20_000, requestTimeoutMs = 10_000, retryMs = 2_000, maxTries = 90, reconnectMs = 1_000,
  outageMs = 120_000,
  onCredited = () => {},
}) {
  if (!WebSocketImpl) throw new Error('No WebSocket in this Node.js (needs Node 22 or later).');
  let ws = null;
  let connected = false;
  let stopped = false;
  let nextId = 1;
  let backoff = reconnectMs;
  let subs = [];
  let watchedKey = null;
  let lastMessageAt = null;
  let connectedAt = null;
  let reconnectTimer = null;
  let outageTimer = null; // runs from the first drop until connected again
  let refreshing = false;
  const pending = new Map();
  const inflight = new Set();

  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

  function rpc(method, params) {
    const socket = ws;
    return new Promise((resolve, reject) => {
      if (!socket || !connected && method !== 'eth_subscribe') return reject(new Error('not connected'));
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} got no answer in ${requestTimeoutMs} ms`));
        if (socket === ws) drop('the RPC stopped answering');
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  async function addresses() {
    const [rows] = await db.query('SELECT deposit_address FROM users WHERE deposit_address IS NOT NULL ORDER BY id');
    return rows.map((r) => r.deposit_address);
  }

  /** Subscribes to the current address list. New subscriptions go up before old ones come down, so none is missed. */
  async function watch(force) {
    const list = await addresses();
    const key = list.join(',');
    if (!force && key === watchedKey) return;
    const old = force ? [] : subs;
    const fresh = [];
    for (let i = 0; i < list.length; i += ADDRESS_BATCH) {
      const topics = [TRANSFER_TOPIC, null, list.slice(i, i + ADDRESS_BATCH).map((a) => zeroPadValue(a, 32))];
      fresh.push(await rpc('eth_subscribe', ['logs', { address: tokenFilterAddress(chain), topics }]));
    }
    subs = fresh;
    watchedKey = key;
    for (const id of old) await rpc('eth_unsubscribe', [id]).catch(() => {});
    log.info?.({ addresses: list.length, subscriptions: subs.length }, 'live deposits: watching');
  }

  function onMessage(raw) {
    lastMessageAt = new Date();
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : String(raw));
    } catch {
      return;
    }
    if (msg.id != null && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message || 'RPC error'), { code: msg.error.code }));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'eth_subscription') {
      const lg = msg.params?.result;
      // A log the chain dropped in a reorganisation comes again with removed: true. Nothing to do: it was never
      // credited before its confirmations, and the receipt check decides.
      if (lg?.transactionHash && !lg.removed) void credit(lg.transactionHash);
    }
  }

  /** Credits one transaction once it has its confirmations, trying every `retryMs` until then. */
  async function credit(txHash) {
    if (inflight.has(txHash)) return;
    inflight.add(txHash);
    try {
      for (let tries = 0; tries < maxTries && !stopped; tries++) {
        try {
          const r = await creditDepositTx({ db, provider, chain, txHash, confirm: true });
          for (const t of r.transfers.filter((x) => x.credited)) {
            log.info?.({ userId: t.userId, tx: txHash, amount: t.amount }, 'deposit credited (live)');
          }
          onCredited(r, txHash);
          return;
        } catch (err) {
          if (err.code !== 'NOT_CONFIRMED' && err.code !== 'NOT_FOUND') {
            log.error?.({ tx: txHash, err: err.shortMessage || err.message }, 'live deposits: could not credit; the backstop check will');
            return;
          }
          await sleep(retryMs);
        }
      }
    } finally {
      inflight.delete(txHash);
    }
  }

  function drop(reason) {
    const socket = ws;
    if (!socket) return;
    ws = null;
    const wasConnected = connected;
    connected = false;
    subs = [];
    watchedKey = null;
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    try {
      socket.close();
    } catch {
      /* already closed */
    }
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error('connection closed'));
    }
    pending.clear();
    if (stopped) return;
    if (wasConnected) log.info?.({ reason }, 'live deposits: disconnected; reconnecting');
    // Also covers a feed that never connects. Once per outage.
    outageTimer ??= setTimeout(() => log.warn?.({ reason }, 'live deposits: still disconnected'), outageMs);
    reconnectTimer = setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 30_000);
  }

  function connect() {
    reconnectTimer = null;
    if (stopped) return;
    let socket;
    try {
      socket = new WebSocketImpl(url);
    } catch (err) {
      log.error?.({ err: err.message }, 'live deposits: could not open the WebSocket');
      reconnectTimer = setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30_000);
      return;
    }
    ws = socket;
    socket.onmessage = (ev) => onMessage(ev?.data ?? ev);
    socket.onclose = () => { if (ws === socket) drop('the connection closed'); };
    socket.onerror = () => { if (ws === socket) drop('the connection failed'); };
    socket.onopen = async () => {
      try {
        await watch(true);
        if (ws !== socket) return;
        connected = true;
        clearTimeout(outageTimer);
        outageTimer = null;
        connectedAt = new Date();
        backoff = reconnectMs;
        log.info?.('live deposits: connected');
      } catch (err) {
        log.error?.({ err: err.message }, 'live deposits: subscribing failed');
        if (ws === socket) drop('subscribing failed');
      }
    };
  }

  const heartbeat = setInterval(() => {
    if (connected) rpc('eth_blockNumber', []).catch(() => {});
  }, heartbeatMs);
  const refresh = setInterval(async () => {
    if (!connected || refreshing) return;
    refreshing = true;
    try {
      await watch(false);
    } catch (err) {
      log.error?.({ err: err.message }, 'live deposits: updating the watched addresses failed');
    } finally {
      refreshing = false;
    }
  }, refreshMs);

  connect();

  return {
    status: () => ({ connected, subscriptions: subs.length, connectedAt, lastMessageAt }),
    stop() {
      stopped = true;
      clearInterval(heartbeat);
      clearInterval(refresh);
      clearTimeout(outageTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      drop('stopped');
    },
  };
}
