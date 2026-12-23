/** Where the optional local tools are. No spawning and no Effect here: the hook loads this. */
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

export type LocalTool = 'donsetch' | 'firecrawl-local';

const OVERRIDE: Record<LocalTool, string> = { donsetch: 'DONSETCH_PATH', 'firecrawl-local': 'FIRECRAWL_LOCAL_PATH' };

const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

export function findTool(tool: LocalTool, env = process.env, platform = process.platform): string | null {
  if (env.DEEPSEEK_SEARCH_LOCAL?.trim().toLowerCase() === 'off') return null;
  const override = env[OVERRIDE[tool]]?.trim();
  if (override) return isFile(override) ? override : null;
  const exe = platform === 'win32' ? `${tool}.exe` : tool;
  const home = homedir();
  const dirs = [
    ...(env.PATH ?? env.Path ?? '').split(delimiter),
    ...(platform === 'win32' ? [env.APPDATA && join(env.APPDATA, 'npm')] : [join(home, '.npm-global', 'bin'), '/usr/local/bin', '/opt/homebrew/bin']),
    env.npm_config_prefix && join(env.npm_config_prefix, platform === 'win32' ? '' : 'bin'),
    join(home, '.cargo', 'bin'),
  ];
  for (const dir of dirs) {
    // A relative PATH entry would run whatever the current project holds.
    if (!dir || !isAbsolute(dir)) continue;
    // A global npm install of donsetch puts a shim on PATH (a .cmd on Windows); run the native binary behind it instead.
    if (tool === 'donsetch')
      for (const modules of [join(dir, 'node_modules'), join(dir, '..', 'lib', 'node_modules')]) {
        const native = join(modules, 'donsetch', 'binaries', exe);
        if (isFile(native)) return native;
      }
    if (isFile(join(dir, exe))) return join(dir, exe);
  }
  return null;
}
