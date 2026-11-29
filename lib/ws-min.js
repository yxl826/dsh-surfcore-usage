/**
 * 极简 WebSocket 客户端（只做 OneBot 客户端需要的事）。
 *
 * 为什么自己写：Electron 主进程的 globalThis.WebSocket 是 Chromium 实现，
 * 连 OneBot 的 ws 服务直接 1006；profile 里 undici 的 WebSocket 在 Electron
 * 内同样握手失败。底层 TCP 是通的（已实测），所以直接用 node:net 实现
 * RFC 6455 的最小客户端，绕开两者。
 *
 * 支持：文本帧、ping/pong、close、分片（continuation 拼接）。
 * 只用于**接收**事件；发送消息走 OneBot 的 HTTP API。
 */
import net from 'node:net';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export class MiniWebSocket extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.handshaked = false;
    this.closed = false;
    this.socket = null;

    let u;
    try { u = new URL(url); } catch (e) { queueMicrotask(() => this.emit('error', e)); return; }
    const port = Number(u.port || (u.protocol === 'wss:' ? 443 : 80));
    const host = u.hostname;

    this.socket = net.connect({ port, host }, () => this._handshake(u));
    this.socket.setNoDelay(true);
    this.socket.on('data', (chunk) => this._onData(chunk));
    this.socket.on('error', (e) => this.emit('error', e));
    this.socket.on('close', () => {
      if (!this.closed) { this.closed = true; this.emit('close', { code: 1006, wasClean: false }); }
    });
  }

  _handshake(u) {
    const key = crypto.randomBytes(16).toString('base64');
    const pathPart = (u.pathname || '/') + (u.search || '');
    const hostHeader = u.port ? `${u.hostname}:${u.port}` : u.hostname;
    const req = [
      `GET ${pathPart} HTTP/1.1`,
      `Host: ${hostHeader}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      '',
      '',
    ].join('\r\n');
    try { this.socket.write(req); } catch (e) { this.emit('error', e); }
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (!this.handshaked) {
      const idx = this.buffer.indexOf('\r\n\r\n');
      if (idx < 0) {
        if (this.buffer.length > 16384) { this.emit('error', new Error('handshake header too large')); this.close(); }
        return;
      }
      const head = this.buffer.subarray(0, idx).toString('utf8');
      this.buffer = this.buffer.subarray(idx + 4);
      if (!/^HTTP\/1\.1 101/i.test(head)) {
        const status = head.split('\r\n')[0];
        this.emit('error', new Error(`handshake rejected: ${status}`));
        this.close();
        return;
      }
      this.handshaked = true;
      this.emit('open', {});
    }
    this._parseFrames();
  }

  _parseFrames() {
    for (;;) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        len = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      let maskKey = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + len) return;
      let payload = Buffer.from(this.buffer.subarray(offset, offset + len));
      this.buffer = this.buffer.subarray(offset + len);
      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i % 4];
      }

      if (opcode === 0x8) {
        this.closed = true;
        this.emit('close', { code: len >= 2 ? payload.readUInt16BE(0) : 1005, wasClean: true });
        try { this.socket.destroy(); } catch { /* 忽略 */ }
        return;
      }
      if (opcode === 0x9) { this._sendFrame(0xA, payload); continue; }   // ping → pong
      if (opcode === 0xA) continue;                                       // pong
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments);
          this.fragments = [];
          if (opcode !== 0x2) this.emit('message', { data: full.toString('utf8') });
        }
      }
    }
  }

  _sendFrame(opcode, payload) {
    if (!this.socket || this.socket.destroyed) return;
    const mask = crypto.randomBytes(4);
    const body = Buffer.from(payload);
    for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i % 4];
    let header;
    if (body.length < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | body.length]);
    } else if (body.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(body.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(body.length), 2);
    }
    try { this.socket.write(Buffer.concat([header, mask, body])); } catch { /* 忽略 */ }
  }

  /** 发送文本帧（本插件基本用不到，保留以便扩展） */
  send(text) {
    this._sendFrame(0x1, Buffer.from(String(text), 'utf8'));
  }

  close() {
    if (this.closed) { try { this.socket?.destroy(); } catch { /* 忽略 */ } return; }
    this.closed = true;
    try { this._sendFrame(0x8, Buffer.alloc(0)); } catch { /* 忽略 */ }
    try { this.socket?.destroy(); } catch { /* 忽略 */ }
  }

  /** Web API 风格别名，便于调用方统一写法 */
  addEventListener(type, fn) {
    this.on(type, (ev) => fn(ev ?? {}));
  }
}