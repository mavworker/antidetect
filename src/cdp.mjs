import net from 'node:net';
import { randomBytes, createHash } from 'node:crypto';

const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BIN = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

/**
 * Tiny RFC6455 client. No dependencies, no Origin header (Chrome's DevTools
 * endpoint rejects browser-originated connections unless explicitly allowed).
 */
export class WebSocketClient {
  constructor(socket, { isServer = false } = {}) {
    this.socket = socket;
    this.isServer = isServer;
    this.buffer = Buffer.alloc(0);
    this.handshakeDone = isServer;
    this.closed = false;
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.onMessage = () => {};
    this.onClose = () => {};
    this.handshakeResolve = null;
    this.handshakeReject = null;

    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', (err) => this.#fail(err));
    socket.on('close', () => this.#fail(new Error('socket closed')));
  }

  static connect(wsUrl, timeout = 10000) {
    return new Promise((resolve, reject) => {
      const url = new URL(wsUrl);
      const socket = net.connect({ host: url.hostname, port: Number(url.port) || 80 });
      socket.setNoDelay(true);
      const client = new WebSocketClient(socket);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`websocket handshake timeout: ${wsUrl}`));
      }, timeout);

      client.handshakeResolve = () => {
        clearTimeout(timer);
        resolve(client);
      };
      client.handshakeReject = (err) => {
        clearTimeout(timer);
        reject(err);
      };
      socket.on('connect', () => {
        const key = randomBytes(16).toString('base64');
        socket.write(
          `GET ${url.pathname}${url.search} HTTP/1.1\r\n` +
            `Host: ${url.hostname}:${url.port}\r\n` +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Key: ${key}\r\n` +
            'Sec-WebSocket-Version: 13\r\n\r\n'
        );
      });
      socket.on('error', (err) => client.handshakeReject?.(err));
    });
  }

  /**
   * Upgrades an incoming HTTP request socket into a server-side WebSocket.
   */
  static acceptUpgrade(req, socket, head) {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return null;
    }
    const accept = createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.setNoDelay(true);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const ws = new WebSocketClient(socket, { isServer: true });
    if (head && head.length) ws.#onData(head);
    return ws;
  }

  #fail(err) {
    if (this.closed) return;
    this.closed = true;
    this.handshakeReject?.(err);
    try {
      this.onClose(err);
    } catch {
      /* ignore */
    }
  }

  #onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;

    if (!this.handshakeDone) {
      const idx = this.buffer.indexOf('\r\n\r\n');
      if (idx === -1) {
        if (this.buffer.length > 65536) this.#fail(new Error('handshake header too large'));
        return;
      }
      const head = this.buffer.subarray(0, idx).toString('latin1');
      this.buffer = this.buffer.subarray(idx + 4);
      if (!/^HTTP\/1\.1 101/.test(head)) {
        this.#fail(new Error(`websocket upgrade failed: ${head.split('\r\n')[0]}`));
        return;
      }
      this.handshakeDone = true;
      this.handshakeResolve?.();
    }

    this.#drainFrames();
  }

  #drainFrames() {
    for (;;) {
      const buf = this.buffer;
      if (buf.length < 2) return;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > 64n * 1024n * 1024n) {
          this.#fail(new Error('websocket frame too large'));
          return;
        }
        len = Number(big);
        offset = 10;
      }

      let maskKey = null;
      if (masked) {
        if (buf.length < offset + 4) return;
        maskKey = buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buf.length < offset + len) return;

      let payload = buf.subarray(offset, offset + len);
      if (maskKey) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }
      this.buffer = buf.subarray(offset + len);

      if (opcode === OP_PING) {
        this.#writeFrame(OP_PONG, payload);
        continue;
      }
      if (opcode === OP_PONG) continue;
      if (opcode === OP_CLOSE) {
        this.#fail(new Error('websocket closed by peer'));
        return;
      }
      if (opcode === OP_CONT) {
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments);
          const op = this.fragmentOpcode;
          this.fragments = [];
          this.fragmentOpcode = 0;
          this.#emit(op, full);
        }
        continue;
      }
      if (opcode === OP_TEXT || opcode === OP_BIN) {
        if (fin) this.#emit(opcode, payload);
        else {
          this.fragments = [payload];
          this.fragmentOpcode = opcode;
        }
      }
    }
  }

  #emit(opcode, payload) {
    if (opcode !== OP_TEXT) return;
    try {
      this.onMessage(payload.toString('utf8'));
    } catch {
      /* ignore listener errors */
    }
  }

  #writeFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    const len = payload.length;
    if (this.isServer) {
      let header;
      if (len < 126) {
        header = Buffer.alloc(2);
        header[0] = 0x80 | opcode;
        header[1] = len;
      } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x80 | opcode;
        header[1] = 126;
        header.writeUInt16BE(len, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x80 | opcode;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
      }
      this.socket.write(Buffer.concat([header, payload]));
      return;
    }
    let header;
    if (len < 126) {
      header = Buffer.alloc(6);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
      header.writeUInt32BE(0, 2);
      var maskOffset = 2;
    } else if (len < 65536) {
      header = Buffer.alloc(8);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
      var maskOffset = 4;
    } else {
      header = Buffer.alloc(14);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
      var maskOffset = 10;
    }
    const mask = randomBytes(4);
    mask.copy(header, maskOffset);
    const body = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) body[i] = payload[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([header, body]));
  }

  send(text) {
    this.#writeFrame(OP_TEXT, Buffer.from(text, 'utf8'));
  }

  close() {
    if (this.closed) return;
    try {
      this.#writeFrame(OP_CLOSE, Buffer.alloc(0));
    } catch {
      /* ignore */
    }
    this.closed = true;
    this.socket.destroy();
  }
}

/**
 * Transport for `--remote-debugging-pipe`: Chrome reads NUL-terminated JSON
 * messages from fd 3 and writes replies to fd 4. Unlike a debugging port this
 * opens no TCP socket at all, so neither web pages (localhost port scans are
 * a known anti-fraud probe) nor other local processes can find or drive it,
 * and Chrome shuts down by itself when the launcher's end of the pipe closes.
 */
export class PipeClient {
  constructor(writable, readable) {
    this.out = writable;
    this.in = readable;
    this.closed = false;
    this.pending = [];
    this.onMessage = () => {};
    this.onClose = () => {};

    readable.on('data', (chunk) => this.#onData(chunk));
    readable.on('close', () => this.#fail(new Error('pipe closed')));
    readable.on('error', (err) => this.#fail(err));
    writable.on('error', (err) => this.#fail(err));
  }

  #onData(chunk) {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(0, start);
      if (end === -1) {
        if (start < chunk.length) this.pending.push(chunk.subarray(start));
        return;
      }
      this.pending.push(chunk.subarray(start, end));
      const text = Buffer.concat(this.pending).toString('utf8');
      this.pending = [];
      try {
        this.onMessage(text);
      } catch {
        /* ignore listener errors */
      }
      start = end + 1;
    }
  }

  #fail(err) {
    if (this.closed) return;
    this.closed = true;
    try {
      this.onClose(err);
    } catch {
      /* ignore */
    }
  }

  send(text) {
    if (this.closed) return;
    this.out.write(text);
    this.out.write('\0');
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.out.end();
    } catch {
      /* ignore */
    }
  }
}

/**
 * Chrome DevTools Protocol client over a flat session.
 * Events are delivered as (method, params, sessionId).
 */
export class CDPConnection {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
    this.lastError = null;

    ws.onMessage = (text) => this.#dispatch(text);
    ws.onClose = (err) => {
      this.closed = true;
      this.lastError = err;
      for (const { reject } of this.pending.values()) reject(err ?? new Error('cdp connection closed'));
      this.pending.clear();
    };
  }

  static async connectPort(port) {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`);
    const info = await res.json();
    const ws = await WebSocketClient.connect(info.webSocketDebuggerUrl);
    const conn = new CDPConnection(ws);
    conn.info = info;
    return conn;
  }

  static fromPipe(writable, readable) {
    return new CDPConnection(new PipeClient(writable, readable));
  }

  #dispatch(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (entry.raw) {
        entry.resolve(msg);
        return;
      }
      if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message}${msg.error.data ? ` (${msg.error.data})` : ''}`));
      else entry.resolve(msg.result);
      return;
    }
    if (!msg.method) return;
    for (const fn of this.listeners) {
      try {
        fn(msg.method, msg.params ?? {}, msg.sessionId);
      } catch {
        /* listener errors must not break the protocol */
      }
    }
  }

  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error('cdp connection closed'));
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify(payload));
    });
  }

  /**
   * Forwards an external CDP command (from Playwright/Puppeteer/user script)
   * over the pipe using an internal sequence ID and resolves with the raw CDP
   * response object.
   */
  forwardCommand(msg) {
    if (this.closed) return Promise.reject(new Error('cdp connection closed'));
    const internalId = this.nextId++;
    const payload = { id: internalId, method: msg.method, params: msg.params ?? {} };
    if (msg.sessionId) payload.sessionId = msg.sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(internalId, { resolve, reject, method: msg.method, raw: true });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    this.ws.close();
  }
}
