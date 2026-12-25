import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { createServer, type Server, type Socket } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { DIRECT_COMMANDS, runCliDirect } from "./cli-direct.ts";
import { runCliOnSession, runCodeOnSession, runProbeOnSession, unwrapProbe } from "./fill-secret.ts";
import { closeSessionTabs, runOnSession } from "./session-tabs.ts";

// The bundled CLI is the reference: every command must reach the session's cliDaemon, and be
// answered, just as when that CLI is started for it. The cliDaemon is a stand-in on a unix socket.
const ENTRY = join(import.meta.dir, "vendor/playwright-cli/playwright-cli.js");
const CORE = join(import.meta.dir, "vendor/playwright-cli/node_modules/playwright-core");
const usable = process.platform !== "win32" && existsSync(ENTRY);
const cli = ["node", ENTRY];
const root = realpathSync(mkdtempSync(join(tmpdir(), "rech-direct-")));
const home = join(root, "home"), work = join(root, "work"), socks = join(root, "s");
for (const dir of [home, work, socks]) mkdirSync(dir);
const env = { PATH: process.env.PATH, HOME: home };
const cache = process.platform === "darwin" ? join(home, "Library", "Caches") : join(home, ".cache");
const version = usable ? JSON.parse(readFileSync(join(CORE, "package.json"), "utf8")).version : "";
const sessions = usable ? join(cache, "ms-playwright", "daemon", createHash("sha1").update(realpathSync(CORE)).digest("hex").slice(0, 16)) : root;
mkdirSync(sessions, { recursive: true });

const servers: Server[] = [];
afterAll(() => { for (const s of servers) s.close(); rmSync(root, { recursive: true, force: true }); });

type Message = { id: number; method: string; params: any };
type Answer = { result?: unknown; error?: string } | "hang up" | "hang";
let answer: (m: Message) => Answer = () => ({ result: { text: "ok" } });
beforeEach(() => { answer = m => ({ result: { text: `### Result\n${JSON.stringify(m.params.args)} – ✓` } }); });

let next = 0;
/** A cliDaemon that keeps what it is sent, under its own socket name. */
async function cliDaemon(respond: (m: Message) => Answer, name = `d${next++}.sock`) {
  const seen: Message[] = [];
  const path = join(socks, name);
  const server = createServer((sock: Socket) => {
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", d => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const m = JSON.parse(buf.slice(0, nl)) as Message;
      seen.push(m);
      const a = respond(m);
      if (a === "hang") return;
      if (a === "hang up") return void sock.destroy();
      sock.end(`${JSON.stringify({ id: m.id, ...a })}\n`);
    });
  });
  servers.push(server);
  await new Promise<void>(r => server.listen(path, r));
  return { seen, path };
}
const saveSession = (session: string, socketPath: string, more: object = {}) =>
  writeFileSync(join(sessions, `${session}.session`), JSON.stringify({ name: session, version, timestamp: 1, socketPath, cli: {}, ...more }));

async function spawned(session: string, args: string[]) {
  const option = `-s=${session}`; // placed as serve places it
  const p = Bun.spawn([...cli, ...(args.includes("--") ? [option, ...args] : [...args, option])], { cwd: work, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [status, stdout, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { status, stdout, stderr, timedOut: false };
}
const direct = (session: string, args: string[], more: Partial<Parameters<typeof runCliDirect>[0]> = {}) =>
  runCliDirect({ cli, args, session, cwd: work, env, timeoutMs: 5000, ...more });

/** One or more ways to write each direct command. */
const CASES: Record<string, string[][]> = {
  goto: [["https://example.com/?a=1&b=é"], ["https://example.com", "--timeout=5000"], ["https://example.com", "--wait", "load"]],
  snapshot: [[], ["e3"], ["--boxes"], ["--filename=x.yml"], ["--depth", "2", "e3"], ["--raw"], ["--no-boxes"]],
  screenshot: [[], ["--full-page"], ["e3", "--filename", "a b.png"]],
  eval: [["() => 1"], ["el => el.textContent", "e5"], ["() => '-x'", "--filename=r.txt"]],
  "run-code": [["async page => { return 'a\nb'; }"]],
  console: [[], ["warning"], ["--clear"]],
  "generate-locator": [["e1"]],
  click: [["e1"], ["e1", "right"], ["#id > a", "--modifiers=Shift"]],
  dblclick: [["e1"]], drag: [["e1", "e2"]], hover: [["e1"]],
  fill: [["e1", "text"], ["--submit", "e1", "text"], ["--", "e1", "--submit"], ["e1", ""], ["--", "e1", "- item"]],
  type: [["hello  world"], ["--submit", "x"], ["--", "-s=other"], ["日本語\n\t"]],
  select: [["e1", "v"]], check: [["e1"]], uncheck: [["e1"]],
  press: [["Enter"]], keydown: [["a"]], keyup: [["a"]],
  mousemove: [["10", "20"], ["--", "-10", "20"]], mousedown: [[], ["right"]], mouseup: [[]], mousewheel: [["0", "100"]],
  "dialog-accept": [[], ["yes"]], "dialog-dismiss": [[]], resize: [["800", "600"]],
  "tab-list": [[]], "tab-new": [[], ["https://example.com"]], "tab-select": [["1"]],
  "cookie-list": [[], ["--domain=example.com"]], "cookie-get": [["a"]], "cookie-set": [["a", "b", "--httpOnly", "--domain", "x.test"]],
  "cookie-delete": [["a"]], "cookie-clear": [[]],
  requests: [[], ["--static", "--filter=/api/"]], request: [["1"]], "request-headers": [["1"]], "request-body": [["1"]],
  "response-headers": [["1"]], "response-body": [["1", "--filename=b.json"]],
  route: [["**/*", "--status=404", "--header=a: b", "--header=c: d"]], "route-list": [[]], unroute: [[], ["**/*"]],
  "go-back": [[]], "go-forward": [[]], reload: [[]],
  ...Object.fromEntries(["localstorage", "sessionstorage"].flatMap(s => [
    [`${s}-list`, [[]]], [`${s}-get`, [["k"]]], [`${s}-set`, [["k", "v"]]], [`${s}-delete`, [["k"]]], [`${s}-clear`, [[]]],
  ])),
};

describe.skipIf(!usable)("runCliDirect", () => {
  test("sends what the CLI sends and prints what it prints, for every direct command", async () => {
    expect(Object.keys(CASES).sort()).toEqual([...DIRECT_COMMANDS].sort());
    const all = Object.entries(CASES).flatMap(([name, forms]) => forms.map(form => [name, ...form]));
    for (let i = 0; i < all.length; i += 8) await Promise.all(all.slice(i, i + 8).map(async (args, n) => {
      // Both ways at once would mix up what each sent: each run has a cliDaemon of its own.
      const [a, b] = [await cliDaemon(m => answer(m)), await cliDaemon(m => answer(m))];
      const id = `0a1b2c3d-${i + n}`;
      saveSession(`${id}-cli`, a.path);
      saveSession(`${id}-own`, b.path);
      const reference = await spawned(`${id}-cli`, args);
      const own = await direct(`${id}-own`, args);
      expect({ args, sent: b.seen, out: own }).toEqual({ args, sent: a.seen, out: reference });
      expect(a.seen).toHaveLength(1);
    }));
  }, 120_000);

  test("errors come out as the CLI's: from the tool, from the cliDaemon, or when it hangs up", async () => {
    for (const reply of [{ result: { isError: true, text: "### Error\nError: no such element" } }, { error: "error: '--depth' option: expected number" }, "hang up", { result: { text: "" } }] as Answer[]) {
      const [a, b] = [await cliDaemon(() => reply), await cliDaemon(() => reply)];
      saveSession("0a1b2c3d-e1", a.path);
      saveSession("0a1b2c3d-e2", b.path);
      expect(await direct("0a1b2c3d-e2", ["click", "e1"])).toEqual(await spawned("0a1b2c3d-e1", ["click", "e1"]));
      expect(b.seen).toHaveLength(1);
    }
  }, 30_000);

  test("a command that was sent is answered here, never handed back to run a second time", async () => {
    const d = await cliDaemon(() => "hang");
    saveSession("0a1b2c3d-hang", d.path);
    expect(await direct("0a1b2c3d-hang", ["click", "e1"], { timeoutMs: 200 })).toEqual({ status: 1, stdout: "", stderr: "Command timed out after 0.2s\n", timedOut: true });
    expect(d.seen).toHaveLength(1);
  });

  test("anything out of the ordinary is left to the CLI, with nothing sent", async () => {
    const d = await cliDaemon(() => ({ result: { text: "no" } }));
    saveSession("0a1b2c3d", d.path);
    for (const args of [
      ["open", "https://example.com"], ["close"], ["tab-close"], ["upload", "f"], ["list"], ["nonsense"], ["--help"], [], // not direct
      ["snapshot", "--help"], ["snapshot", "--json"], ["snapshot", "--nope"], ["snapshot", "--constructor=1"], ["click", "e1", "left", "extra"], ["type", "--submit=true", "x"],
      ["snapshot", "-s=other"], ["snapshot", "--session=other"], ["--raw", "snapshot"],
    ]) expect({ args, r: await direct("0a1b2c3d", args) }).toEqual({ args, r: undefined });
    // Another CLI, or a command line of the user's own.
    for (const other of [["playwright-cli-multi-tab"], ["bun", ENTRY], ["node", "--flag", ENTRY], ["node", join(root, "vendor/playwright-cli/playwright-cli.js")]])
      expect(await direct("0a1b2c3d", ["snapshot"], { cli: other })).toBeUndefined();
    // Another version's session, one kept by a workspace, and one nobody listens for any more.
    saveSession("0a1b2c3d-new", d.path, { version: "99.0.0" });
    expect(await direct("0a1b2c3d-new", ["snapshot"])).toBeUndefined();
    saveSession("0a1b2c3d-gone", join(socks, "gone.sock"));
    expect(await direct("0a1b2c3d-gone", ["snapshot"])).toBeUndefined();
    const workspace = join(root, "ws", "sub");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(join(root, "ws", ".playwright"));
    expect(await direct("0a1b2c3d", ["snapshot"], { cwd: workspace })).toBeUndefined();
    expect(d.seen).toEqual([]);
  });

  test("a session the CLI does not know is told apart", async () => {
    expect(await direct("0a1b2c3d-none", ["tab-list"])).toBe("no-session");
    expect(await spawned("0a1b2c3d-none", ["tab-list"])).toMatchObject({ status: 1, stdout: expect.stringContaining("is not open, please run open first") });
  });
});

describe.skipIf(process.platform === "win32")("a session with two sockets", () => {
  const target = (session: string) => ({ socketRoot: socks, session, cwd: work });
  /** Two live cliDaemons answer to one session; the first to be asked gives `first`. */
  const pair = async (session: string, first: Answer) => {
    let asked = 0;
    const respond = (): Answer => asked++ ? { result: { text: "second" } } : first;
    const a = await cliDaemon(respond, `${"0".repeat(16)}-${session}.sock`), b = await cliDaemon(respond, `${"1".repeat(16)}-${session}.sock`);
    return () => a.seen.length + b.seen.length;
  };

  test("a command that was sent but not answered is not sent to the other one", async () => {
    const code = await pair("0a1b2c3d-t1", "hang");
    await expect(runCodeOnSession({ ...target("0a1b2c3d-t1"), code: "async page => page.click('#pay')", timeoutMs: 200 })).rejects.toThrow("not repeated");
    expect(code()).toBe(1);
    const command = await pair("0a1b2c3d-t2", "hang up");
    await expect(runCliOnSession(target("0a1b2c3d-t2"), ["click", "e1"])).rejects.toThrow("not repeated");
    expect(command()).toBe(1);
    const tabs = await pair("0a1b2c3d-t3", "hang");
    await expect(runOnSession(target("0a1b2c3d-t3"), ["tab-close"], { timeoutMs: 200 })).rejects.toThrow("timeout");
    expect(tabs()).toBe(1);
    // The extension may still be closing them: neither the other one nor the older way is tried.
    const closing = await pair("0a1b2c3d-t6", "hang");
    await expect(closeSessionTabs({ ...target("0a1b2c3d-t6"), timeoutMs: 200 })).rejects.toThrow("timeout");
    expect(closing()).toBe(1);
  });

  test("a stale socket is still passed over, and a read-only probe may ask the other one", async () => {
    writeFileSync(join(socks, `${"0".repeat(16)}-0a1b2c3d-t4.sock`), "");
    await cliDaemon(() => ({ result: { text: "live" } }), `${"1".repeat(16)}-0a1b2c3d-t4.sock`);
    expect((await runCliOnSession(target("0a1b2c3d-t4"), ["tab-list"])).text).toBe("live");
    expect((await runCodeOnSession({ ...target("0a1b2c3d-t4"), code: "x" })).text).toBe("live");
    const asked = await pair("0a1b2c3d-t5", "hang");
    expect((await runProbeOnSession({ ...target("0a1b2c3d-t5"), code: "async page => 1", timeoutMs: 200 })).text).toBe("second");
    expect(asked()).toBe(2);
  });
});

describe("unwrapProbe", () => {
  const mark = "RECH-PROBE-0123:";
  const thrown = (error: string) => ({ isError: true, text: JSON.stringify({ isError: true, error }) });
  const value = { values: ['q"uo\\te\nline ### Result', "日本"], failedFrames: 0 };

  test("the thrown result comes back as run-code's json answer", () => {
    const text = JSON.stringify({ result: JSON.stringify(value) });
    expect(unwrapProbe(thrown(`Error: ${mark}${JSON.stringify(value)}`), mark)).toEqual({ isError: false, text });
    // The cliDaemon adds the page's unhandled rejections after it.
    expect(unwrapProbe(thrown(`Error: ${mark}${JSON.stringify(value)}\n\nError: from the page {"values":[]}`), mark)).toEqual({ isError: false, text });
    // An older cliDaemon, without json.
    expect(unwrapProbe({ isError: true, text: `### Error\nError: ${mark}${JSON.stringify(value)}\n\nother` }, mark)).toEqual({ isError: false, text });
  });

  test("the code's own error, or an unmarked one, stays an error", () => {
    const dialog = thrown('Error: Tool "browser_run_code_unsafe" does not handle the modal state.');
    expect(unwrapProbe(dialog, mark)).toEqual(dialog);
    expect(unwrapProbe(thrown(`Error: RECH-PROBE-ffff:{"values":[],"failedFrames":0}`), mark).isError).toBe(true); // a page can't fake it
    expect(unwrapProbe({ isError: false, text: '{"result":"1"}' }, mark)).toEqual({ isError: false, text: '{"result":"1"}' });
  });

  test("an answer cut short is an error that does not repeat any of it", () => {
    const cut = unwrapProbe(thrown(`Error: ${mark}{"values":["hunter2-secret`), mark);
    expect(cut.isError).toBe(true);
    expect(cut.text).not.toContain("hunter2");
    expect(unwrapProbe(thrown(`Error: ${mark}undefined`), mark).isError).toBe(true);
  });
});
