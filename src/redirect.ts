/**
 * PreToolUse hook on WebSearch|WebFetch: sends Claude to this plugin first. The built-in tool is allowed when neither a
 * DeepSeek key nor the matching local tool is there, or when every configured path failed in the last 15 minutes
 * (for WebFetch: also for that one URL).
 */
import { findTool } from './binaries';
import { apiKey, FALLBACK_WINDOW_MS, readFailures } from './failures';

export const SEARCH_TOOL = 'mcp__plugin_deepseek-search_deepseek__search';
export const FETCH_TOOL = 'mcp__plugin_deepseek-search_deepseek__fetch';

export function decide(
  input: { tool_name?: string; tool_input?: { url?: string } },
  now = Date.now(),
  hasKey = apiKey() !== '',
  failures = readFailures(),
  local = { search: findTool('donsetch') !== null, fetch: findTool('firecrawl-local') !== null },
): string | null {
  const recent = (t?: number) => !!t && now - t < FALLBACK_WINDOW_MS;
  if (input.tool_name === 'WebFetch') {
    if (!hasKey && !local.fetch) return null;
    // Without a local reader, a failed DeepSeek search means DeepSeek is out for pages too.
    if (!local.fetch && recent(failures.search)) return null;
    const url = input.tool_input?.url ?? '';
    if (recent(failures.urls?.[url])) return null;
    return `Use ${FETCH_TOOL}${local.fetch ? '' : ' (DeepSeek)'} to read ${url || 'this page'}. If it fails, WebFetch is unlocked for that URL.`;
  }
  if (input.tool_name === 'WebSearch') {
    if ((!hasKey && !local.search) || recent(failures.search)) return null;
    return `Use ${SEARCH_TOOL}${local.search ? '' : ' (DeepSeek)'} for web searches. If it fails, WebSearch is unlocked for 15 minutes.`;
  }
  return null;
}

if (import.meta.main) {
  let input: Parameters<typeof decide>[0] = {};
  try {
    input = JSON.parse(await Bun.stdin.text());
  } catch {
    process.exit(0);
  }
  const reason = decide(input);
  if (reason) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
}
