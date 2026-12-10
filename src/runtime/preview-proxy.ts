import { readFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import { connect, type Socket } from "node:net";
import { fileURLToPath } from "node:url";

const PICKER_FILE = fileURLToPath(new URL("../../templates/picker.js", import.meta.url));
const MARKER = "__CREWMUX_BOARD_ORIGIN__";

export interface PickerProxy {
  port: number;
  close(): Promise<void>;
}

/**
 * A small HTTP + WebSocket proxy in front of one preview program. HTML responses get the picker
 * script injected (CSP and X-Frame-Options dropped from those so it runs and the frame loads);
 * everything else streams through unchanged. Listens on 127.0.0.1 only.
 *
 * The Host header is forwarded as the client sent it (localhost:<proxy port> or 127.0.0.1:<proxy
 * port>): both are loopback names that dev servers (Vite allowedHosts) accept, and apps that build
 * absolute URLs from Host stay on the proxy.
 */
export async function startPickerProxy(opts: { upstreamPort: number; boardOrigin: string; script?: string }): Promise<PickerProxy> {
  const source = opts.script ?? readFileSync(PICKER_FILE, "utf8");
  const tag = `<script>${source.split(MARKER).join(JSON.stringify(opts.boardOrigin))}</script>`;
  const sockets = new Set<Socket>();

  const server = createServer((req, res) => {
    const headers: OutgoingHttpHeaders = { ...req.headers };
    // Ask for something we can edit; non-HTML bodies are not edited, but identity is still valid for them.
    headers["accept-encoding"] = "identity";
    const up = request({ host: "127.0.0.1", port: opts.upstreamPort, method: req.method, path: req.url, headers }, (ures) => {
      // An upstream that dies mid-body must not leave the client waiting.
      ures.on("error", () => res.destroy());
      ures.on("close", () => {
        if (!ures.complete) res.destroy();
      });
      const type = String(ures.headers["content-type"] ?? "");
      if (!/^text\/html\b/i.test(type) || !wantsDocument(req)) {
        res.writeHead(ures.statusCode ?? 502, ures.statusMessage, ures.headers);
        ures.pipe(res);
        return;
      }
      const chunks: Buffer[] = [];
      ures.on("data", (c: Buffer) => chunks.push(c));
      ures.on("end", () => {
        const html = inject(Buffer.concat(chunks).toString("utf8"), tag);
        const out: IncomingHttpHeaders = { ...ures.headers };
        delete out["content-security-policy"];
        delete out["content-security-policy-report-only"];
        delete out["x-frame-options"];
        delete out["transfer-encoding"];
        delete out["content-encoding"];
        out["content-length"] = String(Buffer.byteLength(html));
        res.writeHead(ures.statusCode ?? 502, ures.statusMessage, out);
        res.end(html);
      });
    });
    up.on("error", () => {
      if (res.headersSent) return void res.destroy(); // a body already started: cut it, do not append text to it
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("preview program unreachable");
    });
    res.on("close", () => up.destroy());
    req.pipe(up);
  });

  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });

  server.on("upgrade", (req: IncomingMessage, client: Socket, head: Buffer) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    const upstream = connect({ host: "127.0.0.1", port: opts.upstreamPort });
    sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    const kill = () => {
      client.destroy();
      upstream.destroy();
    };
    upstream.on("error", kill);
    client.on("error", kill);
    upstream.on("connect", () => {
      let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      upstream.write(`${raw}\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    close: () => new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
}

/** Fragments fetched by scripts (htmx, Turbo, fetch) must not get a second picker: inject only into page loads. */
function wantsDocument(req: IncomingMessage): boolean {
  const dest = req.headers["sec-fetch-dest"];
  return dest === undefined || dest === "document" || dest === "iframe";
}

/** Before the last `</body>` (any case), else appended. */
function inject(html: string, tag: string): string {
  const i = html.toLowerCase().lastIndexOf("</body>");
  return i < 0 ? html + tag : html.slice(0, i) + tag + html.slice(i);
}
