// テストで共通に使う、一時ディレクトリとHTTPサーバの用意です。

import { Buffer } from "node:buffer";
import { mkdtemp, rm } from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

/** 一時ディレクトリを作って`f`に渡し、終わったら消します。 */
export async function withTempDir<T>(f: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "nix-composite-action-test-"));
  try {
    return await f(dir);
  } finally {
    await rm(dir, { recursive: true, force: true } as const);
  }
}

export interface TestServer {
  url: URL;
  /** 受けたリクエストです。 */
  requests: http.IncomingMessage[];
}

/**
 * テスト用のHTTPサーバを立てて`f`に渡し、終わったら止めます。
 * `handler`には、そのリクエストを含めたそれまでのリクエストも渡します。
 */
export async function withServer<T>(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    requests: readonly http.IncomingMessage[],
  ) => void,
  f: (server: TestServer) => Promise<T>,
): Promise<T> {
  const requests: http.IncomingMessage[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req);
    handler(req, res, requests);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    return await f({ url: new URL(`http://127.0.0.1:${port}`), requests });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err == null ? resolve() : reject(err))),
    );
  }
}

/** JSONを返します。 */
export function respondJson(res: http.ServerResponse, body: unknown): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** 本文の無い応答を返します。 */
export function respondStatus(res: http.ServerResponse, status: number): void {
  res.writeHead(status);
  res.end();
}

/** 署名は検査しないので、ペイロードだけ意味のあるJWTを作ります。 */
export function makeJwt(payload: object): string {
  const encode = (value: object): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(payload)}.signature`;
}

/** 受けたリクエストのURLです。 */
export function requestUrl(server: TestServer, index: number): URL {
  return new URL(server.requests.at(index)?.url ?? "", server.url);
}
