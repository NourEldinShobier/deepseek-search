/** The query operators the search tool promises, as far as the local path can honour them, and passage picking. */
export interface Operators {
  /** The query to hand to DonSeTch. */
  query: string;
  lang?: string;
  site?: string;
  notSites: string[];
  phrases: string[];
  notTerms: string[];
  after?: string;
  before?: string;
  /** Set when the local path cannot honour the query at all. */
  unsupported?: string;
}

const day = (value: string) => {
  const m = /^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/.exec(value);
  return m ? `${m[1]}-${(m[2] ?? '1').padStart(2, '0')}-${(m[3] ?? '1').padStart(2, '0')}` : undefined;
};
const bare = (site: string) => site.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');

export function parseOperators(input: string): Operators {
  const ops: Operators = { query: '', notSites: [], phrases: [], notTerms: [] };
  const sites: string[] = [];
  const kept: string[] = [];
  for (const [token] of input.matchAll(/-?"[^"]*"|[^\s"]*"[^"]*"|\S+/g)) {
    const lower = token.toLowerCase();
    if (lower.startsWith('-site:')) ops.notSites.push(bare(token.slice(6)));
    else if (lower.startsWith('lang:')) {
      ops.lang = token.slice(5);
      if (!/^[a-z]{2,3}(-[a-z]{2})?$/i.test(ops.lang)) ops.unsupported = `${token} is not a language tag`;
    } else if (lower.startsWith('after:') || lower.startsWith('before:')) {
      const key = lower.startsWith('after:') ? 'after' : 'before';
      ops[key] = day(token.slice(key.length + 1));
      if (!ops[key]) ops.unsupported = `${token} is not a date`;
    } else {
      if (lower.startsWith('site:')) sites.push(bare(token.slice(5)));
      else if (/^"[^"]+"$/.test(token)) ops.phrases.push(token.slice(1, -1));
      else if (/^-"[^"]+"$/.test(token)) ops.notTerms.push(token.slice(2, -1));
      else if (/^-[^-\s]/.test(token)) ops.notTerms.push(token.slice(1));
      kept.push(token);
    }
  }
  if ([...sites, ...ops.notSites].includes('')) ops.unsupported = 'site: without a domain';
  if (sites.length > 1) ops.unsupported = 'more than one site: operator';
  ops.site = sites[0];
  ops.query = kept.join(' ');
  return ops;
}

export function onSite(url: string, site: string): boolean {
  const u = URL.parse(url);
  if (!u) return false;
  const [host = '', ...path] = site.split('/');
  const name = u.hostname.replace(/^www\./, '');
  return (name === host || name.endsWith(`.${host}`)) && (!path.length || u.pathname.toLowerCase().startsWith(`/${path.join('/')}`));
}

/** Whole words, ignoring case and spacing. */
export function mentions(text: string, words: string): boolean {
  const escaped = words.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu').test(text);
}

const PASSAGE_CHARS = 700;

/** The stretch of a Markdown page that shares the most words with the query, or '' when none does. */
export function bestPassage(markdown: string, query: string, max = PASSAGE_CHARS): string {
  const words = query.toLowerCase().replace(/(^|\s)(-?[a-z]+:\S+|-\S+)/g, ' ');
  const terms = [...new Set(words.match(/[\p{L}\p{N}]{3,}/gu) ?? [])];
  const text = markdown.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  const parts = text.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, ' ').trim()).filter((p) => p.length > 40);
  let best = '';
  let bestScore = 0;
  for (let i = 0; i < parts.length; i++) {
    let window = parts[i]!;
    for (let j = i + 1; j < parts.length && window.length + parts[j]!.length < max; j++) window += ` ${parts[j]}`;
    if (window.length > max) {
      const hits = terms.map((t) => window.toLowerCase().indexOf(t)).filter((n) => n >= 0);
      const from = hits.length ? Math.max(0, Math.min(Math.min(...hits) - 100, window.length - max)) : 0;
      window = window.slice(from, from + max);
    }
    const lower = window.toLowerCase();
    const score = terms.reduce((n, t) => n + (lower.includes(t) ? 1 : 0), 0);
    if (score > bestScore) [best, bestScore] = [window, score];
  }
  return best;
}
