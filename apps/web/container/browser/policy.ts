export interface Claim {
  hosts: string[];
  token: string;
}
export const matchesHost = (host: string, patterns: readonly string[]) =>
  patterns.some((pattern) =>
    pattern.startsWith("*.")
      ? host.endsWith(pattern.slice(1))
      : host === pattern
  );

// Mirror the container's HTTPS intercept. Never send a token to another port,
// even when the hostname carries credentials on 443.
export function intercepted(url: URL, hosts: string[]) {
  return (
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    !url.hostname.endsWith(".") &&
    matchesHost(url.hostname, hosts)
  );
}
interface Paused {
  authorized: boolean;
  headers: Record<string, string>;
  origin?: string;
  type: string;
  url: string;
}
const header = "x-agentum-egress-token";
export function authorizeHeaders(request: Paused, claim?: Claim) {
  const headers = Object.entries(request.headers)
    .filter(([name]) => name.toLowerCase() !== header)
    .map(([name, value]) => ({ name, value }));
  const url = new URL(request.url);
  if (
    claim &&
    intercepted(url, claim.hosts) &&
    request.type !== "WebSocket" &&
    (request.type === "Document"
      ? request.authorized
      : request.origin === url.origin)
  ) {
    headers.push({ name: header, value: claim.token });
  }
  return headers;
}
