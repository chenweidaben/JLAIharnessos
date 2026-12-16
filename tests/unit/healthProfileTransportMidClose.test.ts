import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';

import { createFetchFhirTransport } from '../../src/bff/agents/healthProfileFhirTransport';
import {
  getFhirTransportReport,
  markFhirTransportAssembled,
  resetFhirTransportMetrics,
} from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import { getProfileEvidenceBucketReport } from '../../src/bff/agents/healthProfileEvidenceBuckets';
import type { HealthProfileSourceError } from '../../src/bff/agents/healthProfileSource';

/**
 * r80 / S61-C1 ③：**源端中途 CLOSE** 的真实 socket 反证（loopback，零真实外发）
 *
 * 运行态事实（本机 Bun 1.2.x 实测，独立探针三次）：
 *  - `fetch` + `redirect:'error'` 对 3xx 直接 reject（到不了 3xx 判错分支）→ 已改 `redirect:'manual'`；
 *  - 「响应头后写半个 body 再 abrupt `socket.destroy()`」→ `reader.read()` 在毫秒级 reject
 *    （`socket connection was closed unexpectedly`）→ 走 connection 类、`timeouts` 不涨；
 *  - 「响应头后零字节即断」→ fetch 既不 resolve 也不 reject，只能等读超时 AbortController → `timeouts` 涨；
 *  - 「声明长度但 `res.end()` 提前收尾」→ Bun 把 `content-length` **归一化为实收字节**、当完整响应交出，
 *    只能在下游 JSON 解析处暴露为 QUERY（transport 面无计数可涨）。
 * 三种形态都要有判据，不许只测其中一种就说"CLOSE 已验"。
 */

const URL_PATH = '/r4/Patient/p-1/$everything';

function startRawServer(handler: (socket: Socket) => void): Promise<{ port: number; server: Server }> {
  return new Promise((resolve) => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
      handler(socket);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as { port: number }).port,
        server: {
          close: (cb?: () => void) => {
            for (const socket of sockets) socket.destroy();
            server.close(cb);
          },
        } as unknown as Server,
      });
    });
  });
}

async function attempt(url: string, timeoutMs = 2000): Promise<unknown> {
  const transport = createFetchFhirTransport();
  try {
    await transport.get({ method: 'GET', url, headers: {}, timeoutMs, hopIndex: 0 });
    return null;
  } catch (error) {
    return error;
  }
}

let open: Server | null = null;

afterEach(() => {
  open?.close();
  open = null;
});

describe('S61-C1 ③ 源端中途 CLOSE：abrupt destroy + 声明长度 → connection 类，timeouts 不涨', () => {
  beforeEach(() => resetFhirTransportMetrics());

  it('写半个 body 后 abrupt destroy → PROFILE_READ_CONNECTION、桶 transient、timeouts=0', async () => {
    markFhirTransportAssembled();
    const started = await startRawServer((socket) => {
      socket.once('data', () => {
        socket.write(
          'HTTP/1.1 200 OK\r\nContent-Type: application/fhir+json\r\nContent-Length: 100\r\n\r\n',
        );
        socket.write('x'.repeat(50));
        setTimeout(() => socket.destroy(), 5);
      });
    });
    open = started.server;
    const error = await attempt(`http://127.0.0.1:${started.port}${URL_PATH}`, 4000);
    expect((error as HealthProfileSourceError).code).toBe('PROFILE_READ_CONNECTION');
    expect(getFhirTransportReport().window).toMatchObject({
      requests: 1,
      timeouts: 0,
      redirectRejected: 0,
      bodyTooLarge: 0,
      status429: 0,
      status5xx: 0,
      lastErrorCode: 'PROFILE_READ_CONNECTION',
    });
    expect(getProfileEvidenceBucketReport()?.codes).toEqual({ transient: 1 });
  }, 10_000);

  it('反向：正常完整响应不涨 timeouts/不产生连接类（对照组）', async () => {
    markFhirTransportAssembled();
    const body = '{"resourceType":"Bundle","type":"searchset","entry":[]}';
    const started = await startRawServer((socket) => {
      socket.once('data', () => {
        socket.write(
          `HTTP/1.1 200 OK\r\nContent-Type: application/fhir+json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
        );
        socket.end();
      });
    });
    open = started.server;
    const error = await attempt(`http://127.0.0.1:${started.port}${URL_PATH}`, 4000);
    expect(error).toBeNull();
    expect(getFhirTransportReport().window).toMatchObject({
      requests: 1,
      timeouts: 0,
      responseBytes: body.length,
      lastErrorCode: null,
    });
    expect(getProfileEvidenceBucketReport()).toBeNull();
  }, 10_000);
});
