import { lookup } from "node:dns/promises";
import { createServer, request } from "node:http";
import { BlockList, connect, isIP, type Socket } from "node:net";

const reserved = new BlockList();
for (const cidr of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
  "168.63.129.16/32",
]) {
  const [address, bits] = cidr.split("/");
  reserved.addSubnet(String(address), Number(bits));
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
reserved.addSubnet("2001::", 23, "ipv6");
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");
export function publicAddress(ip: string) {
  return isIP(ip) === 4
    ? !reserved.check(ip)
    : isIP(ip) === 6 &&
        globalV6.check(ip, "ipv6") &&
        !reserved.check(ip, "ipv6");
}
const dots = /\.+$/;
const privateName = /(^|\.)(localhost|local|internal|home\.arpa)$/;
export function allowed(url: URL, rules: readonly string[]) {
  const host = url.hostname.replace(dots, "");
  if (
    !host ||
    url.username ||
    url.password ||
    !["https:", "http:"].includes(url.protocol) ||
    privateName.test(host) ||
    host.startsWith("[") ||
    (isIP(host) && !publicAddress(host))
  ) {
    return false;
  }
  url.hostname = host;
  return (
    !rules.length ||
    rules.some((rule) => {
      const exact = rule.includes("://");
      const pattern = new URL(exact ? rule : `https://${rule}`);
      return (
        (!exact ||
          (pattern.protocol === url.protocol && pattern.port === url.port)) &&
        matchesHost(host, [pattern.hostname.replace(dots, "")])
      );
    })
  );
}

// Pin the connection to the checked answer. Never let the HTTP client resolve
// the hostname again. A CONNECT tunnel also carries WebSocket traffic.
export async function listenProxy(
  permit: (url: URL) => boolean,
  check = publicAddress
) {
  async function resolve(url: URL) {
    if (!permit(url)) {
      throw new Error("Blocked destination");
    }
    const results = await lookup(url.hostname, { all: true });
    const ip = results.find((entry) => check(entry.address))?.address;
    if (!ip) {
      throw new Error("Blocked address");
    }
    return ip;
  }
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    const forward = async () => {
      const url = new URL(req.url ?? "");
      if (url.protocol !== "http:") {
        throw new Error("Expected HTTP");
      }
      const host = await resolve(url);
      const {
        "proxy-authorization": _auth,
        "proxy-connection": _connection,
        ...forwarded
      } = req.headers;
      const headers = {
        ...forwarded,
        connection: "close",
        host: url.host,
      };
      const upstream = request(
        {
          agent: false,
          headers,
          host,
          method: req.method,
          path: url.pathname + url.search,
          port: url.port || 80,
        },
        (reply) => {
          res.writeHead(reply.statusCode ?? 502, reply.headers);
          reply.pipe(res);
        }
      );
      upstream.on("error", () => res.destroy());
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
    };
    forward().catch(() => res.writeHead(403).end());
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("connect", (req, client, head) => {
    const tunnel = async () => {
      const url = new URL(`https://${req.url}`);
      const host = await resolve(url);
      if (client.destroyed) {
        return;
      }
      const upstream = connect(Number(url.port || 443), host, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
    };
    tunnel().catch(() => client.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
  });
  await new Promise<void>((done, fail) =>
    server.once("error", fail).listen(0, "127.0.0.1", done)
  );
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Proxy unavailable");
  }
  return {
    close() {
      server.close();
      for (const socket of sockets) {
        socket.destroy();
      }
    },
    url: `http://127.0.0.1:${address.port}`,
  };
}
export const matchesHost = (host: string, patterns: readonly string[]) =>
  patterns.some((pattern) =>
    pattern.startsWith("*.")
      ? host.endsWith(pattern.slice(1))
      : host === pattern
  );
