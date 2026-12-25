import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import net from "net";
import {
  isIdempotentCommand,
  runClientDaemon,
  forwardViaClientDaemon,
  liveClientDaemon,
  spawnClientDaemon,
  ClientDaemonMismatch,
  PersistentTransportPool,
  sendRun,
} from "./client-daemon.ts";
import { PROTOCOL } from "./peer-version.ts";

test("isIdempotentCommand classifies read-only vs mutating commands strictly", () => {
  expect(isIdempotentCommand(["tab-list"])).toBe(true);
  expect(isIdempotentCommand(["-s=abc", "snapshot"])).toBe(true);
  expect(isIdempotentCommand(["network", "dump", "--json"])).toBe(true);
  expect(isIdempotentCommand(["console"])).toBe(true);
  expect(isIdempotentCommand(["console", "--clear"])).toBe(false);

  for (const args of [
    ["open", "https://example.com"],
    ["goto", "https://example.com"],
    ["click", "e1"],
    ["fill", "e1", "hello"],
    ["fill-secret", "e1", "--from-env=PW"],
    ["eval", "() => document.title"],
    ["run-code", "async p => p.url()"],
    ["network", "start"],
    ["network", "stop"],
    ["upload"],
    ["close"],
  ]) {
    expect(isIdempotentCommand(args)).toBe(false);
  }
});

test("PersistentTransportPool reuses connections, preserves profile headers, and NEVER replays non-idempotent commands on disconnect", async () => {
  let clickCount = 0;
  let readCount = 0;
  const seenAuths: string[] = [];

  const server = net.createServer((socket) => {
    socket.once("data", (buf) => {
      const reqText = buf.toString("utf8");
      const authMatch = reqText.match(/authorization:\s*([^\r\n]+)/i);
      if (authMatch) seenAuths.push(authMatch[1]!.trim());
      if (reqText.includes('"click"')) {
        clickCount++;
        // Simulate abrupt mid-flight disconnect after request dispatch!
        socket.destroy();
        return;
      }
      if (reqText.includes('"tab-list"')) {
        readCount++;
        if (readCount === 1) {
          socket.destroy();
          return;
        }
        const body = JSON.stringify({ status: 0, stdout: "ok\n", stderr: "", files: [] });
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;

  const pool = new PersistentTransportPool();
  try {
    // Non-idempotent command: dropped mid-flight -> MUST NOT replay
    const mutRes = await pool.forward({
      url: `http://127.0.0.1:${port}/run`,
      method: "POST",
      headers: { Authorization: "Bearer profile-A-token", "Content-Type": "application/json" },
      body: JSON.stringify({ args: ["click", "e1"] }),
      args: ["click", "e1"],
    });
    expect(clickCount).toBe(1);
    expect(mutRes.status).toBe(502);
    expect(JSON.parse(mutRes.body).notReplayed).toBe(true);

    // Idempotent command: dropped once -> safely retried once with its own profile auth header
    const readRes = await pool.forward({
      url: `http://127.0.0.1:${port}/run`,
      method: "POST",
      headers: { Authorization: "Bearer profile-B-token", "Content-Type": "application/json" },
      body: JSON.stringify({ args: ["tab-list"] }),
      args: ["tab-list"],
    });
    expect(readCount).toBe(2);
    expect(readRes.status).toBe(200);
    expect(JSON.parse(readRes.body).stdout).toBe("ok\n");
    expect(seenAuths).toEqual(["Bearer profile-A-token", "Bearer profile-B-token", "Bearer profile-B-token"]);
  } finally {
    pool.closeAll();
    server.close();
  }
});

test("runClientDaemon forwards over Unix socket and isolates auth", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rech-cd-test-"));
  const targetServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      return Response.json({
        status: 0,
        stdout: req.headers.get("authorization") || "",
        stderr: "",
        files: [],
      });
    },
  });
  const daemon = await runClientDaemon({ dir });
  try {
    const res = await forwardViaClientDaemon(daemon.info, {
      url: `http://127.0.0.1:${targetServer.port}/run`,
      method: "POST",
      headers: { Authorization: "Bearer secret-p1", "Content-Type": "application/json" },
      body: JSON.stringify({ args: ["tab-list"] }),
      args: ["tab-list"],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { stdout: string };
    expect(body.stdout).toBe("Bearer secret-p1");
  } finally {
    daemon.stop();
    targetServer.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the client daemon says its version; one on another protocol is not used, one that doesn't say still is", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rech-cd-version-"));
  const infoPath = join(dir, "client-daemon.json");
  // Nothing spawns here: a live daemon is found first, or refused.
  const noSpawn = [process.execPath, "-e", "process.exit(3)"];
  try {
    const current = await runClientDaemon({ dir, me: { version: "1.60.0", protocol: PROTOCOL } });
    expect((await liveClientDaemon(infoPath))?.peer).toEqual({ version: "1.60.0", protocol: PROTOCOL });
    expect((await spawnClientDaemon(noSpawn, infoPath)).pid).toBe(current.info.pid);
    current.stop();

    // From before client daemons said their version: used as always.
    const old = await runClientDaemon({ dir });
    expect((await liveClientDaemon(infoPath))?.peer).toEqual({});
    expect((await spawnClientDaemon(noSpawn, infoPath)).key).toBe(old.info.key);
    old.stop();

    // Another rech's, speaking another protocol: the caller sends directly instead.
    const other = await runClientDaemon({ dir, me: { version: "9.0.0", protocol: PROTOCOL + 1 } });
    const refused = await spawnClientDaemon(noSpawn, infoPath).catch(e => e);
    expect(refused).toBeInstanceOf(ClientDaemonMismatch);
    expect(refused.peer).toEqual({ version: "9.0.0", protocol: PROTOCOL + 1 });
    other.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A TCP server that reads one request per connection, counts it, then does `reply`. */
async function rawServer(reply: (socket: net.Socket, count: number) => void) {
  let count = 0;
  const server = net.createServer((socket) => { socket.on("error", () => {}); socket.once("data", () => reply(socket, ++count)); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as net.AddressInfo).port, count: () => count, stop: () => server.close() };
}
const answerOk = (socket: net.Socket) => {
  const body = JSON.stringify({ status: 0, stdout: "ok\n", stderr: "", files: [] });
  socket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
};
const runRequest = (port: number, args: string[], timeoutMs = 5000) => ({ url: `http://127.0.0.1:${port}/run`, body: JSON.stringify({ args }), args, timeoutMs });

test("a command lost inside the client daemon is not sent again directly", async () => {
  const target = await rawServer(answerOk);
  const dying = await rawServer((socket) => socket.destroy()); // took the command, then crashed
  const info = { pid: process.pid, key: "k", port: dying.port };
  try {
    const click = await sendRun(runRequest(target.port, ["click", "e1"]), info);
    expect(await click.json()).toMatchObject({ status: 1, notReplayed: true, stderr: expect.stringContaining('"click"; not replayed') });
    expect(dying.count()).toBe(1);
    expect(target.count()).toBe(0);
    // A read may be sent again, and a client daemon that never took the command lost nothing.
    expect(await (await sendRun(runRequest(target.port, ["tab-list"]), info)).json()).toMatchObject({ stdout: "ok\n" });
    dying.stop();
    const refused = await rawServer(() => {});
    refused.stop();
    expect(await (await sendRun(runRequest(target.port, ["click", "e1"]), { ...info, port: refused.port })).json()).toMatchObject({ stdout: "ok\n" });
    expect(target.count()).toBe(2);
  } finally { target.stop(); dying.stop(); }
});

test("sent directly, a lost command is reported and a lost read is retried once", async () => {
  for (const lose of [
    (socket: net.Socket) => { socket.destroy(); },
    (socket: net.Socket) => { socket.write('HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\n{"status":0'); setTimeout(() => socket.destroy(), 50); },
  ]) {
    const click = await rawServer(lose);
    expect(await (await sendRun(runRequest(click.port, ["click", "e1"]))).json()).toMatchObject({ status: 1, notReplayed: true });
    expect(click.count()).toBe(1);
    const read = await rawServer((socket, n) => n === 1 ? lose(socket) : answerOk(socket));
    expect(await (await sendRun(runRequest(read.port, ["tab-list"]))).json()).toMatchObject({ stdout: "ok\n" });
    expect(read.count()).toBe(2);
    click.stop(); read.stop();
  }
  const slow = await rawServer(() => {});
  expect(await (await sendRun(runRequest(slow.port, ["fill", "e1", "x"], 200))).json()).toMatchObject({ notReplayed: true });
  expect(slow.count()).toBe(1);
  slow.stop();
  // Never reached: an error for the caller to explain, not a lost command.
  await expect(sendRun(runRequest(slow.port, ["click", "e1"]))).rejects.toThrow();
});

test("a daemon on this machine is asked directly: no client daemon is started, and yargs is not loaded", async () => {
  const home = mkdtempSync(join(tmpdir(), "rech-loopback-"));
  let runs = 0;
  const stub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { runs++; return Response.json({ status: 0, stdout: "- 0: (current)\n", stderr: "", files: [] }); } });
  try {
    const main = join(import.meta.dir, "rechrome.ts");
    const code = `process.argv = [process.argv[0], ${JSON.stringify(main)}, "tab-list"];
      process.on("exit", () => console.log("yargs:" + Object.keys(require.cache).some(k => k.includes("yargs"))));
      await (await import(${JSON.stringify(main)})).runRechromeCli();`;
    const { RECH_NO_CLIENT_DAEMON: _, ...env } = process.env;
    for (const host of ["127.0.0.1", "localhost"]) {
      const p = Bun.spawn([process.execPath, "-e", code], { cwd: home, env: { ...env, HOME: home, USERPROFILE: home, RECH_IDENTITY: "cwd", RECHROME_URL: `http://${host}:${stub.port}/#key=stub-key-0123456789` }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [code_, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
      expect({ code_, out, err }).toMatchObject({ code_: 0, out: "- 0: (current)\nyargs:false\n" });
    }
    expect(runs).toBe(2);
    expect(existsSync(join(home, ".rechrome", "client-daemon.json"))).toBe(false);
  } finally {
    stub.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("a proxy variable does not send a loopback command, its key or its secret to the proxy", async () => {
  const home = mkdtempSync(join(tmpdir(), "rech-proxy-"));
  let proxied = "";
  let runs = 0;
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (r) => { proxied += `${r.method} ${r.url} ${r.headers.get("authorization")} ${await r.text()}\n`; return new Response("denied", { status: 403 }); } });
  const stub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (r) => {
    if ((await r.text()).includes("hunter2-canary")) runs++;
    return Response.json({ status: 0, stdout: "filled\n", stderr: "", files: [] });
  } });
  try {
    const at = `http://127.0.0.1:${proxy.port}`;
    // Without the caller's own proxy settings: a NO_PROXY there would hide the leak.
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_proxy$/i.test(k) && k !== "RECH_NO_CLIENT_DAEMON"));
    const base = { ...clean, HOME: home, USERPROFILE: home, PW: "hunter2-canary", RECH_IDENTITY: "cwd", HTTP_PROXY: at, http_proxy: at, NODE_USE_ENV_PROXY: "1" };
    for (const [host, mode] of [["127.0.0.1", {}], ["localhost", {}], ["127.0.0.1", { RECH_NO_CLIENT_DAEMON: "1" }]] as const) {
      const p = Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), "fill-secret", "e3", "--from-env", "PW", "--allow-domain", "a.test"],
        { cwd: home, env: { ...base, ...mode, RECHROME_URL: `http://${host}:${stub.port}/#key=stub-key-0123456789` }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
      expect({ code, out, err, proxied }).toMatchObject({ code: 0, out: "filled\n", proxied: "" });
    }
    expect(runs).toBe(3);
    // `rech profiles` asks for each profile's tabs with a command of its own.
    mkdirSync(join(home, ".rechrome"), { recursive: true });
    writeFileSync(join(home, ".rechrome", "profiles.json"), JSON.stringify({ qa: { profileDir: "QA", extensionId: "a".repeat(32), token: "t" } }));
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "rechrome.ts"), "profiles"],
      { cwd: home, env: { ...base, RECHROME_URL: `http://127.0.0.1:${stub.port}/#key=stub-key-0123456789` }, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    expect({ out: await new Response(p.stdout).text(), proxied }).toEqual({ out: expect.stringContaining("Connected"), proxied: "" });
  } finally {
    proxy.stop(true);
    stub.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);
