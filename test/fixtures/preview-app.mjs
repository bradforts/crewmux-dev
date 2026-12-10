// Tiny program for preview tests: serves the commit's marker.txt on $PORT.
// Flags: --xfo (send X-Frame-Options: DENY), --exit-after-ms=N (exit N ms after listening),
// --never-listen (just sleep), --ignore-term (survive SIGTERM: only SIGKILL stops it).
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const args = process.argv.slice(2);
if (args.includes("--ignore-term")) process.on("SIGTERM", () => {});
if (args.includes("--never-listen")) {
  setInterval(() => {}, 1 << 30);
} else {
  const xfo = args.includes("--xfo");
  const exitAfter = args.find((a) => a.startsWith("--exit-after-ms="));
  const server = createServer((req, res) => {
    const headers = { "content-type": "text/plain" };
    if (xfo) headers["x-frame-options"] = "DENY";
    if (req.url === "/env") {
      res.writeHead(200, { ...headers, "content-type": "application/json" });
      res.end(JSON.stringify(process.env));
      return;
    }
    if (args.includes("--html")) {
      res.writeHead(200, { ...headers, "content-type": "text/html" });
      res.end(`<html><body>app ${readFileSync("marker.txt", "utf8").trim()}</body></html>`);
      return;
    }
    res.writeHead(200, headers);
    res.end(`app ${readFileSync("marker.txt", "utf8").trim()}`);
  });
  server.listen(Number(process.env.PORT), "127.0.0.1", () => {
    console.log(`listening on ${process.env.PORT}`);
    if (exitAfter) setTimeout(() => process.exit(0), Number(exitAfter.split("=")[1]));
  });
}
