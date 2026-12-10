import { createServer, request, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { startPickerProxy, type PickerProxy } from "../src/runtime/preview-proxy.js";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
});

async function upstream(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return { server, port: (server.address() as { port: number }).port };
}
async function proxy(upstreamPort: number, boardOrigin = "http://127.0.0.1:4000"): Promise<PickerProxy> {
  const p = await startPickerProxy({ upstreamPort, boardOrigin, script: "var o=__CREWMUX_BOARD_ORIGIN__;" });
  closers.push(() => p.close());
  return p;
}

describe("picker proxy", () => {
  it("injects the picker into HTML before </body> and fixes content-length", async () => {
    const up = await upstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.write("<html><body><h1>hi</h1>");
      res.end("</body></html>"); // chunked
    });
    const p = await proxy(up.port);
    const res = await fetch(`http://127.0.0.1:${p.port}/`);
    const body = await res.text();
    expect(body).toBe('<html><body><h1>hi</h1><script>var o="http://127.0.0.1:4000";</script></body></html>');
    expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(body)));
  });

  it("gzip HTML from upstream is still injected (proxy asks for identity)", async () => {
    const up = await upstream((req, res) => {
      const gz = String(req.headers["accept-encoding"] ?? "").includes("gzip");
      const html = "<body>x</body>";
      res.writeHead(200, { "content-type": "text/html", ...(gz ? { "content-encoding": "gzip" } : {}) });
      res.end(gz ? gzipSync(html) : html);
    });
    const p = await proxy(up.port);
    const res = await fetch(`http://127.0.0.1:${p.port}/`, { headers: { "accept-encoding": "gzip" } });
    expect(await res.text()).toContain("<script>var o=");
  });

  it("non-HTML passes byte-identical; CSP and X-Frame-Options are dropped only from HTML", async () => {
    const bytes = Buffer.from([0, 1, 2, 255, 254, 60, 47, 98, 111, 100, 121, 62]);
    const up = await upstream((req, res) => {
      const h = { "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY" };
      if (req.url === "/a.bin") {
        res.writeHead(200, { ...h, "content-type": "application/octet-stream" });
        res.end(bytes);
      } else {
        res.writeHead(200, { ...h, "content-type": "text/html" });
        res.end("<p>x</p>");
      }
    });
    const p = await proxy(up.port);
    const bin = await fetch(`http://127.0.0.1:${p.port}/a.bin`);
    expect(Buffer.from(await bin.arrayBuffer()).equals(bytes)).toBe(true);
    expect(bin.headers.get("x-frame-options")).toBe("DENY");
    expect(bin.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    const html = await fetch(`http://127.0.0.1:${p.port}/`);
    await html.text();
    expect(html.headers.get("x-frame-options")).toBeNull();
    expect(html.headers.get("content-security-policy")).toBeNull();
  });

  it("HTML fetched by a script (sec-fetch-dest: empty) is left alone; document and iframe loads get the picker", async () => {
    const up = await upstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<div>fragment</div>");
    });
    const p = await proxy(up.port);
    const url = `http://127.0.0.1:${p.port}/`;
    // fetch() forbids setting sec-fetch-*, so use node's http client
    const get = (dest?: string) => new Promise<string>((resolve, reject) => {
      request(url, { headers: dest ? { "sec-fetch-dest": dest } : {} }, (res) => {
        let t = "";
        res.on("data", (d) => (t += d));
        res.on("end", () => resolve(t));
      }).on("error", reject).end();
    });
    expect(await get("empty")).toBe("<div>fragment</div>");
    expect(await get("document")).toContain("<script>");
    expect(await get("iframe")).toContain("<script>");
    expect(await get()).toContain("<script>");
  });

  it("502 when the preview program is unreachable", async () => {
    const up = await upstream(() => {});
    const port = up.port;
    await new Promise<void>((r) => { up.server.closeAllConnections(); up.server.close(() => r()); });
    const p = await proxy(port);
    const res = await fetch(`http://127.0.0.1:${p.port}/`);
    expect(res.status).toBe(502);
    expect(await res.text()).toBe("preview program unreachable");
  });

  it("an upstream that dies mid-way through a non-HTML body ends the client request instead of hanging", async () => {
    const up = await upstream((req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "1000000" });
      res.write(Buffer.alloc(1000));
      setTimeout(() => req.socket.destroy(), 50);
    });
    const p = await proxy(up.port);
    const outcome = await Promise.race([
      fetch(`http://127.0.0.1:${p.port}/big.bin`).then((r) => r.arrayBuffer()).then(() => "ended", () => "errored"),
      new Promise<string>((r) => setTimeout(() => r("hung"), 3000)),
    ]);
    expect(outcome).not.toBe("hung");
  });

  it("WebSocket upgrade is forwarded", async () => {
    const up = await upstream(() => {});
    up.server.on("upgrade", (_req, sock: Socket) => {
      closers.push(() => void sock.destroy());
      sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
      sock.on("data", (d) => sock.write(d));
    });
    const p = await proxy(up.port);
    const client = connect({ host: "127.0.0.1", port: p.port });
    closers.push(() => void client.destroy());
    client.write("GET /ws HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: x\r\n\r\n");
    let got = "";
    const echoed = new Promise<void>((resolve) => {
      client.on("data", (d) => {
        got += d.toString();
        if (got.includes("101") && !got.includes("hello")) client.write("hello");
        if (got.endsWith("hello")) resolve();
      });
    });
    await echoed;
    expect(got).toContain("101 Switching Protocols");
    expect(got.endsWith("hello")).toBe(true);
  });

  it("the script carries the board origin", async () => {
    const up = await upstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<div>no body tag</div>");
    });
    const p = await proxy(up.port, "http://127.0.0.1:4000");
    const body = await (await fetch(`http://127.0.0.1:${p.port}/`)).text();
    expect(body).toContain('"http://127.0.0.1:4000"');
  });
});
