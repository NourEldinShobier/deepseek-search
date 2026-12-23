/** The optional local tools, run as separate programs: DonSeTch (search) and Firecrawl Local (page reading). */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { join } from 'node:path';
import { findTool } from './binaries';
import { cacheDir } from './failures';

/** Only what a program needs to run; no API keys, tokens or proxy settings reach the local tools. */
const PASS = /^(PATH|PATHEXT|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|LANG|LC_ALL|XDG_CACHE_HOME|XDG_CONFIG_HOME|DISPLAY|CHROME_PATH)$/i;
const childEnv = (extra: Record<string, string>) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => PASS.test(k))), ...extra }) as NodeJS.ProcessEnv;

function start(bin: string, args: string[], env: Record<string, string>): ChildProcess {
  // A script (used by the tests) runs on this same Bun.
  const script = /\.[mc]?[jt]s$/.test(bin);
  return spawn(script ? process.execPath : bin, script ? [bin, ...args] : args, {
    env: childEnv(env),
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    // Its own process group, so that its Chrome can be stopped with it.
    detached: process.platform !== 'win32',
  });
}

function killTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

const running = new Set<ChildProcess>();

/* DonSeTch: one "donsetch mcp" child, started on first use and again after it dies. */

export interface Hit { title?: string; url?: string; snippet?: string }

interface Daemon { rpc: (method: string, params: unknown, ms: number) => Promise<any> }
let daemon: Promise<Daemon> | null = null;
/** The child behind `daemon`: a late exit event must not discard the child that replaced it. */
let daemonChild: ChildProcess | null = null;

/** Hosted search lanes and the browser stay off, whatever the user's own DonSeTch config says. */
const DONSETCH_CONFIG = '[search]\nparallel_mcp = false\nkeenable = false\nexa_mcp = false\n\n[browser]\ntier = "off"\n\n[bypass]\nenabled = false\n';

const searchTimeout = () => Number(process.env.DEEPSEEK_SEARCH_LOCAL_TIMEOUT_MS) || 15_000;
const paceMs = () => Number(process.env.DEEPSEEK_SEARCH_LOCAL_PACE_MS) || 2000;
/** The least a queued search is started with: asking for the whole limit would leave room for only a few in the budget. */
const leastMs = () => Math.min(searchTimeout(), 5000);

/* DonSeTch skips an engine asked too often ("paced"), so searches start in a burst of 2, then one per interval. */

/** When the bucket is full again, less one interval: the next slot is one interval before this. */
let nextFree = 0;

/** Waits for a start slot, first come first served. Null, taking no slot, when a call that has to wait, or `mustFit`, has too little time before `by`; else whether `by` binds it. */
async function slot(by: number, mustFit: boolean, notBefore = 0): Promise<boolean | null> {
  const now = Date.now();
  const every = paceMs();
  const at = Math.max(now, notBefore, nextFree - every);
  const bound = mustFit || at > now;
  if (bound && at + leastMs() > by) return null;
  nextFree = Math.max(nextFree, at) + every;
  // A timer can fire a millisecond early, so look at the clock again.
  while (Date.now() < at) await new Promise((r) => setTimeout(r, at - Date.now()));
  return bound;
}

async function startDaemon(bin: string): Promise<Daemon> {
  const config = join(cacheDir(), 'donsetch.toml');
  mkdirSync(cacheDir(), { recursive: true });
  writeFileSync(config, DONSETCH_CONFIG);
  const child = start(bin, ['mcp'], {
    DONSETCH_CONFIG: config,
    DONSETCH_CACHE_DIR: join(cacheDir(), 'donsetch'),
    DONSETCH_NO_UPDATE_CHECK: '1',
    DONSETCH_NO_ENV_PROXY: '1',
  });
  running.add(child);
  daemonChild = child;
  const waiting = new Map<number, { resolve: (m: any) => void; reject: (e: Error) => void }>();
  let next = 0;
  let buf = '';
  const died = () => {
    running.delete(child);
    if (daemonChild === child) [daemon, daemonChild] = [null, null];
    for (const w of waiting.values()) w.reject(new Error('the process exited'));
    waiting.clear();
  };
  child.on('error', died);
  child.on('exit', died);
  child.stdin!.on('error', () => {});
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (piece: string) => {
    buf += piece;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        const m = JSON.parse(line);
        waiting.get(m.id)?.resolve(m);
      } catch {
        // Not a reply.
      }
    }
  });
  const rpc: Daemon['rpc'] = (method, params, ms) =>
    new Promise((resolve, reject) => {
      if (!running.has(child)) return reject(new Error('the process exited'));
      const id = ++next;
      const done = (settle: () => void) => {
        clearTimeout(timer);
        waiting.delete(id);
        settle();
      };
      const timer = setTimeout(() => {
        done(() => reject(new Error(`timed out after ${ms / 1000} s`)));
        // A limit cut short by the budget says nothing about the child.
        if (method !== 'tools/call' || ms < searchTimeout()) return;
        // A wedged child would make every later search wait out the limit too; the next one starts a new child.
        if (daemonChild === child) [daemon, daemonChild] = [null, null];
        killTree(child);
      }, ms);
      waiting.set(id, { resolve: (m) => done(() => resolve(m)), reject: (e) => done(() => reject(e)) });
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  try {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'deepseek-search', version: '0.2.2' } }, searchTimeout());
  } catch (e) {
    killTree(child);
    throw e;
  }
  child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  return { rpc };
}

async function connect(bin: string): Promise<Daemon> {
  daemon ??= startDaemon(bin);
  const current = daemon;
  return current.catch((e) => {
    if (daemon === current) daemon = null;
    throw e;
  });
}

/** All the text of a reply but its "[meta]" block, on one line. */
const reason = (m: any): string =>
  String(
    m.error?.message ??
      (((m.result?.content ?? []) as { text?: string }[])
        .map((c) => c.text ?? '')
        .filter((t) => !t.startsWith('[meta]'))
        .join(' ') || 'unexpected response'),
  )
    // The advice that follows is for DonSeTch's own user, not for the model.
    .split('Next action:')[0]!
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);

/** `engines` says what each engine did when there are no hits. Retries once when pacing or slow engines caused the miss. Ends by `by`, except a first search that need not wait. */
export async function donsetchSearch(bin: string, query: string, count: number, by: number, lang?: string, mustFit = false): Promise<{ hits: Hit[]; engines: string }> {
  const ms = searchTimeout();
  // Connect before queueing, so that a slow start does not bunch up the calls after their slots.
  await connect(bin);
  let bound = await slot(by, mustFit);
  /** The answer when there is no time to send the next request. */
  let giveUp = (): { hits: Hit[]; engines: string } => {
    throw new Error('not tried, its turn in the pacing queue would come too late');
  };
  if (bound === null) return giveUp();
  for (let retried = false; ; retried = true) {
    // Again: the child may have been replaced during the wait.
    const d = await connect(bin);
    // Starting a new child takes time too. 100 ms of slack for a timer that fires late.
    const left = by - Date.now();
    if (bound && left < leastMs() - 100) return giveUp();
    const limit = bound ? Math.min(ms, left) : ms;
    const args = { query, max_results: count, deadline_ms: Math.max(500, limit - 2000), ...(lang ? { lang } : {}) };
    const m = await d.rpc('tools/call', { name: 'web_search', arguments: args }, limit);
    const debug = m.result?._meta?.['com.donsetch/search-debug'];
    const found = debug?.results ?? m.result?.structuredContent?.results;
    const failed = !!(m.error || m.result?.isError || !Array.isArray(found));
    if (!failed && found.length) return { hits: found, engines: '' };
    const engines = ((debug?.engines ?? []) as { engine: string; status: string }[]).map((e) => `${e.engine}:${e.status}`).join(', ');
    const why = failed ? reason(m) : '';
    // Only a short wait on a web engine clears by the retry; the niche ones (gdelt) are often paced for much longer.
    const paced = /(^|[\s,])(ddg|bing|yahoo|brave|yandex|google-cse):paced:[1-4]\b/.test(`${engines} ${why}`) && (!failed || why.includes('all engines failed'));
    // Every web engine it asked was still working at its deadline; one that answered, even with nothing, settles it.
    const web = (status: string) => new RegExp(`(^|\\s)(ddg|bing|yahoo|brave|yandex|google-cse):(${status})\\b`).test(engines);
    const slow = !failed && web('late') && !web('ok|thin|cached|degraded|no-results|off-query|empty-parse');
    const miss = (late: string) => {
      if (failed) throw new Error(why + late);
      return { hits: [], engines: engines.slice(0, 300) + late };
    };
    if (!(paced || slow) || retried) return miss('');
    giveUp = () => miss('; no time left to retry');
    bound = await slot(by, true, Date.now() + paceMs());
    if (bound === null) return giveUp();
  }
}

export function stopLocal(): void {
  for (const child of running) killTree(child);
  running.clear();
  daemon = null;
}

/* Firecrawl Local: one CLI process per page, so no Chrome stays in memory between calls. */

export interface Page { title?: string; content: string }

export function firecrawlScrape(bin: string, url: string, opts: { ms: number; browser: 'auto' | 'never' }): Promise<Page> {
  return new Promise((resolve, reject) => {
    // Its own timeout is shorter than ours, so it normally closes its Chrome itself.
    const args = ['scrape', '--public-only', '--browser', opts.browser, '--timeout', String(Math.max(1000, Math.round(opts.ms - 1500))), url];
    const child = start(bin, args, { FIRECRAWL_CLOUD: 'off' });
    running.add(child);
    let out = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // `close` waits for the pipe, which a Chrome that outlived its parent can hold open.
      child.stdout!.destroy();
      running.delete(child);
      reject(new Error(`timed out after ${opts.ms / 1000} s`));
    }, opts.ms);
    child.stdin!.on('error', () => {});
    child.stdin!.end();
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (piece: string) => (out += piece));
    child.on('error', (e) => {
      clearTimeout(timer);
      running.delete(child);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      running.delete(child);
      if (timedOut) return reject(new Error(`timed out after ${opts.ms / 1000} s`));
      let json: any;
      try {
        json = JSON.parse(out);
      } catch {
        return reject(new Error(`exit code ${code}, no result`));
      }
      const data = json.data ?? {};
      const status = Number(data.metadata?.statusCode) || 0;
      if (status >= 400) return reject(new Error(`HTTP ${status}`));
      if (json.success === false || data.blocked) return reject(new Error(String(json.error ?? data.warning ?? 'blocked').slice(0, 200)));
      const content = String(data.markdown ?? '');
      if (!content.trim()) return reject(new Error('empty page'));
      resolve({ title: data.metadata?.title, content });
    });
  });
}

export const localSearch = () => findTool('donsetch');
export const localFetch = () => findTool('firecrawl-local');

/* The user's own network must not be readable through a planted link. */

const PRIVATE = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const)
  PRIVATE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 96], ['64:ff9b::', 96], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]] as const)
  PRIVATE.addSubnet(net, bits, 'ipv6');

export function isPrivateAddress(address: string): boolean {
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(address);
  if (mapped) {
    const hi = parseInt(mapped[2] ?? '0', 16);
    const lo = parseInt(mapped[3] ?? '0', 16);
    return isPrivateAddress(mapped[1] ?? `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return PRIVATE.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

/** Loopback, private or link-local, by address, by name, or by what the name resolves to here. */
export async function isPrivateHost(hostname: string): Promise<boolean> {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (isIP(host)) return isPrivateAddress(host);
  if (/(^|\.)(localhost|local|internal|home\.arpa)$/.test(host)) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const addresses = await Promise.race([
    lookup(host, { all: true }).catch(() => []),
    new Promise<[]>((r) => (timer = setTimeout(() => r([]), 2000))),
  ]);
  clearTimeout(timer);
  // Fake-IP DNS (Clash, Surge and similar VPNs) answers every public name from 198.18.0.0/15.
  return addresses.some((a) => !/^198\.1[89]\./.test(a.address) && isPrivateAddress(a.address));
}
