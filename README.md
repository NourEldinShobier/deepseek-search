# deepseek-search

Web search and page reading for Claude Code, used by default instead of the built-in WebSearch and WebFetch. Two optional local tools answer first when installed: [DonSeTch](https://github.com/dondai44423/donsetch) for search and [Firecrawl Local](https://github.com/firecrawl/firecrawl/tree/main/apps/local) for reading pages. [DeepSeek's Search and Fetch APIs](https://api-docs.deepseek.com/guides/search/) are the fallback, or the only engine without the local tools. The built-in tools stay available when every path fails.

## Install

```sh
claude plugin marketplace add NourEldinShobier/deepseek-search
claude plugin install deepseek-search@deepseek-search
```

Optional local tools:

```sh
npm install -g donsetch@5.8.0
donsetch --version                # the first run downloads the program itself
cargo install firecrawl-local --version 0.1.1 --locked
```

Set your key ([platform.deepseek.com](https://platform.deepseek.com/api_keys)) and restart Claude Code:

| Shell | Command |
|---|---|
| Windows (persists) | `setx DEEPSEEK_API_KEY "sk-…"` |
| macOS / Linux | add `export DEEPSEEK_API_KEY="sk-…"` to `~/.zshrc` or `~/.bashrc` |

Without a key the local tools work alone. Needs [Bun](https://bun.sh) 1.2+. Firecrawl Local uses your installed Chrome for JavaScript pages.

## What you get

| Tool | Does |
|---|---|
| `search` | Ranked results with a summary each. Supports `site:`, `-site:`, `"phrase"`, `-term`, `lang:`, `after:`, `before:`. `more_queries` adds up to 4 more queries to the same call and merges the results without duplicates. `need_content` adds page text. DeepSeek results also carry a score (0–3) and source authority (0–4). |
| `fetch` | One public page or PDF as Markdown, in 20,000-character pieces (`offset` continues). Loopback, private and link-local hosts are refused, and WebFetch is unlocked for that URL. A DNS answer in `198.18.0.0/15` (fake-IP VPNs) does not count as private. |

## How it chooses

| Tool | First | DeepSeek takes over when |
|---|---|---|
| `search` | DonSeTch | it is not installed, errors, times out (15 s), returns nothing, cannot honour an operator, or its turn would come too late |
| `fetch` | Firecrawl Local | it is not installed, errors, times out (45 s), gets HTTP 4xx/5xx, or returns no text |

With a local tool installed, the output ends with the engine that answered and, on fallback, why.

On the local path:

- The top 3 results get the best matching passage of the page (about 700 characters, 4 s limit for all, no browser). `need_content` reads up to 8 pages.
- `site:`, `-site:`, `-term` and `"phrase"` are checked against the results, and dropped results are counted in the output. A phrase is looked for in the title, snippet and page text.
- `lang:` is passed to DonSeTch.
- DonSeTch skips an engine that is asked too often, so searches start 2 at once, then one every 2 seconds. A search that finds the engines busy, or gets no answer from them in time, is retried once.
- A `site:` path with two or more segments that finds nothing is searched again with its first segment only, then filtered by the full path.
- `after:` and `before:` need publication dates, which DonSeTch often lacks; such queries usually go to DeepSeek. So does a query with more than one `site:`.

One `donsetch mcp` process is started on the first search, reused, and stopped with the server. Its settings are written to the cache folder; your own DonSeTch config is not read or changed. Firecrawl Local runs as one process per page, because its server kept 767 MB of Chrome after use.

A `PreToolUse` hook turns WebSearch and WebFetch away and points Claude at these tools. It lets the built-in tool run when:

- there is neither a `DEEPSEEK_API_KEY` nor the matching local tool,
- every configured search path failed in the last 15 minutes (the error message says so), or
- no configured path could fetch that particular URL.

Any cut is marked in the output with how to get the rest. DeepSeek's backslash-escaped punctuation (`\#`, `\.`) is unescaped to save tokens.

## Privacy

- Local search sends your query from your own IP to public search engines. They see that IP, and Google's terms forbid automated queries.
- DonSeTch's hosted lanes (Parallel, Keenable, Exa), browser, solver and proxy features are off, and Firecrawl's cloud is off (`FIRECRAWL_CLOUD=off`). Queries go only to search engines, and to DeepSeek on fallback.
- Fetched sites see your IP. API keys and proxy variables are not passed to the local tools.
- DonSeTch and Firecrawl Local are AGPL-licensed. This plugin does not include their code; it runs the copies you installed as separate programs.

## Benchmark

| | Local | DeepSeek |
|---|---|---|
| Search, nDCG@5 over 40 queries (DonSeTch 5.8.0, hosted lanes off) | 0.66 | 0.41 |
| Search, queries with a fully relevant top-5 result | 39 of 40 | 18 of 40 |
| Fetch, full pages out of 24 (Firecrawl Local 0.1.1, cloud off) | 18 | 15 |
| Fetch, median time | 0.9 s | 4.8 s |

Limits: 40 queries, one run, from one home IP, relevance labelled by an AI model that saw only URL, title and snippet. Engines rate-limit, so your results can differ.

## Cost

$0.75 per 1,000 successful searches and the same per 1,000 fetches. Empty results and failures are not billed ([pricing](https://api-docs.deepseek.com/guides/search/)). `more_queries` is one request per query.

## Configuration

| Variable | Default | |
|---|---|---|
| `DEEPSEEK_API_KEY` | — | Needed for DeepSeek; optional with the local tools |
| `DEEPSEEK_SEARCH_LOCAL_PACE_MS` | `2000` | Time between DonSeTch searches after the first 2 |
| `DEEPSEEK_SEARCH_LOCAL_BUDGET_MS` | `28000` | Time DonSeTch gets for all queries of one call |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | For a proxy or a test server |
| `DEEPSEEK_SEARCH_CACHE` | `~/.cache/deepseek-search` | Where the fallback marker and DonSeTch's config and cache live |
| `DEEPSEEK_SEARCH_LOCAL` | on | `off` turns the local tools off |
| `DONSETCH_PATH` | found on `PATH`, npm global, `~/.cargo/bin` | The `donsetch` binary |
| `FIRECRAWL_LOCAL_PATH` | found on `PATH`, `~/.cargo/bin` | The `firecrawl-local` binary |
| `DEEPSEEK_SEARCH_LOCAL_TIMEOUT_MS` | 15000 search, 45000 fetch | Time limit for a local call |

## Develop

```sh
bun install
bun test                          # unit + end-to-end against a fake API and fake local tools
DEEPSEEK_LIVE_KEY=sk-… bun test   # also one call against the real API
bunx tsc --noEmit
```

Built with [Effect 4](https://effect.website) (typed errors, retry, timeout, Schema-checked responses). No other runtime dependencies.

## License

MIT
