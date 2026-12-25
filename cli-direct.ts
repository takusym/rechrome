// Browser commands straight over the session's cliDaemon socket.
//
// The bundled playwright-cli is a thin client for most commands: it parses its arguments, finds the
// session's file, sends one JSON line to the cliDaemon and prints the answer. Doing that here saves
// starting a Node process per command. Only commands that do nothing else are taken; anything out
// of the ordinary (another CLI, another version's session, unknown options, too many arguments, no
// session) is left to the CLI, whose output is then the reference.
//
// A command runs at most once: runCliDirect hands it back to the CLI only while nothing has been
// sent. Once the request is written, whatever happens next is the answer.

import { createHash } from "crypto";
import { existsSync, readFileSync, realpathSync } from "fs";
import { createRequire } from "node:module";
import { homedir } from "os";
import { dirname, join, resolve, sep } from "path";
import { socketRequest, wasSent } from "./fill-secret.ts";

/**
 * Commands the CLI only forwards (the `default` branch of cli-client/program.js). Not here, though
 * they are forwarded too: tab-close (may end the session it runs in), commands that work on files
 * of the host (upload, drop, state-*, pdf, tracing, video), and the debugger's.
 */
export const DIRECT_COMMANDS: ReadonlySet<string> = new Set([
  "goto", "go-back", "go-forward", "reload", "snapshot", "screenshot", "eval", "run-code", "console", "generate-locator",
  "click", "dblclick", "drag", "hover", "fill", "type", "select", "check", "uncheck", "press", "keydown", "keyup",
  "mousemove", "mousedown", "mouseup", "mousewheel", "dialog-accept", "dialog-dismiss", "resize",
  "tab-list", "tab-new", "tab-select",
  "cookie-list", "cookie-get", "cookie-set", "cookie-delete", "cookie-clear",
  "localstorage-list", "localstorage-get", "localstorage-set", "localstorage-delete", "localstorage-clear",
  "sessionstorage-list", "sessionstorage-get", "sessionstorage-set", "sessionstorage-delete", "sessionstorage-clear",
  "requests", "request", "request-headers", "request-body", "response-headers", "response-body", "route", "route-list", "unroute",
]);

type ParsedArgs = { _: string[] } & Record<string, unknown>;
type BundledCli = {
  version: string;
  /** Names the folder of this CLI's session files. */
  workspaceHash: string;
  minimist: (args: string[], opts: { boolean: string[]; string: string[] }) => ParsedArgs;
  help: { booleanOptions: string[]; commands: Record<string, { raw?: boolean; args: string[]; flags: Record<string, string> }> };
};

// cli-client/program.js
const GLOBAL_OPTIONS = ["json", "raw", "session"];
const BOOLEAN_OPTIONS = ["all", "help", "json", "raw", "version"];

const bundled = new Map<string, BundledCli>();

/** The bundled CLI's own argument parser and command table, or undefined for any other CLI. */
function bundledCli(cli: string[]): BundledCli | undefined {
  const [bin, entry] = cli;
  if (cli.length !== 2 || bin !== "node" || !["lib", "vendor"].some(dir => entry!.endsWith(sep + join(dir, "playwright-cli", "playwright-cli.js")))) return undefined;
  const known = bundled.get(entry!);
  if (known) return known;
  try {
    const require = createRequire(entry!);
    const client = dirname(realpathSync(require.resolve("playwright-core/lib/tools/cli-client/program")));
    const root = resolve(client, "../../..");
    const loaded: BundledCli = {
      version: JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version,
      workspaceHash: createHash("sha1").update(root).digest("hex").slice(0, 16),
      minimist: require(join(client, "minimist.js")).minimist,
      help: JSON.parse(readFileSync(join(client, "help.json"), "utf8")),
    };
    if (!loaded.version || typeof loaded.minimist !== "function" || !loaded.help?.commands || !Array.isArray(loaded.help.booleanOptions)) return undefined;
    bundled.set(entry!, loaded);
    return loaded;
  } catch { return undefined; }
}

/** A `.playwright` folder above `cwd` keeps its own sessions (playwright-cli.js); ten levels, as there. */
function inPlaywrightWorkspace(cwd: string): boolean {
  let dir = cwd;
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, ".playwright"))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  return false;
}

/** Where the CLI, started with `env`, keeps its session files (cli-client/registry.js). */
function sessionFilesDir(env: Record<string, string | undefined>): string {
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
  const cache = process.platform === "win32" ? env.LOCALAPPDATA || join(home, "AppData", "Local")
    : process.platform === "darwin" ? join(home, "Library", "Caches")
    : env.XDG_CACHE_HOME || join(home, ".cache");
  return env.PLAYWRIGHT_DAEMON_SESSION_DIR || join(cache, "ms-playwright", "daemon");
}

export type DirectResult = { status: number; stdout: string; stderr: string; timedOut: boolean };

/**
 * Run one CLI command over the session's socket, with the status and output the CLI would give.
 * "no-session": the CLI has no such session, so it would only say that it is not open.
 * undefined: leave the command to the CLI. Nothing was sent in either case.
 *
 * `cli` and `env` are what the CLI would be started with; `args` its arguments without `-s=`.
 */
export async function runCliDirect(o: { cli: string[]; args: string[]; session: string; cwd: string; env: Record<string, string | undefined>; timeoutMs: number }): Promise<DirectResult | "no-session" | undefined> {
  if (!DIRECT_COMMANDS.has(o.args[0] ?? "")) return undefined;
  const cli = bundledCli(o.cli);
  if (!cli) return undefined;
  const command = cli.help.commands[o.args[0]!];
  if (!command) return undefined;
  let args: ParsedArgs;
  try { args = cli.minimist(o.args, { boolean: [...cli.help.booleanOptions, ...BOOLEAN_OPTIONS], string: ["_"] }); }
  catch { return undefined; }
  if (args.json || args._[0] !== o.args[0] || args._.length - 1 > command.args.length) return undefined;
  if (Object.keys(args).some(key => key !== "_" && key !== "json" && key !== "raw" && !Object.hasOwn(command.flags, key))) return undefined;
  const raw = !!args.raw || !!command.raw;
  for (const option of GLOBAL_OPTIONS) delete args[option];

  let cwd: string;
  try { cwd = realpathSync(o.cwd); } catch { return undefined; } // what process.cwd() is in the CLI
  if (inPlaywrightWorkspace(cwd)) return undefined;
  const file = join(sessionFilesDir(o.env), cli.workspaceHash, `${o.session}.session`);
  let session: { name?: string; version?: string; socketPath?: string; workspaceDir?: string };
  try { session = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "no-session" : undefined; }
  // Another version's session: the CLI decides whether the two get along, and says so.
  if ((session?.name || o.session) !== o.session || session.workspaceDir || session.version !== cli.version || !session.socketPath) return undefined;

  try {
    const reply = await socketRequest(session.socketPath, "run", { args, cwd, raw, json: false }, o.timeoutMs);
    if (reply.error) return { status: 1, stdout: "", stderr: `${reply.error}\n`, timedOut: false };
    // The CLI prints a failed command's text too, and exits 0.
    return { status: 0, stdout: `${String(reply.result?.text).toWellFormed()}\n`, stderr: "", timedOut: false };
  } catch (error) {
    if (!wasSent(error)) return undefined; // nobody there: the CLI clears the stale session up
    if ((error as Error).message === "timeout") return { status: 1, stdout: "", stderr: `Command timed out after ${o.timeoutMs / 1000}s\n`, timedOut: true };
    return { status: 1, stdout: "", stderr: "Session closed\n", timedOut: false };
  }
}
