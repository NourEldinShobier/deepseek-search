/** The local path, end to end through the real server, with script stand-ins for the two local tools. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTool } from '../src/binaries';
import { donsetchSearch, isPrivateHost, stopLocal } from '../src/local';
import { parseOperators } from '../src/operators';
import { decide } from '../src/redirect';

const root = join(import.meta.dir, '..');
const dir = mkdtempSync(join(tmpdir(), 'ds-local-'));
const donsetch = join(dir, 'donsetch.js');
const firecrawl = join(dir, 'firecrawl.js');
let fake: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  // Answers by the first word of the query. Snippets repeat the query, and whether an API key leaked in.
  writeFileSync(donsetch, `
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(join(dir, 'starts'))}, 'x');
let buf = '';
const seen = new Set();
for await (const piece of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(piece);
  for (let i; (i = buf.indexOf('\\n')) >= 0; ) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.id === undefined) continue;
    const q = m.params?.arguments?.query ?? '';
    if (m.method === 'tools/call') appendFileSync(${JSON.stringify(join(dir, 'calls'))}, JSON.stringify({ q, at: Date.now(), n: m.params?.arguments?.max_results }) + '\\n');
    if (q.startsWith('die')) process.exit(1);
    if (q.startsWith('hang')) continue;
    const reply = (result) => console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
    const debug = (results, engines) => ({ content: [], _meta: { 'com.donsetch/search-debug': { results, engines } } });
    const again = seen.has(q);
    seen.add(q);
    // The shapes DonSeTch really sends when its lanes are paced.
    if (q.startsWith('paced-fail') && (!again || q.includes('always'))) {
      reply({ isError: false, content: [{ type: 'text', text: '[meta] {"ok":false}' }, { type: 'text', text: 'search: all engines failed : ddg:paced:2, bing:paced:2 ' + 'z'.repeat(400) + '\\n\\nNext action: retry once' }] });
      continue;
    }
    if (q.startsWith('paced-empty') && !again) { reply(debug([], [{ engine: 'ddg', status: 'paced:2' }])); continue; }
    if (q.startsWith('slow') && !again) { reply(debug([], [{ engine: 'ddg', status: 'not-asked' }, { engine: 'feed', status: 'no-results' }, { engine: 'brave', status: 'late' }])); continue; }
    if (q.startsWith('settled')) { reply(debug([], [{ engine: 'ddg', status: 'late' }, { engine: 'brave', status: 'no-results' }])); continue; }
    if (q.startsWith('background')) { reply(debug([], [{ engine: 'ddg', status: 'no-results' }, { engine: 'gdelt', status: 'paced:2' }, { engine: 'bing-news', status: 'paced:4' }, { engine: 'bing', status: 'paced:16' }])); continue; }
    if (q.startsWith('site:flat.example/')) {
      // Empty on the deep path; widened to the first segment it fails.
      if (q.startsWith('site:flat.example/a ')) reply({ isError: true, content: [{ type: 'text', text: 'boom' }] });
      else reply(debug([], [{ engine: 'ddg', status: 'off-query' }]));
      continue;
    }
    if (q.startsWith('quiet')) { reply(debug([], [{ engine: 'ddg', status: 'no-results' }])); continue; }
    if (q.startsWith('site:deep.example/')) {
      const at = (path) => ({ title: path, url: 'https://deep.example/' + path, snippet: 'text' });
      reply(debug(q.startsWith('site:deep.example/a ') ? [at('a/2026/11/hit'), at('a/2026/10/miss'), at('a/other')] : [], []));
      continue;
    }
    const results = q.startsWith('nothing') ? [] : [
      { title: 'One', url: 'https://one.example/a', snippet: '2026-03-01 · about ' + q + ' key=' + (Bun.env.DEEPSEEK_API_KEY ?? 'none') },
      { title: 'Two', url: 'https://two.example/b', snippet: 'undated text' },
    ];
    console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { _meta: { 'com.donsetch/search-debug': { results } } } }));
  }
}
`);
  writeFileSync(firecrawl, `
const url = process.argv.at(-1);
if (url.includes('flaky')) {
  // Fails the first time only, so a second attempt would show different text.
  const fs = require('node:fs');
  const mark = ${JSON.stringify(join(dir, 'flaky'))};
  if (!fs.existsSync(mark)) { fs.writeFileSync(mark, ''); process.exit(1); }
}
const bad = url.includes('refused');
console.log(JSON.stringify({ success: true, data: { markdown: bad ? '' : 'Intro paragraph that is long enough to count as a passage about widgets.', metadata: { title: 'Local', statusCode: bad ? 403 : 200 } } }));
`);
  fake = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { query?: string };
      if (body.query?.includes('broken')) return Response.json({ error: { message: 'bad' } }, { status: 400 });
      return new URL(req.url).pathname.endsWith('search')
        ? Response.json({ results: [{ title: 'Remote', url: 'https://remote.example', summary: 'from DeepSeek', rerank_score: 2 }] })
        : Response.json({ title: 'Remote page', content: 'Remote body ' + 'x'.repeat(1500) });
    },
  });
});
afterAll(() => {
  fake.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

/** Runs the calls one after another in one server, then closes its input and waits for it to exit. */
async function server(calls: [string, object][], key = 'sk-test', extra: Record<string, string> = {}): Promise<string[]> {
  const proc = Bun.spawn(['bun', join(root, 'src/server.ts')], {
    stdin: 'pipe',
    stdout: 'pipe',
    env: {
      ...Bun.env,
      DEEPSEEK_API_KEY: key,
      DEEPSEEK_BASE_URL: `http://localhost:${fake.port}`,
      DEEPSEEK_SEARCH_CACHE: join(dir, 'cache'),
      DEEPSEEK_SEARCH_LOCAL: '',
      DEEPSEEK_SEARCH_LOCAL_TIMEOUT_MS: '3000',
      DONSETCH_PATH: donsetch,
      FIRECRAWL_LOCAL_PATH: firecrawl,
      DEEPSEEK_SEARCH_LOCAL_PACE_MS: '1',
      ...extra,
    },
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  const texts: string[] = [];
  let buf = '';
  for (const [name, args] of calls) {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: texts.length, method: 'tools/call', params: { name, arguments: args } })}\n`);
    proc.stdin.flush();
    while (!buf.includes('\n')) buf += decoder.decode((await reader.read()).value, { stream: true });
    texts.push(JSON.parse(buf.slice(0, buf.indexOf('\n'))).result.content[0].text);
    buf = buf.slice(buf.indexOf('\n') + 1);
  }
  proc.stdin.end();
  await proc.exited; // hangs, and fails the test, if the DonSeTch child were left running
  return texts;
}

describe('local search', () => {
  test('DonSeTch answers with passages, without the key, from one reused child', async () => {
    rmSync(join(dir, 'starts'), { force: true });
    const [first, second] = await server([['search', { query: 'widgets' }], ['search', { query: 'widgets again' }]]);
    expect(first).toContain('[One](https://one.example/a) — one.example · 2026-03-01');
    expect(first).toContain('about widgets key=none … Intro paragraph');
    expect(first).toEndWith('Answered by DonSeTch');
    expect(first).not.toContain('Scores run');
    expect(second).toEndWith('Answered by DonSeTch');
    expect(readFileSync(join(dir, 'starts'), 'utf8')).toBe('x');
    expect(existsSync(join(dir, 'cache', 'donsetch.toml'))).toBe(true);
  }, 30_000);

  test('falls back on nothing, a dead child and a timeout, then restarts', async () => {
    rmSync(join(dir, 'starts'), { force: true });
    const out = await server([['search', { query: 'nothing' }], ['search', { query: 'die' }], ['search', { query: 'hang' }], ['search', { query: 'fine' }]]);
    expect(out[0]).toContain('DeepSeek (DonSeTch returned nothing)');
    expect(out[1]).toContain('DeepSeek (DonSeTch failed: the process exited)');
    expect(out[2]).toContain('DeepSeek (DonSeTch failed: timed out after 3 s)');
    expect(out[3]).toEndWith('Answered by DonSeTch');
    // A timed-out child is stopped and replaced, as a dead one is.
    expect(readFileSync(join(dir, 'starts'), 'utf8')).toBe('xxx');
  }, 30_000);

  test('one failed query keeps the answers of the others', async () => {
    const [out] = await server([['search', { query: 'widgets', more_queries: ['nothing'] }]], '');
    expect(out).toContain('https://one.example/a');
    expect(out).toContain('"nothing" failed: Search failed (DonSeTch returned nothing');
    expect(decide({ tool_name: 'WebSearch' }, Date.now(), false, JSON.parse(readFileSync(join(dir, 'cache', 'failures.json'), 'utf8')), { search: true, fetch: false })).toBeNull();
  }, 30_000);

  test('operators are filtered locally or sent to DeepSeek, never dropped', async () => {
    const [site, dates, sites] = await server([
      ['search', { query: 'x -site:two.example' }],
      ['search', { query: 'x after:2026-01-01' }],
      ['search', { query: 'site:a.example site:b.example x' }],
    ]);
    expect(site).not.toContain('two.example/b');
    expect(site).toContain('1 results dropped: excluded by -site:');
    expect(dates).toContain('DeepSeek (DonSeTch after:/before: cannot be checked, dates are missing');
    expect(sites).toContain('DeepSeek (DonSeTch more than one site: operator)');
  }, 30_000);

  test('works without a key, and unlocks the built-in only when every path failed', async () => {
    const [ok, failed] = await server([['search', { query: 'widgets' }], ['search', { query: 'nothing' }]], '');
    expect(ok).toEndWith('Answered by DonSeTch');
    expect(failed).toContain('built-in WebSearch tool is unlocked');
    const [both] = await server([['search', { query: 'nothing broken' }]]);
    expect(both).toContain('built-in WebSearch tool is unlocked');
  }, 30_000);
});

const calls = () =>
  readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { q: string; at: number; n: number });
const forget = () => rmSync(join(dir, 'calls'), { force: true });
const five = { query: 'q1', more_queries: ['q2', 'q3', 'q4', 'q5'] };

describe('pacing', () => {
  test('parallel queries start no faster than a burst of 2, then one per interval', async () => {
    forget();
    const [out] = await server([['search', five]], 'sk-test', { DEEPSEEK_SEARCH_LOCAL_PACE_MS: '300' });
    const at = calls().map((c) => c.at).sort((a, b) => a - b);
    expect(at.length).toBe(5);
    // 50 ms of slack for the pipe between the server and the fake.
    for (const i of [2, 3, 4]) expect(at[i]! - at[0]!).toBeGreaterThanOrEqual((i - 1) * 300 - 50);
    expect(out!.match(/: DonSeTch/g)?.length).toBe(5);
  }, 30_000);

  test('a paced failure and a paced empty reply are each retried after an interval', async () => {
    forget();
    const out = await server([['search', { query: 'paced-fail x' }], ['search', { query: 'paced-empty x' }]], 'sk-test', { DEEPSEEK_SEARCH_LOCAL_PACE_MS: '300' });
    for (const text of out) expect(text).toEndWith('Answered by DonSeTch');
    const made = calls();
    expect(made.length).toBe(4);
    expect(made[1]!.at - made[0]!.at).toBeGreaterThanOrEqual(250);
  }, 30_000);

  test('retries once only; the reason has no [meta] block and is capped', async () => {
    forget();
    const [out] = await server([['search', { query: 'paced-fail always' }]]);
    expect(calls().length).toBe(2);
    expect(out).toContain('DeepSeek (DonSeTch failed: search: all engines failed : ddg:paced:2, bing:paced:2 zz');
    expect(out).not.toContain('[meta]');
    expect(out!.match(/failed: (search:[^\n]*)\)$/)![1]!.length).toBe(300);
  }, 30_000);

  test('a genuine empty is not retried and names what the engines did', async () => {
    forget();
    const out = await server([['search', { query: 'quiet' }], ['search', { query: 'nothing' }]]);
    expect(calls().length).toBe(2);
    expect(out[0]).toContain('DeepSeek (DonSeTch returned nothing [ddg:no-results])');
  }, 30_000);

  test('retried when every web engine asked was late, not when one of them answered', async () => {
    forget();
    const [slow] = await server([['search', { query: 'slow x' }]]);
    expect(slow).toEndWith('Answered by DonSeTch');
    expect(calls().length).toBe(2);
    forget();
    const [settled] = await server([['search', { query: 'settled x' }]]);
    expect(settled).toContain('returned nothing [ddg:late, brave:no-results]');
    expect(calls().length).toBe(1);
  }, 30_000);

  test('a long or background-engine pace is not retried', async () => {
    forget();
    const [out] = await server([['search', { query: 'background x' }]]);
    expect(calls().length).toBe(1);
    expect(out).toContain('returned nothing [ddg:no-results, gdelt:paced:2');
  }, 30_000);

  test('a queued call is cut short at the budget, and the child is kept', async () => {
    forget();
    rmSync(join(dir, 'starts'), { force: true });
    const env = { DEEPSEEK_SEARCH_LOCAL_PACE_MS: '1000', DEEPSEEK_SEARCH_LOCAL_BUDGET_MS: '7000', DEEPSEEK_SEARCH_LOCAL_TIMEOUT_MS: '10000' };
    const [out, after] = await server([['search', { query: 'q1', more_queries: ['q2', 'hang q3'] }], ['search', { query: 'widgets' }]], 'sk-test', env);
    expect(out).toMatch(/"hang q3": DeepSeek \(DonSeTch failed: timed out after [0-6](\.\d+)? s/);
    expect(after).toEndWith('Answered by DonSeTch');
    expect(readFileSync(join(dir, 'starts'), 'utf8')).toBe('x');
  }, 30_000);

  test('a child restarted during the wait does not run the search past the budget', async () => {
    const slow = join(dir, 'slow.js');
    writeFileSync(slow, `
let n = 0;
for await (const line of console) {
  const m = JSON.parse(line);
  if (m.id === undefined) continue;
  const result = m.method === 'initialize' ? {} : { structuredContent: { results: [{ url: 'https://one.example/' }] } };
  setTimeout(() => console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result })), m.method === 'initialize' ? 1000 : 0);
}
`);
    const old = { ...process.env };
    Object.assign(process.env, { DEEPSEEK_SEARCH_CACHE: join(dir, 'slow-cache'), DEEPSEEK_SEARCH_LOCAL_PACE_MS: '1000', DEEPSEEK_SEARCH_LOCAL_TIMEOUT_MS: '2000' });
    try {
      const by = () => Date.now() + 3500;
      await donsetchSearch(slow, 'a', 8, by());
      await donsetchSearch(slow, 'b', 8, by());
      const third = donsetchSearch(slow, 'c', 8, by()).then(() => 'sent', (e: Error) => e.message);
      await Bun.sleep(100);
      stopLocal();
      expect(await third).toContain('not tried');
    } finally {
      stopLocal();
      process.env = old;
    }
  }, 30_000);

  test('a widened search that fails leaves the first answer, and one call widens alike queries once', async () => {
    forget();
    const [out] = await server([['search', { query: 'widgets', more_queries: ['site:flat.example/a/1 x', 'site:flat.example/a/2 x'] }]], '', { DEEPSEEK_SEARCH_LOCAL_PACE_MS: '100' });
    expect(out!.match(/returned nothing \[ddg:off-query\]/g)?.length).toBe(2);
    expect(calls().filter((c) => c.q.startsWith('site:flat.example/a ')).length).toBe(1);
  }, 30_000);

  test('waiting for a slot does not consume the time limit of the call', async () => {
    forget();
    const [out] = await server([['search', { query: 'q1', more_queries: ['q2', 'q3'] }]], 'sk-test', { DEEPSEEK_SEARCH_LOCAL_PACE_MS: '2500', DEEPSEEK_SEARCH_LOCAL_TIMEOUT_MS: '2000' });
    expect(out!.match(/: DonSeTch/g)?.length).toBe(3);
  }, 30_000);

  test('a slot that would come too late goes to DeepSeek, or fails without a key', async () => {
    const env = { DEEPSEEK_SEARCH_LOCAL_PACE_MS: '1000', DEEPSEEK_SEARCH_LOCAL_BUDGET_MS: '3500' };
    const args = { query: 'q1', more_queries: ['q2', 'q3'] };
    for (const [key, expected] of [['sk-test', '"q3": DeepSeek (DonSeTch failed: not tried, its turn'], ['', '"q3" failed: Search failed (DonSeTch failed: not tried, its turn']] as const) {
      forget();
      const [out] = await server([['search', args]], key, env);
      expect(out).toContain(expected);
      expect(calls().length).toBe(2);
    }
  }, 30_000);

  test('a deep site: path is widened to its first segment and still filtered in full', async () => {
    forget();
    const [out] = await server([['search', { query: 'site:deep.example/a/2026/11 widgets' }]]);
    expect(calls().map((c) => [c.q, c.n])).toEqual([['site:deep.example/a/2026/11 widgets', 8], ['site:deep.example/a widgets', 20]]);
    expect(out).toContain('https://deep.example/a/2026/11/hit');
    expect(out).not.toContain('a/2026/10/miss');
    expect(out).not.toContain('a/other');
    expect(out).toEndWith('Answered by DonSeTch (2 results dropped: not on deep.example/a/2026/11)');
    forget();
    const [none] = await server([['search', { query: 'site:deep.example/a/1999 widgets' }]]);
    expect(calls().length).toBe(2);
    expect(none).toContain('DeepSeek (DonSeTch none of its results satisfy');
  }, 30_000);
});

describe('local fetch', () => {
  test('Firecrawl Local first, DeepSeek on an error status, private hosts refused', async () => {
    const out = await server([['fetch', { url: 'https://docs.example/' }], ['fetch', { url: 'https://refused.example/' }], ['fetch', { url: 'http://127.0.0.1:8080/' }]]);
    expect(out[0]).toContain('# Local\nhttps://docs.example/');
    expect(out[0]).toEndWith('Read by Firecrawl Local');
    expect(out[1]).toEndWith('Read by DeepSeek (Firecrawl Local: HTTP 403)');
    expect(out[2]).toStartWith('Refused: 127.0.0.1');
  }, 30_000);

  test('a refused URL unlocks WebFetch for it', async () => {
    const url = 'http://127.0.0.1:8080/x';
    await server([['fetch', { url }]]);
    const failures = JSON.parse(readFileSync(join(dir, 'cache', 'failures.json'), 'utf8'));
    expect(decide({ tool_name: 'WebFetch', tool_input: { url } }, Date.now(), true, failures, { search: true, fetch: true })).toBeNull();
  }, 30_000);

  test('offset continues the DeepSeek text after a fallback', async () => {
    const url = 'https://flaky.example/';
    const [first, next] = await server([['fetch', { url, max_chars: 1000 }], ['fetch', { url, max_chars: 1000, offset: 1000 }]]);
    expect(first).toContain('Remote body');
    expect(next).toContain('xxxx');
    expect(next).toContain('Read by DeepSeek (Firecrawl Local: exit code 1');
  }, 30_000);

  test('private hosts by address and name', async () => {
    for (const host of ['localhost', '10.1.2.3', '169.254.169.254', '192.168.0.1', '[::1]', '[::ffff:7f00:1]', '[fd00::1]', 'printer.local']) expect(await isPrivateHost(host)).toBe(true);
    expect(await isPrivateHost('93.184.216.34')).toBe(false);
  });
});

test('operators are parsed', () => {
  expect(parseOperators('"a b" -c -site:d.com lang:en before:2026')).toEqual({ query: '"a b" -c', lang: 'en', before: '2026-01-01', notSites: ['d.com'], phrases: ['a b'], notTerms: ['c'], site: undefined });
});

test('the hook follows whichever paths exist', () => {
  const local = { search: true, fetch: false };
  expect(decide({ tool_name: 'WebSearch' }, Date.now(), false, {}, local)).toContain('search');
  expect(decide({ tool_name: 'WebFetch' }, Date.now(), false, {}, local)).toBeNull();
  expect(decide({ tool_name: 'WebFetch' }, Date.now(), true, { search: Date.now() }, { search: true, fetch: true })).not.toBeNull();
});

test('the native binary behind an npm shim is found; "off" turns local tools off', () => {
  const native = join(dir, 'prefix', 'node_modules', 'donsetch', 'binaries');
  mkdirSync(native, { recursive: true });
  const exe = join(native, process.platform === 'win32' ? 'donsetch.exe' : 'donsetch');
  writeFileSync(exe, '');
  expect(findTool('donsetch', { PATH: join(dir, 'prefix') })).toBe(exe);
  expect(findTool('donsetch', { PATH: join(dir, 'prefix'), DEEPSEEK_SEARCH_LOCAL: 'off' })).toBeNull();
});
