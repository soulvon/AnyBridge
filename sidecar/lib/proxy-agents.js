import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export function proxyConnectHosts(hostname) {
  const host = String(hostname || '').trim().replace(/^\[|\]$/g, '');
  const lower = host.toLowerCase();
  if (lower === '127.0.0.1' || lower === 'localhost') return [host, '::1'];
  if (lower === '::1') return ['::1', '127.0.0.1'];
  return [host];
}

export function isLoopbackHost(rawHost) {
  const host = String(rawHost || '').trim().replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0.0.0.0') {
    return true;
  }
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (net.isIPv6(host)) {
    const bytes = ipv6ToBytes(host);
    if (bytes && bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1) return true;
  }
  return false;
}

function safeDecodeURIComponent(value) {
  const raw = String(value || '');
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((parts[0] << 24) >>> 0) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

export function ipv6ToBytes(rawIp) {
  const ip = String(rawIp || '').trim().replace(/^\[|\]$/g, '').split('%')[0];
  if (!net.isIPv6(ip)) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const groups = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = ipv4ToInt(tok);
        if (v4 === null) return null;
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = parseGroups(halves[0]);
  const right = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;

  const full = [...left, ...new Array(missing).fill(0), ...right];
  if (full.length !== 8) return null;
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) buf.writeUInt16BE(full[i], i * 2);
  return buf;
}

function matchIpv4Cidr(host, rule) {
  const [netStr, prefixStr] = rule.split('/');
  const hostInt = ipv4ToInt(host);
  const netInt = ipv4ToInt(netStr);
  const prefix = Number(prefixStr);
  if (hostInt === null || netInt === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (hostInt & mask) === (netInt & mask);
}

function matchWildcardPattern(host, pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(host);
}

/**
 * 判断目标主机是否应绕过上游代理（始终绕过回环，并兼容 NO_PROXY 与 Windows ProxyOverride）。
 */
export function shouldBypassProxy(targetHost, bypassList = '') {
  const host = String(targetHost || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return false;
  if (isLoopbackHost(host)) return true;

  const raw = String(bypassList || '').trim();
  if (!raw) return false;
  const entries = raw.split(/[;,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const entry of entries) {
    if (entry === '*') return true;
    if (entry === '<local>') {
      if (!host.includes('.')) return true;
      continue;
    }
    const clean = entry.replace(/^\[|\]$/g, '');
    if (clean.includes('/') && net.isIPv4(host)) {
      if (matchIpv4Cidr(host, clean)) return true;
      continue;
    }
    if (clean.includes('*')) {
      if (matchWildcardPattern(host, clean)) return true;
      continue;
    }
    const stripped = clean.startsWith('.') ? clean.slice(1) : clean;
    if (!stripped) continue;
    if (host === stripped || host.endsWith(`.${stripped}`)) return true;
  }
  return false;
}

/**
 * 解析环境变量或 Windows ProxyServer 字符串为带协议的合法代理 URL。
 * 绝不把 socks= / socks5:// 误拼成 http://。
 */
export function parseProxyServer(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';

  // 已带标准 scheme 的单条地址直接返回
  if (/^(?:https?|socks5h?|socks4a?):\/\//i.test(value) && !value.includes(';')) {
    return value;
  }

  const parts = value.split(';').map((s) => s.trim()).filter(Boolean);
  const byScheme = new Map();
  let bare = '';

  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq > 0 && !part.slice(0, eq).includes('://')) {
      const k = part.slice(0, eq).trim().toLowerCase();
      const v = part.slice(eq + 1).trim();
      if (v) byScheme.set(k, v);
    } else if (!bare) {
      bare = part;
    }
  }

  const formatWithDefault = (addr, defaultScheme) => {
    if (!addr) return '';
    if (/^(?:https?|socks5h?|socks4a?):\/\//i.test(addr)) return addr;
    return `${defaultScheme}://${addr}`;
  };

  if (byScheme.has('https')) return formatWithDefault(byScheme.get('https'), 'http');
  if (byScheme.has('http')) return formatWithDefault(byScheme.get('http'), 'http');
  if (byScheme.has('socks')) return formatWithDefault(byScheme.get('socks'), 'socks5h');
  if (byScheme.has('socks5')) return formatWithDefault(byScheme.get('socks5'), 'socks5h');
  if (byScheme.has('socks5h')) return formatWithDefault(byScheme.get('socks5h'), 'socks5h');
  if (bare) return formatWithDefault(bare, 'http');

  const firstEntry = byScheme.entries().next().value;
  if (firstEntry) {
    const [k, v] = firstEntry;
    return formatWithDefault(v, k.startsWith('socks') ? 'socks5h' : 'http');
  }
  return '';
}

export function isSocksProxyUrl(proxyUrl) {
  return /^socks5h?:\/\//i.test(String(proxyUrl || '').trim());
}

export function proxyBasicAuthHeader(proxyUrlObj) {
  if (!proxyUrlObj?.username && !proxyUrlObj?.password) return '';
  const user = safeDecodeURIComponent(proxyUrlObj.username || '');
  const pass = safeDecodeURIComponent(proxyUrlObj.password || '');
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

export function redactProxyUrl(proxyUrl) {
  if (!proxyUrl) return '';
  try {
    const url = new URL(proxyUrl);
    if (url.username) url.username = '***';
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return proxyUrl;
  }
}

export function proxyDefaultPort(protocol) {
  if (protocol === 'https:') return 443;
  if (protocol === 'socks5:' || protocol === 'socks5h:') return 1080;
  return 80;
}

function extractTargetHostAndPort(options, defaultPort) {
  let host = String(options.hostname || options.host || 'localhost').trim();
  let port = options.port ? Number(options.port) : 0;

  // 若调用方仅传 host: "[::1]:8443" 或 "example.com:8443" 且未传 hostname，安全拆分
  if (!options.hostname && host) {
    if (host.startsWith('[')) {
      const m = host.match(/^\[([^\]]+)\](?::(\d+))?$/);
      if (m) {
        host = m[1];
        if (!port && m[2]) port = Number(m[2]);
      }
    } else if (host.includes(':') && !net.isIPv6(host)) {
      const idx = host.lastIndexOf(':');
      const maybePort = Number(host.slice(idx + 1));
      if (Number.isInteger(maybePort) && maybePort > 0 && maybePort <= 65535) {
        host = host.slice(0, idx);
        if (!port) port = maybePort;
      }
    }
  }

  host = host.replace(/^\[|\]$/g, '');
  if (!Number.isInteger(port) || port <= 0) port = defaultPort;
  return { host, port };
}

function formatHostForAuthority(host) {
  const clean = String(host || '').replace(/^\[|\]$/g, '');
  return net.isIPv6(clean) ? `[${clean}]` : clean;
}

function connectWithFallback(proxyUrlObj, timeoutMs, onConnected, onFailed) {
  const proxyPort = Number(proxyUrlObj.port || proxyDefaultPort(proxyUrlObj.protocol));
  const proxyHosts = proxyConnectHosts(proxyUrlObj.hostname);
  const useTlsToProxy = proxyUrlObj.protocol === 'https:';
  const origProxyHost = String(proxyUrlObj.hostname || '').replace(/^\[|\]$/g, '');
  let settled = false;

  const fail = (err) => {
    if (settled) return;
    settled = true;
    onFailed(err);
  };

  const tryConnect = (attempt = 0) => {
    const proxyHost = proxyHosts[attempt];
    const socket = useTlsToProxy
      ? tls.connect({
        host: proxyHost,
        port: proxyPort,
        servername: origProxyHost && !net.isIP(origProxyHost) ? origProxyHost : undefined,
      })
      : net.connect({ host: proxyHost, port: proxyPort });
    socket.setTimeout(timeoutMs || 30_000);

    const onError = (err) => {
      socket.destroy();
      if (!settled && err?.code === 'ECONNREFUSED' && attempt + 1 < proxyHosts.length) {
        console.warn(`[proxy] upstream proxy ${proxyHost}:${proxyPort} refused; retrying ${proxyHosts[attempt + 1]}:${proxyPort}`);
        tryConnect(attempt + 1);
        return;
      }
      fail(err);
    };

    const onTimeout = () => {
      socket.destroy();
      fail(new Error(`proxy connect timeout (${proxyHost}:${proxyPort})`));
    };

    const connectEvent = useTlsToProxy ? 'secureConnect' : 'connect';
    socket.once('error', onError);
    socket.once('timeout', onTimeout);
    socket.once(connectEvent, () => {
      socket.off('error', onError);
      socket.off('timeout', onTimeout);
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      onConnected(socket);
    });
  };

  tryConnect(0);
}

export function encodeSocks5ConnectRequest(targetHost, targetPort) {
  const cleanHost = String(targetHost || '').replace(/^\[|\]$/g, '');
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(Number(targetPort) || 443, 0);

  if (net.isIPv4(cleanHost)) {
    const octets = cleanHost.split('.').map((n) => Number(n));
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01, ...octets]), portBuf]);
  }
  if (net.isIPv6(cleanHost)) {
    const v6Bytes = ipv6ToBytes(cleanHost);
    if (v6Bytes) {
      return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x04]), v6Bytes, portBuf]);
    }
  }
  const domainBuf = Buffer.from(cleanHost, 'utf8');
  if (domainBuf.length > 255) {
    throw new Error(`SOCKS5 target hostname too long: ${cleanHost}`);
  }
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, domainBuf.length]), domainBuf, portBuf]);
}

function socks5ReplyErrorMessage(code) {
  const table = {
    0x01: 'general SOCKS server failure',
    0x02: 'connection not allowed by ruleset',
    0x03: 'network unreachable',
    0x04: 'host unreachable',
    0x05: 'connection refused',
    0x06: 'TTL expired',
    0x07: 'command not supported',
    0x08: 'address type not supported',
  };
  return table[code] || `reply code 0x${code.toString(16)}`;
}

/**
 * 标准 RFC 1928 / RFC 1929 SOCKS5 隧道握手（域名走 ATYP=0x03 远程 DNS 解析，IPv4/IPv6 走 0x01/0x04）。
 */
export function connectSocks5Tunnel(proxyUrlObj, targetHost, targetPort, timeoutMs, callback) {
  let done = false;
  const finish = (err, socket) => {
    if (done) return;
    done = true;
    callback(err, socket);
  };

  const hasAuth = Boolean(proxyUrlObj.username || proxyUrlObj.password);
  const username = hasAuth ? safeDecodeURIComponent(proxyUrlObj.username || '') : '';
  const password = hasAuth ? safeDecodeURIComponent(proxyUrlObj.password || '') : '';

  connectWithFallback(
    proxyUrlObj,
    timeoutMs,
    (socket) => {
      let stage = 'method';
      let buf = Buffer.alloc(0);

      const failSocket = (err) => {
        socket.destroy();
        finish(err);
      };

      const sendConnect = () => {
        let reqBuf;
        try {
          reqBuf = encodeSocks5ConnectRequest(targetHost, targetPort);
        } catch (err) {
          failSocket(err);
          return;
        }
        stage = 'connect';
        socket.write(reqBuf);
      };

      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);

        if (stage === 'method') {
          if (buf.length < 2) return;
          const ver = buf[0];
          const method = buf[1];
          buf = buf.subarray(2);
          if (ver !== 0x05) {
            failSocket(new Error(`invalid SOCKS5 version: ${ver}`));
            return;
          }
          if (method === 0x00) {
            sendConnect();
          } else if (method === 0x02) {
            if (!hasAuth) {
              failSocket(new Error('SOCKS5 proxy requires authentication'));
              return;
            }
            const uBuf = Buffer.from(username, 'utf8');
            const pBuf = Buffer.from(password, 'utf8');
            if (uBuf.length > 255 || pBuf.length > 255) {
              failSocket(new Error('SOCKS5 credentials exceed 255 bytes'));
              return;
            }
            stage = 'auth';
            socket.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
          } else {
            failSocket(new Error(`SOCKS5 proxy rejected auth methods (0x${method.toString(16)})`));
            return;
          }
        }

        if (stage === 'auth') {
          if (buf.length < 2) return;
          const status = buf[1];
          buf = buf.subarray(2);
          if (status !== 0x00) {
            failSocket(new Error(`SOCKS5 authentication failed (status ${status})`));
            return;
          }
          sendConnect();
        }

        if (stage === 'connect') {
          if (buf.length < 4) return;
          if (buf[0] !== 0x05) {
            failSocket(new Error(`invalid SOCKS5 connect reply version: ${buf[0]}`));
            return;
          }
          if (buf[1] !== 0x00) {
            failSocket(new Error(`SOCKS5 connect failed: ${socks5ReplyErrorMessage(buf[1])}`));
            return;
          }
          const atyp = buf[3];
          let expectedLen = 0;
          if (atyp === 0x01) expectedLen = 4 + 4 + 2;
          else if (atyp === 0x04) expectedLen = 4 + 16 + 2;
          else if (atyp === 0x03) {
            if (buf.length < 5) return;
            expectedLen = 5 + buf[4] + 2;
          } else {
            failSocket(new Error(`unsupported SOCKS5 reply ATYP: ${atyp}`));
            return;
          }
          if (buf.length < expectedLen) return;

          const extra = buf.subarray(expectedLen);
          socket.off('data', onData);
          socket.off('error', onError);
          socket.off('timeout', onTimeout);
          socket.off('close', onClose);
          socket.setTimeout(0);
          if (extra.length > 0) socket.unshift(extra);
          finish(null, socket);
        }
      };

      const onError = (err) => failSocket(err);
      const onTimeout = () => failSocket(new Error('SOCKS5 handshake timeout'));
      const onClose = () => {
        if (!done) finish(new Error('SOCKS5 proxy closed connection during handshake'));
      };

      socket.on('data', onData);
      socket.once('error', onError);
      socket.once('timeout', onTimeout);
      socket.once('close', onClose);

      const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
      socket.write(greeting);
    },
    (err) => finish(err),
  );
}

function upgradeToTls(rawSocket, options, targetHost, finish) {
  const cleanTarget = String(options.servername || targetHost || '').replace(/^\[|\]$/g, '');
  const tlsOptions = {
    socket: rawSocket,
    ALPNProtocols: options.ALPNProtocols,
  };
  if (typeof options.rejectUnauthorized === 'boolean') {
    tlsOptions.rejectUnauthorized = options.rejectUnauthorized;
  }
  if (options.ca !== undefined) tlsOptions.ca = options.ca;
  if (options.cert !== undefined) tlsOptions.cert = options.cert;
  if (options.key !== undefined) tlsOptions.key = options.key;
  if (options.minVersion !== undefined) tlsOptions.minVersion = options.minVersion;
  if (options.maxVersion !== undefined) tlsOptions.maxVersion = options.maxVersion;
  if (cleanTarget && !net.isIP(cleanTarget)) {
    tlsOptions.servername = cleanTarget;
  }
  const tlsSocket = tls.connect(tlsOptions, () => finish(null, tlsSocket));
  tlsSocket.once('error', (err) => finish(err));
}

export class HttpsOverHttpProxyAgent extends https.Agent {
  constructor(proxyUrl, options = {}) {
    super(options);
    this.proxy = new URL(proxyUrl);
  }

  createConnection(options, callback) {
    const { host: targetHost, port: targetPort } = extractTargetHostAndPort(options, 443);
    const authority = `${formatHostForAuthority(targetHost)}:${targetPort}`;
    let done = false;
    const finish = (err, socket) => {
      if (done) return;
      done = true;
      callback(err, socket);
    };

    connectWithFallback(
      this.proxy,
      options.timeout || 30_000,
      (proxySocket) => {
        const lines = [
          `CONNECT ${authority} HTTP/1.1`,
          `Host: ${authority}`,
          'Proxy-Connection: Keep-Alive',
          'Connection: Keep-Alive',
        ];
        const auth = proxyBasicAuthHeader(this.proxy);
        if (auth) lines.push(`Proxy-Authorization: ${auth}`);
        lines.push('', '');
        proxySocket.write(lines.join('\r\n'));

        let header = Buffer.alloc(0);
        const cleanupListeners = () => {
          proxySocket.off('data', onData);
          proxySocket.off('error', onError);
          proxySocket.off('timeout', onTimeout);
          proxySocket.off('close', onClose);
        };
        const onData = (chunk) => {
          header = Buffer.concat([header, chunk]);
          const end = header.indexOf('\r\n\r\n');
          if (end < 0) return;
          cleanupListeners();
          const statusLine = header.subarray(0, end).toString('latin1').split('\r\n')[0] || '';
          if (!/^HTTP\/\d(?:\.\d)? 2\d\d\b/.test(statusLine)) {
            proxySocket.destroy();
            finish(new Error(`proxy CONNECT failed: ${statusLine || 'no response'}`));
            return;
          }
          const extra = header.subarray(end + 4);
          proxySocket.setTimeout(0);
          if (extra.length > 0) proxySocket.unshift(extra);
          upgradeToTls(proxySocket, options, targetHost, finish);
        };
        const onError = (err) => {
          cleanupListeners();
          proxySocket.destroy();
          finish(err);
        };
        const onTimeout = () => {
          cleanupListeners();
          proxySocket.destroy();
          finish(new Error('proxy CONNECT timeout'));
        };
        const onClose = () => {
          cleanupListeners();
          if (!done) finish(new Error('proxy closed connection during CONNECT'));
        };
        proxySocket.on('data', onData);
        proxySocket.once('error', onError);
        proxySocket.once('timeout', onTimeout);
        proxySocket.once('close', onClose);
      },
      (err) => finish(err),
    );
  }
}

export class HttpOverHttpProxyAgent extends http.Agent {
  constructor(proxyUrl, options = {}) {
    super(options);
    this.proxy = new URL(proxyUrl);
  }

  addRequest(req, options) {
    const { host: targetHost, port: targetPort } = extractTargetHostAndPort(options, 80);
    const authorityHost = formatHostForAuthority(targetHost);
    const hostPort = targetPort === 80 ? authorityHost : `${authorityHost}:${targetPort}`;
    if (!/^https?:\/\//i.test(req.path || '')) {
      const normalizedPath = req.path?.startsWith('/') ? req.path : `/${req.path || ''}`;
      req.path = `http://${hostPort}${normalizedPath}`;
    }
    const auth = proxyBasicAuthHeader(this.proxy);
    if (auth && !req.getHeader('proxy-authorization')) {
      req.setHeader('proxy-authorization', auth);
    }
    // 若客户端在 addRequest 前已隐式序列化请求头，清空重建确保绝对 URI 与认证头生效
    if (req._header) {
      req._header = null;
      req._implicitHeader();
    }
    return super.addRequest(req, options);
  }

  createConnection(options, callback) {
    connectWithFallback(
      this.proxy,
      options.timeout || 30_000,
      (socket) => {
        socket.setTimeout(0);
        callback(null, socket);
      },
      (err) => callback(err),
    );
  }
}

export class Socks5HttpsProxyAgent extends https.Agent {
  constructor(proxyUrl, options = {}) {
    super(options);
    this.proxy = new URL(proxyUrl);
  }

  createConnection(options, callback) {
    const { host: targetHost, port: targetPort } = extractTargetHostAndPort(options, 443);
    let done = false;
    const finish = (err, socket) => {
      if (done) return;
      done = true;
      callback(err, socket);
    };
    connectSocks5Tunnel(this.proxy, targetHost, targetPort, options.timeout || 30_000, (err, rawSocket) => {
      if (err) {
        finish(err);
        return;
      }
      upgradeToTls(rawSocket, options, targetHost, finish);
    });
  }
}

export class Socks5HttpProxyAgent extends http.Agent {
  constructor(proxyUrl, options = {}) {
    super(options);
    this.proxy = new URL(proxyUrl);
  }

  createConnection(options, callback) {
    const { host: targetHost, port: targetPort } = extractTargetHostAndPort(options, 80);
    connectSocks5Tunnel(this.proxy, targetHost, targetPort, options.timeout || 30_000, callback);
  }
}

export function createOutboundProxyAgent(protocol, proxyUrl, options = {}) {
  const isHttps = protocol === 'https' || protocol === 'https:';
  if (isSocksProxyUrl(proxyUrl)) {
    return isHttps
      ? new Socks5HttpsProxyAgent(proxyUrl, options)
      : new Socks5HttpProxyAgent(proxyUrl, options);
  }
  return isHttps
    ? new HttpsOverHttpProxyAgent(proxyUrl, options)
    : new HttpOverHttpProxyAgent(proxyUrl, options);
}
