/** The two MCP tools and how their output is laid out for the model. */
import { Effect } from 'effect';
import { DeepSeekError, fetchPage, isOutage, search, type Result } from './deepseek';
import { apiKey, clearSearchFailure, noteFetchFailure, noteSearchFailure } from './failures';
import { donsetchSearch, firecrawlScrape, isPrivateHost, localFetch, localSearch, type Page } from './local';
import { bestPassage, mentions, onSite, parseOperators, type Operators } from './operators';

export interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<string>;
}

const PER_RESULT_CONTENT = 4000;
/** DeepSeek documents ~700-character summaries but sometimes returns several thousand. */
const SUMMARY_CHARS = 800;
/** A local snippet plus its passage is longer than a DeepSeek summary is allowed to be. */
const LOCAL_SUMMARY_CHARS = 1200;
const FETCH_CHARS = 20_000;
const MAX_EXTRA_QUERIES = 4;
/** DonSeTch snippets are short (about 140 characters), so the top results also get a passage of the page. */
const PASSAGE_RESULTS = 3;
const PASSAGE_MS = 4000;
const CONTENT_RESULTS = 8;
const CONTENT_MS = 12_000;
const FETCH_MS = 45_000;
/** DonSeTch's share of one search: with page reading (up to 16 s) after it, the local path stays under 45 s. */
const SEARCH_BUDGET_MS = 28_000;
/** How many results to ask for when a deep site: path has to be widened. */
const WIDE_COUNT = 20;
const PAGE_CACHE_MS = 5 * 60_000;

/** DeepSeek's Markdown backslash-escapes most punctuation (`\#`, `\.`, `\(`); the escapes only cost tokens. */
export const unescapeMarkdown = (s: string) => s.replace(/\\([!-/:-@[-`{-~])/g, '$1');

export function formatResults(results: readonly Result[], withContent: boolean, summaryChars = SUMMARY_CHARS): string {
  if (!results.length) return 'No results. Try fewer or different words, or drop operators like site: or after:.';
  const lines = results.map((r, i) => {
    const meta = [
      r.site_name,
      r.date?.slice(0, 10),
      typeof r.rerank_score === 'number' && `score ${r.rerank_score.toFixed(1)}`,
      typeof r.authority === 'number' && r.authority >= 0 && `authority ${r.authority}`,
    ]
      .filter(Boolean)
      .join(' · ');
    const summary = unescapeMarkdown(r.summary ?? '').replace(/\s+/g, ' ').trim();
    const short = summary.length > summaryChars ? `${summary.slice(0, summaryChars)}… [summary cut; fetch the page for more]` : summary;
    let s = `${i + 1}. [${r.title || r.url}](${r.url})${meta ? ` — ${meta}` : ''}\n   ${short}`;
    if (withContent && r.content) {
      const content = unescapeMarkdown(r.content);
      const cut = content.length > PER_RESULT_CONTENT;
      s += `\n\n${content.slice(0, PER_RESULT_CONTENT)}${cut ? `\n[… ${content.length - PER_RESULT_CONTENT} more characters; use fetch on this URL for the full page]` : ''}\n`;
    }
    return s;
  });
  const scored = results.some((r) => typeof r.rerank_score === 'number' || (typeof r.authority === 'number' && r.authority >= 0));
  const scale = scored ? ' Scores run 0–3 (1.5+ is high quality); authority 0–4 (3+ is a highly authoritative source).' : '';
  return `${lines.join('\n')}\n\n${results.length} results.${scale}`;
}

export function formatPage(url: string, page: { title?: string | null; content?: string | null }, offset: number, max: number, unescape = true): string {
  const content = unescape ? unescapeMarkdown(page.content ?? '') : (page.content ?? '');
  if (!content.trim()) return `DeepSeek returned no content for ${url}. The built-in WebFetch is unlocked for this URL; use it instead.`;
  const end = Math.min(content.length, offset + max);
  const more = end < content.length ? `\n\n[characters ${offset}–${end} of ${content.length}; call fetch again with offset ${end} for the rest]` : '';
  return `# ${page.title || url}\n${url}\n\n${content.slice(offset, end)}${more}`;
}

/** Tool-level failure: its message is what the model reads. */
class ToolError extends Error {}

/** One query's answer: from DonSeTch, or from DeepSeek with the reason DonSeTch was passed over. */
interface Answer {
  results: Result[];
  engine: 'DonSeTch' | 'DeepSeek';
  notes: string[];
}

/** Why the local path could not answer a query. */
class LocalMiss extends Error {}

const isPublic = async (url: string) => {
  const u = URL.parse(url);
  return !!u && /^https?:$/.test(u.protocol) && !u.username && !u.password && !(await isPrivateHost(u.hostname));
};

/** Page text of each URL through Firecrawl Local without a browser, all within one time limit. */
async function readPages(urls: string[], ms: number): Promise<Map<string, string>> {
  const bin = localFetch();
  const pages = new Map<string, string>();
  if (!bin) return pages;
  const end = Date.now() + ms;
  const queue = [...new Set(urls)];
  const worker = async () => {
    for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
      if (!(await isPublic(url))) continue;
      const left = end - Date.now();
      if (left < 500) return;
      const page = await firecrawlScrape(bin, url, { ms: left, browser: 'never' }).catch(() => null);
      if (page) pages.set(url, page.content);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return pages;
}

/** Applies what DonSeTch does not enforce itself. Throws LocalMiss when an operator cannot be honoured. */
async function applyOperators(hits: Result[], ops: Operators): Promise<{ results: Result[]; notes: string[] }> {
  const notes: string[] = [];
  let results = hits;
  const drop = (kept: Result[], why: string) => {
    if (kept.length < results.length) notes.push(`${results.length - kept.length} results dropped: ${why}`);
    results = kept;
  };
  const text = (r: Result) => `${r.title ?? ''} ${r.summary ?? ''}`;
  if (ops.site) drop(results.filter((r) => onSite(r.url!, ops.site!)), `not on ${ops.site}`);
  if (ops.notSites.length) drop(results.filter((r) => !ops.notSites.some((s) => onSite(r.url!, s))), 'excluded by -site:');
  if (ops.notTerms.length) drop(results.filter((r) => !ops.notTerms.some((t) => mentions(text(r), t))), 'contain an excluded term');
  if (ops.after || ops.before) {
    const dated = results.filter((r) => r.date);
    const inRange = dated.filter((r) => (!ops.after || r.date! >= ops.after) && (!ops.before || r.date! < ops.before));
    if (dated.length < results.length && inRange.length < 3) throw new LocalMiss('after:/before: cannot be checked, dates are missing from its results');
    drop(inRange, 'undated or outside after:/before:');
  }
  if (ops.phrases.length) {
    const has = (s: string) => ops.phrases.every((p) => mentions(s, p));
    const unsure = results.filter((r) => !has(text(r))).slice(0, CONTENT_RESULTS);
    const pages = await readPages(unsure.map((r) => r.url!), PASSAGE_MS);
    drop(results.filter((r) => has(`${text(r)} ${pages.get(r.url!) ?? ''}`)), 'exact phrase not found in title, snippet or page text');
  }
  if (!results.length) throw new LocalMiss('none of its results satisfy the query operators');
  return { results, notes };
}

/** `widened` holds the widened site: searches of one call, so that queries which widen alike search once. */
async function searchLocal(bin: string, query: string, count: number, by: number, widened: Map<string, ReturnType<typeof donsetchSearch>>): Promise<Answer> {
  const ops = parseOperators(query);
  if (ops.unsupported) throw new LocalMiss(ops.unsupported);
  let found = await donsetchSearch(bin, ops.query, count, by, ops.lang).catch((e: Error) => {
    throw new LocalMiss(`failed: ${e.message}`);
  });
  // DonSeTch finds nothing on a deep site: path where its first segment still works; the full path is filtered below.
  const [host, first, second] = ops.site?.split('/') ?? [];
  if (second && !found.hits.some((h) => h.url && onSite(h.url, ops.site!))) {
    const wide = ops.query.replace(/(^|\s)site:\S+/i, (_, gap) => `${gap}site:${host}/${first}`);
    const key = `${ops.lang} ${wide}`;
    const search = widened.get(key) ?? donsetchSearch(bin, wide, Math.max(count, WIDE_COUNT), by, ops.lang, true);
    widened.set(key, search);
    // If it cannot run or fails, the first answer still stands.
    found = await search.catch(() => found);
  }
  const results: Result[] = found.hits
    .filter((h) => h.url)
    .map((h) => {
      // DonSeTch puts a known publication date in front of the snippet.
      const dated = /^(\d{4}-\d{2}-\d{2}) · /.exec(h.snippet ?? '');
      return { title: h.title, url: h.url, summary: (h.snippet ?? '').slice(dated?.[0].length ?? 0), date: dated?.[1], site_name: URL.parse(h.url!)?.hostname };
    });
  if (!results.length) throw new LocalMiss(`returned nothing${found.engines ? ` [${found.engines}]` : ''}`);
  const applied = await applyOperators(results, ops);
  return { engine: 'DonSeTch', results: applied.results.slice(0, count), notes: applied.notes };
}

/** Adds the best passage of the top pages, or with need_content their text. A failure keeps the plain snippet. */
async function enrich(results: Result[], query: string, needContent: boolean): Promise<Result[]> {
  const top = results.slice(0, needContent ? CONTENT_RESULTS : PASSAGE_RESULTS);
  const pages = await readPages(top.map((r) => r.url!), needContent ? CONTENT_MS : PASSAGE_MS);
  return results.map((r) => {
    const page = pages.get(r.url!);
    if (!page) return r;
    const passage = bestPassage(page, query);
    return {
      ...r,
      summary: passage ? `${r.summary ?? ''} … ${passage}` : r.summary,
      // formatResults removes DeepSeek's backslash escapes; this keeps the backslashes a local page really has.
      content: needContent ? page.replace(/\\(?=[!-/:-@[-`{-~])/g, '\\\\') : undefined,
    };
  });
}

const searchProgram = (a: Record<string, unknown>) =>
  Effect.gen(function* () {
    const query = String(a.query ?? '').trim().slice(0, 128);
    if (!query) return yield* Effect.fail(new ToolError('query is empty'));
    const needContent = a.need_content === true;
    const count = Math.min(50, Math.max(1, Number(a.count) || 8));
    const question = a.question ? { ori_question: String(a.question).slice(0, 128) } : {};
    const extra = (Array.isArray(a.more_queries) ? a.more_queries : []).map((q) => String(q).trim().slice(0, 128)).filter(Boolean);
    const queries = [...new Set([query, ...extra])].slice(0, 1 + MAX_EXTRA_QUERIES);
    const bin = localSearch();
    const by = Date.now() + (Number(process.env.DEEPSEEK_SEARCH_LOCAL_BUDGET_MS) || SEARCH_BUDGET_MS);
    const widened = new Map<string, ReturnType<typeof donsetchSearch>>();

    const deepseek = (q: string, why?: string): Effect.Effect<Answer, ToolError> =>
      search({ query: q, count, need_content: needContent, ...question }).pipe(
        Effect.map((r): Answer => ({ engine: 'DeepSeek', results: [...r], notes: why ? [`DonSeTch ${why}`] : [] })),
        Effect.catchTag('DeepSeekError', (e: DeepSeekError) => {
          // With DonSeTch configured too, every path has now failed for this query.
          const unlocked = why !== undefined || isOutage(e);
          if (unlocked) noteSearchFailure();
          const local = why === undefined ? '' : `DonSeTch ${why}. `;
          return Effect.fail(
            new ToolError(
              unlocked
                ? `${local}Search failed (${e.message}). The built-in WebSearch tool is unlocked for the next 15 minutes; use it instead.`
                : `DeepSeek rejected the query (${e.message}). Rephrase it.`,
            ),
          );
        }),
      );

    const one = (q: string): Effect.Effect<Answer, ToolError> =>
      !bin
        ? deepseek(q)
        : Effect.tryPromise({ try: () => searchLocal(bin, q, count, by, widened), catch: (e) => (e as Error).message }).pipe(
            Effect.catch((why) => {
              if (apiKey()) return deepseek(q, why);
              noteSearchFailure();
              return Effect.fail(
                new ToolError(`Search failed (DonSeTch ${why}; no DEEPSEEK_API_KEY to fall back on). The built-in WebSearch tool is unlocked for the next 15 minutes; use it instead.`),
              );
            }),
          );

    // One failed query must not throw away what the others found.
    const settled = yield* Effect.all(
      queries.map((q) => one(q).pipe(Effect.match({ onFailure: (error) => ({ q, error }), onSuccess: (answer) => ({ q, answer }) }))),
      { concurrency: 'unbounded' },
    );
    const answered = settled.flatMap((s) => ('answer' in s ? [s] : []));
    const failed = settled.flatMap((s) => ('error' in s ? [s] : []));
    if (!answered.length) return yield* Effect.fail(failed[0]!.error);
    const answers = answered.map((s) => s.answer);
    // After a partial failure the marker stays, so that an "unlocked" in its message stays true.
    if (!failed.length) clearSearchFailure();
    // Merge best-first (by score when DeepSeek answered everything, else rank by rank); the first time a URL appears wins.
    const local = answers.some((x) => x.engine === 'DonSeTch');
    const flat = local
      ? Array.from({ length: Math.max(0, ...answers.map((x) => x.results.length)) }, (_, i) => answers.flatMap((x) => x.results[i] ?? [])).flat()
      : answers.flatMap((x) => x.results).sort((x, y) => (y.rerank_score ?? 0) - (x.rerank_score ?? 0));
    const seen = new Set<string>();
    let merged = flat.filter((r) => r.url && !seen.has(r.url) && seen.add(r.url));
    if (local) {
      const fromLocal = new Set(answers.filter((x) => x.engine === 'DonSeTch').flatMap((x) => x.results.map((r) => r.url)));
      const theirs = merged.filter((r) => fromLocal.has(r.url));
      const enriched = new Map((yield* Effect.promise(() => enrich(theirs, query, needContent))).map((r) => [r.url, r]));
      merged = merged.map((r) => enriched.get(r.url) ?? r);
    }
    const errors = failed.map((f) => `\n"${f.q}" failed: ${f.error.message}`).join('');
    const out = formatResults(merged, needContent, local ? LOCAL_SUMMARY_CHARS : SUMMARY_CHARS) + errors;
    if (!bin) return out;
    const lines = answers.map((x, i) => `${queries.length > 1 ? `"${answered[i]!.q}": ` : ''}${x.engine}${x.notes.length ? ` (${x.notes.join('; ')})` : ''}`);
    return `${out}\nAnswered by ${lines.join(' | ')}`;
  });

/** Pages kept briefly, so that offset continues the same text, whichever engine read it. */
const pageCache = new Map<string, { at: number; page: Page; why?: string }>();

/** `why` is set when DeepSeek read the page because the local reader could not. */
const pageOutput = (url: string, page: Page, offset: number, max: number, why?: string) =>
  why === undefined
    ? `${formatPage(url, page, offset, max, false)}\n\nRead by Firecrawl Local`
    : `${formatPage(url, page, offset, max)}\n\nRead by DeepSeek (${why})`;

const fetchProgram = (a: Record<string, unknown>) =>
  Effect.gen(function* () {
    const url = String(a.url ?? '').trim();
    const u = URL.parse(url);
    if (!u || !/^https?:$/.test(u.protocol) || !u.hostname || u.username || u.password)
      return yield* Effect.fail(new ToolError('url must be an http(s) URL with a host and no credentials'));
    if (yield* Effect.promise(() => isPrivateHost(u.hostname))) {
      // Without the marker the hook would keep denying WebFetch for a page this tool will never read.
      noteFetchFailure(url);
      return yield* Effect.fail(new ToolError(`Refused: ${u.hostname} is, or resolves to, a loopback, private or link-local address. This tool only reads public pages. The built-in WebFetch tool is unlocked for this URL.`));
    }
    const offset = Math.max(0, Number(a.offset) || 0);
    const max = Math.min(100_000, Math.max(1000, Number(a.max_chars) || FETCH_CHARS));
    const bin = localFetch();
    let why = '';
    if (bin) {
      for (const [key, v] of pageCache) if (Date.now() - v.at > PAGE_CACHE_MS) pageCache.delete(key);
      const kept = offset ? pageCache.get(url) : undefined;
      if (kept) return pageOutput(url, kept.page, offset, max, kept.why);
      const ms = Number(process.env.DEEPSEEK_SEARCH_LOCAL_TIMEOUT_MS) || FETCH_MS;
      const got = yield* Effect.promise(() =>
        firecrawlScrape(bin, url, { ms, browser: 'auto' }).then(
          (p) => ({ p, error: '' }),
          (e: Error) => ({ p: undefined, error: e.message }),
        ),
      );
      if (got.p) {
        pageCache.set(url, { at: Date.now(), page: got.p });
        return pageOutput(url, got.p, offset, max);
      }
      why = `Firecrawl Local: ${got.error}`;
      if (!apiKey()) {
        noteFetchFailure(url);
        return yield* Effect.fail(new ToolError(`Fetch failed for ${url} (${why}; no DEEPSEEK_API_KEY to fall back on). The built-in WebFetch tool is unlocked for this URL; use it instead.`));
      }
    }
    const page = yield* fetchPage(url).pipe(
      Effect.catchTag('DeepSeekError', (e: DeepSeekError) => {
        noteFetchFailure(url);
        // A DeepSeek outage says nothing about local search, so it only locks out WebSearch's path without DonSeTch.
        if (isOutage(e) && !localSearch()) noteSearchFailure();
        const reason = why ? `${why}; ${e.message}` : e.message;
        return Effect.fail(new ToolError(`Fetch failed for ${url} (${reason}). The built-in WebFetch tool is unlocked for this URL; use it instead.`));
      }),
    );
    const content = page.content ?? '';
    if (!content.trim()) noteFetchFailure(url);
    if (!why) return formatPage(url, page, offset, max);
    const read = { title: page.title ?? undefined, content };
    if (content.trim()) pageCache.set(url, { at: Date.now(), page: read, why });
    return pageOutput(url, read, offset, max, why);
  });

const run = (program: Effect.Effect<string, ToolError>) => Effect.runPromise(program);

export const tools: Tool[] = [
  {
    name: 'search',
    description:
      'Search the web. Use this for any online lookup instead of the built-in WebSearch. Returns ranked results with a summary each ' +
      '(from the local DonSeTch engine when installed, otherwise DeepSeek). ' +
      'Query operators: site:example.com, -site:, "exact phrase", -term, lang:en, after:2026-01-01, before:2026. Keep each query under 128 characters. ' +
      'For broad research pass more_queries (other phrasings, languages or site: variants) to search them in one call. Read the 1–3 best results with fetch.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query, 1–128 characters; operators allowed' },
        more_queries: {
          type: 'array',
          items: { type: 'string' },
          maxItems: MAX_EXTRA_QUERIES,
          description: `Up to ${MAX_EXTRA_QUERIES} extra queries, searched in the same call (local searches start spaced out); results are merged best-first and duplicate URLs removed`,
        },
        count: { type: 'integer', minimum: 1, maximum: 50, description: 'Results per query (default 8)' },
        question: { type: 'string', description: "The user's original question, if it differs from the query (helps ranking)" },
        need_content: { type: 'boolean', description: `Include each page's text (first ${PER_RESULT_CONTENT} characters). Default false` },
      },
      required: ['query'],
    },
    handler: (a) => run(searchProgram(a)),
  },
  {
    name: 'fetch',
    description:
      'Read one public web page or PDF as Markdown (with the local Firecrawl when installed, otherwise DeepSeek). Use this instead of the built-in WebFetch. Long pages come back in pieces: pass offset to continue.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s) URL' },
        offset: { type: 'integer', minimum: 0, description: 'Character offset to start from (default 0)' },
        max_chars: { type: 'integer', minimum: 1000, maximum: 100000, description: `Characters to return (default ${FETCH_CHARS})` },
      },
      required: ['url'],
    },
    handler: (a) => run(fetchProgram(a)),
  },
];
