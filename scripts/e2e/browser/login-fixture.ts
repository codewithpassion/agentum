#!/usr/bin/env bun
// The login site for the saved-state end-to-end flow (docs/v4/browser-control.md,
// "Saved browser state", Tests). HTTPS, so `fill_secret` may fill it.
//
// /login     a password field and a Sign in button. Signing in asks the
//            server for a token, keeps it in IndexedDB, then rotates it on a
//            timer: ROTATIONS times, ROTATE_MS apart, each time trading the
//            current token for a new one. The server forgets the old token.
// /app       reads the token from IndexedDB and asks /whoami. Its title is
//            `alice r<n>` only when the server accepts that token, which it
//            does for the newest one alone. A stale restore shows `Rejected`.
//
// Exported for in-process use; run directly (`bun login-fixture.ts`) it reads
// PORT, CERT, KEY and PASSWORD from the environment, for a docker container.
import { randomUUID } from "node:crypto";
import { env, file, serve } from "bun";

export const ROTATIONS = 2;
const ROTATE_MS = 700;

const page = (title: string, body: string) =>
  new Response(`<!doctype html><title>${title}</title>${body}`, {
    headers: { "Cache-Control": "no-store", "Content-Type": "text/html" },
  });

// Shared by both pages: one IndexedDB store holding the current token.
const store = `const db=()=>new Promise((ok,no)=>{const r=indexedDB.open("auth",1);r.onupgradeneeded=()=>r.result.createObjectStore("tokens");r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error)});
const put=async v=>{const d=await db();await new Promise((ok,no)=>{const t=d.transaction("tokens","readwrite");t.objectStore("tokens").put(v,"current");t.oncomplete=ok;t.onerror=()=>no(t.error)})};
const get=async()=>{const d=await db();return await new Promise((ok,no)=>{const r=d.transaction("tokens").objectStore("tokens").get("current");r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error)})};`;

const login = `<label>Password <input aria-label="Password" type=password id=pw></label>
<button onclick="signIn()">Sign in</button>
<script>${store}
async function signIn(){
 const r=await fetch("/session",{method:"POST",body:JSON.stringify({password:pw.value})});
 if(!r.ok){document.title="Wrong password";return}
 let s=await r.json();await put({...s,at:new Date()});document.title="Signed in r"+s.n;
 for(let i=0;i<${ROTATIONS};i++){
  await new Promise(ok=>setTimeout(ok,${ROTATE_MS}));
  const x=await fetch("/rotate",{method:"POST",body:JSON.stringify({token:(await get()).token})});
  if(!x.ok){document.title="Rotation refused";return}
  s=await x.json();await put({...s,at:new Date()});document.title="Signed in r"+s.n;
 }
}</script>`;

const app = `<h1 id=who>Checking</h1><script>${store}
(async()=>{const v=await get();
 const r=v?await fetch("/whoami",{headers:{authorization:"Bearer "+v.token}}):null;
 const s=r&&r.ok?await r.json():null;
 document.title=s?"alice r"+s.n:"Rejected";who.textContent=document.title})();</script>`;

export interface FixtureState {
  /** Sign-ins, and `/whoami` calls with the newest token or another one. */
  counts: { accepted: number; rejected: number; signIns: number };
  /** The rotation number of the newest token, 0 for the first sign-in. */
  newest: number;
}
export interface LoginFixture {
  readonly port: number;
  readonly state: () => Promise<FixtureState>;
  readonly stop: () => void;
}

export function startLoginFixture(options: {
  cert: string;
  key: string;
  password: string;
  port?: number;
  hostname?: string;
}): LoginFixture {
  let token = "";
  let n = 0;
  const counts = { accepted: 0, rejected: 0, signIns: 0 };
  const issue = (next: number) => {
    token = randomUUID();
    n = next;
    return Response.json({ n, token });
  };
  const session = async (request: Request) => {
    const { password } = (await request.json()) as { password: string };
    if (password !== options.password) {
      return new Response("no", { status: 403 });
    }
    counts.signIns += 1;
    return issue(0);
  };
  const rotate = async (request: Request) => {
    const body = (await request.json()) as { token: string };
    return body.token === token && token
      ? issue(n + 1)
      : new Response("stale", { status: 401 });
  };
  const whoami = (request: Request) => {
    const ok =
      token !== "" &&
      request.headers.get("authorization") === `Bearer ${token}`;
    counts[ok ? "accepted" : "rejected"] += 1;
    return ok
      ? Response.json({ n, user: "alice" })
      : new Response("stale", { status: 401 });
  };
  const server = serve({
    fetch: () => page("Login", login),
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 0,
    routes: {
      "/app": () => page("App", app),
      "/rotate": { POST: rotate },
      "/session": { POST: session },
      "/state": () => Response.json({ counts, newest: n }),
      "/whoami": whoami,
    },
    tls: { cert: options.cert, key: options.key },
  });
  return {
    port: Number(server.port),
    state: () => Promise.resolve({ counts: { ...counts }, newest: n }),
    stop: () => server.stop(true),
  };
}

if (import.meta.main) {
  const fixture = startLoginFixture({
    cert: await file(String(env.CERT)).text(),
    hostname: "0.0.0.0",
    key: await file(String(env.KEY)).text(),
    password: String(env.PASSWORD),
    port: Number(env.PORT ?? 443),
  });
  console.log(`login fixture on ${fixture.port}`);
}
