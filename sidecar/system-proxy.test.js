import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as systemProxy from './system-proxy.js';
import { encodeSocks5ConnectRequest } from './lib/proxy-agents.js';

const { httpsAgentFor, httpAgentFor, _setProxyHealthForTest } = systemProxy;

// 2026-10-30 事故：FlClash 退出后系统代理注册表残留 ProxyEnable=1 → 127.0.0.1:7897，
// 端口已无进程监听，sidecar 若继续按该地址建 agent，上游请求全部
// proxyconnect ECONNREFUSED。健康探测置为不可用后必须降级直连。
//
// 用固定注入地址（127.0.0.1:9，discard 端口，任何机器都无监听）：
// 此前不注入地址，测试结果依赖宿主机是否配置了系统代理——CI 的
// ubuntu/windows 没有，`代理恢复`用例两平台必挂（2026-10-31 实测）。

const FAKE_PROXY = 'http://127.0.0.1:9';

function startEchoHttpServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: req.url, host: req.headers.host }));
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function startSocks5Proxy({ username = '', password = '', redirectTargetPort }) {
  return new Promise((resolve) => {
    const seen = [];
    const server = net.createServer((client) => {
      let stage = 'greeting';
      let buf = Buffer.alloc(0);
      let upstream = null;

      const onData = (chunk) => {
        if (stage === 'tunnel') {
          upstream?.write(chunk);
          return;
        }
        buf = Buffer.concat([buf, chunk]);
        if (stage === 'greeting') {
          if (buf.length < 2) return;
          const nMethods = buf[1];
          if (buf.length < 2 + nMethods) return;
          const methods = buf.subarray(2, 2 + nMethods);
          buf = buf.subarray(2 + nMethods);
          const needAuth = Boolean(username || password);
          if (needAuth) {
            if (!methods.includes(0x02)) {
              client.end(Buffer.from([0x05, 0xff]));
              return;
            }
            client.write(Buffer.from([0x05, 0x02]));
            stage = 'auth';
          } else {
            client.write(Buffer.from([0x05, 0x00]));
            stage = 'request';
          }
        }
        if (stage === 'auth') {
          if (buf.length < 2) return;
          const uLen = buf[1];
          if (buf.length < 2 + uLen + 1) return;
          const u = buf.subarray(2, 2 + uLen).toString('utf8');
          const pLen = buf[2 + uLen];
          if (buf.length < 3 + uLen + pLen) return;
          const p = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
          buf = buf.subarray(3 + uLen + pLen);
          if (u !== username || p !== password) {
            client.end(Buffer.from([0x01, 0x01]));
            return;
          }
          client.write(Buffer.from([0x01, 0x00]));
          stage = 'request';
        }
        if (stage === 'request') {
          if (buf.length < 5) return;
          const cmd = buf[1];
          const atyp = buf[3];
          let host = '';
          let offset = 4;
          if (atyp === 0x01) {
            if (buf.length < 10) return;
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
            offset = 8;
          } else if (atyp === 0x03) {
            const len = buf[4];
            if (buf.length < 5 + len + 2) return;
            host = buf.subarray(5, 5 + len).toString('utf8');
            offset = 5 + len;
          } else {
            client.end();
            return;
          }
          const port = buf.readUInt16BE(offset);
          const rest = buf.subarray(offset + 2);
          seen.push({ cmd, atyp, host, port });

          upstream = net.connect({ host: '127.0.0.1', port: redirectTargetPort }, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            stage = 'tunnel';
            if (rest.length) upstream.write(rest);
          });
          upstream.on('data', (d) => client.write(d));
          upstream.on('end', () => client.end());
          upstream.on('error', () => client.destroy());
        }
      };

      client.on('data', onData);
      client.on('close', () => upstream?.destroy());
      client.on('error', () => upstream?.destroy());
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, seen });
    });
  });
}

function startAuthHttpProxy({ expectedAuth, redirectTargetPort }) {
  return new Promise((resolve) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push({
        method: req.method,
        url: req.url,
        proxyAuth: req.headers['proxy-authorization'] || '',
      });
      if (expectedAuth && req.headers['proxy-authorization'] !== expectedAuth) {
        res.writeHead(407, { 'proxy-authenticate': 'Basic realm="test"' });
        res.end('proxy auth required');
        return;
      }
      const parsed = new URL(req.url);
      const fwd = http.request({
        hostname: '127.0.0.1',
        port: redirectTargetPort,
        path: parsed.pathname + parsed.search,
        method: req.method,
        headers: { host: parsed.host },
      }, (upRes) => {
        res.writeHead(upRes.statusCode || 200, upRes.headers);
        upRes.pipe(res);
      });
      req.pipe(fwd);
    });
    server.on('connect', (req, clientSocket, head) => {
      seen.push({
        method: 'CONNECT',
        url: req.url,
        proxyAuth: req.headers['proxy-authorization'] || '',
      });
      if (expectedAuth && req.headers['proxy-authorization'] !== expectedAuth) {
        clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        return;
      }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const upstream = net.connect({ host: '127.0.0.1', port: redirectTargetPort }, () => {
        if (head?.length) upstream.write(head);
        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);
      });
      upstream.on('error', () => clientSocket.destroy());
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, seen });
    });
  });
}

function httpGet({ hostname, port, path: reqPath, agent }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path: reqPath, method: 'GET', agent }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ statusCode: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('proxy health degraded → httpsAgentFor falls back to direct agent', () => {
  _setProxyHealthForTest(false, FAKE_PROXY);
  const direct = new https.Agent({ keepAlive: false });
  const agent = httpsAgentFor(direct, 'api.openai.com');
  assert.equal(agent, direct, '代理不可用时应原样返回直连 agent');
});

test('proxy health restored → httpsAgentFor returns a proxy agent again', () => {
  _setProxyHealthForTest(true, FAKE_PROXY);
  const direct = new https.Agent({ keepAlive: false });
  const agent = httpsAgentFor(direct, 'api.openai.com');
  assert.notEqual(agent, direct, '代理恢复后应返回经系统代理的 agent');
  assert.equal(agent.proxy.href, 'http://127.0.0.1:9/', '恢复后必须使用注入的代理地址');
});

test('parseProxyServer preserves socks= as socks5h:// and never rewrites socks to http://', () => {
  assert.equal(typeof systemProxy.parseProxyServer, 'function', 'parseProxyServer 必须导出');
  assert.equal(systemProxy.parseProxyServer('socks=127.0.0.1:1080'), 'socks5h://127.0.0.1:1080');
  assert.equal(
    systemProxy.parseProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892'),
    'http://127.0.0.1:7891',
  );
  assert.equal(
    systemProxy.parseProxyServer('socks5://alice:s3cr3t@127.0.0.1:10808'),
    'socks5://alice:s3cr3t@127.0.0.1:10808',
  );
  assert.equal(
    systemProxy.parseProxyServer('127.0.0.1:7897'),
    'http://127.0.0.1:7897',
  );
});

test('loopback hosts and Windows ProxyOverride wildcards bypass outbound proxy', () => {
  assert.equal(typeof systemProxy.shouldBypassProxy, 'function', 'shouldBypassProxy 必须导出');
  assert.equal(systemProxy.shouldBypassProxy('127.0.0.1', ''), true);
  assert.equal(systemProxy.shouldBypassProxy('localhost', ''), true);
  assert.equal(systemProxy.shouldBypassProxy('::1', ''), true);
  assert.equal(systemProxy.shouldBypassProxy('api.corp.local', 'localhost;127.*;*.corp.local;<local>'), true);
  assert.equal(systemProxy.shouldBypassProxy('10.20.30.40', '10.*;192.168.*'), true);
  assert.equal(systemProxy.shouldBypassProxy('api.openai.com', 'localhost;127.*;*.corp.local;<local>'), false);

  _setProxyHealthForTest(true, FAKE_PROXY);
  const directHttps = new https.Agent({ keepAlive: false });
  const directHttp = new http.Agent({ keepAlive: false });
  assert.equal(httpsAgentFor(directHttps, '127.0.0.1'), directHttps, '127.0.0.1 不得走外部代理');
  assert.equal(httpAgentFor(directHttp, 'localhost'), directHttp, 'localhost 不得走外部代理');
});

test('SOCKS5 proxy with username/password auth tunnels HTTP traffic via remote domain resolution', async () => {
  const echo = await startEchoHttpServer();
  const socks = await startSocks5Proxy({
    username: 'u1',
    password: 'p1',
    redirectTargetPort: echo.port,
  });
  try {
    _setProxyHealthForTest(true, `socks5h://u1:p1@127.0.0.1:${socks.port}`);
    const agent = httpAgentFor(undefined, 'api.provider.test');
    const res = await httpGet({
      hostname: 'api.provider.test',
      port: 80,
      path: '/v1/models',
      agent,
    });
    assert.equal(res.statusCode, 200);
    const parsed = JSON.parse(res.text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.url, '/v1/models');
    assert.equal(socks.seen.length, 1);
    assert.equal(socks.seen[0].atyp, 0x03, '域名必须走 ATYP=0x03 远程 DNS 解析');
    assert.equal(socks.seen[0].host, 'api.provider.test');
    agent.destroy();
  } finally {
    _setProxyHealthForTest(true, FAKE_PROXY);
    await new Promise((r) => socks.server.close(r));
    await new Promise((r) => echo.server.close(r));
  }
});

test('HTTP proxy forwards http:// upstream with Proxy-Authorization header', async () => {
  const echo = await startEchoHttpServer();
  const expectedAuth = `Basic ${Buffer.from('bob:pw123').toString('base64')}`;
  const proxy = await startAuthHttpProxy({
    expectedAuth,
    redirectTargetPort: echo.port,
  });
  try {
    _setProxyHealthForTest(true, `http://bob:pw123@127.0.0.1:${proxy.port}`);
    const agent = httpAgentFor(undefined, 'relay.example.com');
    const res = await httpGet({
      hostname: 'relay.example.com',
      port: 80,
      path: '/v1/chat/completions',
      agent,
    });
    assert.equal(res.statusCode, 200);
    assert.equal(proxy.seen.length, 1);
    assert.equal(proxy.seen[0].proxyAuth, expectedAuth);
    assert.equal(proxy.seen[0].url, 'http://relay.example.com/v1/chat/completions');
    agent.destroy();
  } finally {
    _setProxyHealthForTest(true, FAKE_PROXY);
    await new Promise((r) => proxy.server.close(r));
    await new Promise((r) => echo.server.close(r));
  }
});

test('HTTPS over HTTP CONNECT sends Proxy-Authorization and initiates TLS handshake', async () => {
  const expectedAuth = `Basic ${Buffer.from('carol:pass42').toString('base64')}`;
  const tlsTarget = await new Promise((resolve) => {
    const received = [];
    const srv = net.createServer((sock) => {
      sock.once('data', (chunk) => {
        received.push(chunk);
        sock.destroy();
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port, received }));
  });
  const proxy = await startAuthHttpProxy({
    expectedAuth,
    redirectTargetPort: tlsTarget.port,
  });
  try {
    _setProxyHealthForTest(true, `http://carol:pass42@127.0.0.1:${proxy.port}`);
    const agent = httpsAgentFor(undefined, 'api.anthropic.com');
    await assert.rejects(
      () => new Promise((resolve, reject) => {
        const req = https.request({
          hostname: 'api.anthropic.com',
          port: 443,
          path: '/v1/messages',
          method: 'POST',
          agent,
        }, resolve);
        req.on('error', reject);
        req.end('{}');
      }),
    );
    assert.equal(proxy.seen.length, 1);
    assert.equal(proxy.seen[0].method, 'CONNECT');
    assert.equal(proxy.seen[0].url, 'api.anthropic.com:443');
    assert.equal(proxy.seen[0].proxyAuth, expectedAuth);
    assert.equal(tlsTarget.received.length, 1, 'CONNECT 建通后必须收到 TLS ClientHello');
    // TLS ClientHello 首字节 0x16 (Handshake)，且应包含 SNI 域名
    assert.equal(tlsTarget.received[0][0], 0x16);
    assert.ok(tlsTarget.received[0].includes(Buffer.from('api.anthropic.com')), 'TLS ClientHello 必须透传 SNI servername');
    agent.destroy();
  } finally {
    _setProxyHealthForTest(true, FAKE_PROXY);
    await new Promise((r) => proxy.server.close(r));
    await new Promise((r) => tlsTarget.server.close(r));
  }
});

test('byok-config.json UPSTREAM_PROXY_MODE supports direct and fail-closed custom modes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-sysproxy-'));
  const prevCfgDir = process.env.BYOK_CONFIG_DIR;
  const prevHttpsProxy = process.env.HTTPS_PROXY;
  const prevExplicit = process.env.ANYBRIDGE_UPSTREAM_PROXY;
  try {
    process.env.BYOK_CONFIG_DIR = tmpDir;
    process.env.HTTPS_PROXY = 'http://127.0.0.1:7890';
    delete process.env.ANYBRIDGE_UPSTREAM_PROXY;

    // 1) direct 模式：即使存在 HTTPS_PROXY 也强制直连
    fs.writeFileSync(
      path.join(tmpDir, 'byok-config.json'),
      JSON.stringify({ values: { UPSTREAM_PROXY_MODE: 'direct', UPSTREAM_PROXY_URL: 'http://127.0.0.1:9999' } }),
    );
    _setProxyHealthForTest(true, undefined);
    const direct = new https.Agent({ keepAlive: false });
    assert.equal(httpsAgentFor(direct, 'api.openai.com'), direct, 'direct 模式必须忽略系统/环境变量代理');

    // 2) custom 模式：代理端口不健康时不得静默降级直连（fail-closed）
    fs.writeFileSync(
      path.join(tmpDir, 'byok-config.json'),
      JSON.stringify({ values: { UPSTREAM_PROXY_MODE: 'custom', UPSTREAM_PROXY_URL: 'socks5://127.0.0.1:9' } }),
    );
    _setProxyHealthForTest(false, undefined);
    const customAgent = httpsAgentFor(direct, 'api.openai.com');
    assert.notEqual(customAgent, direct, 'custom 模式下不得静默降级直连');
    assert.equal(customAgent.proxy.href, 'socks5://127.0.0.1:9');
  } finally {
    if (prevCfgDir === undefined) delete process.env.BYOK_CONFIG_DIR;
    else process.env.BYOK_CONFIG_DIR = prevCfgDir;
    if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttpsProxy;
    if (prevExplicit === undefined) delete process.env.ANYBRIDGE_UPSTREAM_PROXY;
    else process.env.ANYBRIDGE_UPSTREAM_PROXY = prevExplicit;
    _setProxyHealthForTest(true, FAKE_PROXY);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SOCKS5 connect encoder uses ATYP=0x04 for IPv6 literals and CONNECT fails fast on early EOF', async () => {
  const v6Req = encodeSocks5ConnectRequest('2606:4700::1', 443);
  assert.equal(v6Req[0], 0x05);
  assert.equal(v6Req[3], 0x04, 'IPv6 目标必须使用 ATYP=0x04');
  assert.equal(v6Req.length, 4 + 16 + 2);
  assert.equal(v6Req.readUInt16BE(4), 0x2606);
  assert.equal(v6Req.readUInt16BE(6), 0x4700);
  assert.equal(v6Req.readUInt16BE(18), 0x0001);
  assert.equal(v6Req.readUInt16BE(20), 443);

  const eofProxy = await new Promise((resolve) => {
    const srv = net.createServer((sock) => sock.destroy());
    srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port }));
  });
  try {
    _setProxyHealthForTest(true, `http://127.0.0.1:${eofProxy.port}`);
    const agent = httpsAgentFor(undefined, 'api.openai.com');
    const started = Date.now();
    await assert.rejects(
      () => new Promise((resolve, reject) => {
        const req = https.request({
          hostname: 'api.openai.com',
          port: 443,
          path: '/v1/models',
          agent,
          timeout: 5000,
        }, resolve);
        req.once('error', reject);
        req.end();
      }),
      /closed connection during CONNECT|socket hang up|ECONNRESET/i,
    );
    assert.ok(Date.now() - started < 2000, '代理早关闭应立即失败，不能卡死到超时');
    agent.destroy();
  } finally {
    _setProxyHealthForTest(true, FAKE_PROXY);
    await new Promise((r) => eofProxy.server.close(r));
  }
});
