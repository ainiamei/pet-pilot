import type { ShellEnvPolicyConfig } from '../agent/codexConfigToml';

export const DEFAULT_SENSITIVE_ENV_PATTERNS: string[] = [
  '*API_KEY*',
  '*APIKEY*',
  '*SECRET*',
  '*TOKEN*',
  '*PASSWORD*',
  '*PASSWD*',
  '*CREDENTIAL*',
  '*PRIVATE_KEY*',
  '*AUTH_HEADER*',
  'AWS_*',
  'AZURE_*',
  'GCP_*',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'DATABASE_URL',
  'POSTGRES_URL',
  'MYSQL_URL',
  'REDIS_URL',
  'MONGODB_URI',
  'STRIPE_*',
  'SLACK_*',
  'TELEGRAM_*',
  'OPENAI_*',
  'ANTHROPIC_*',
  'GEMINI_*',
  'DASHSCOPE_*',
  'PETPILOT_API_*'
];

const MINIMAL_NONE_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT'
]);

function globMatchCaseInsensitive(pattern: string, value: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i').test(value);
}

function matchesAnyGlob(patterns: string[], key: string): boolean {
  return patterns.some((p) => globMatchCaseInsensitive(p, key));
}

export interface SanitizedEnvResult {
  env: NodeJS.ProcessEnv;
  strippedKeys: string[];
}

/**
 * Applies Codex-compatible `shell_environment_policy` to a host environment map:
 * - `inherit = 'core'` (default): inherits host vars while stripping sensitive secret/token/key vars
 * - `inherit = 'all'`: inherits all host vars (unless explicitly listed in `exclude`)
 * - `inherit = 'none'`: keeps only essential OS runtime keys (PATH, HOME, LANG, TMPDIR, etc.)
 * - `includeOnly`: optional allowlist globs
 * - `exclude`: additional denylist globs
 * - `set`: explicit key=value overrides applied last
 */
export function buildSanitizedShellEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  policy: ShellEnvPolicyConfig = {}
): SanitizedEnvResult {
  const inherit = policy.inherit || 'core';
  const strippedKeys: string[] = [];
  const out: NodeJS.ProcessEnv = {};

  const excludePatterns = [
    ...(!policy.ignoreDefaultExcludes && inherit === 'core' ? DEFAULT_SENSITIVE_ENV_PATTERNS : []),
    ...(policy.exclude || [])
  ];
  const includeOnly = policy.includeOnly && policy.includeOnly.length > 0 ? policy.includeOnly : null;

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;

    if (inherit === 'none' && !MINIMAL_NONE_ENV_KEYS.has(key.toUpperCase())) {
      strippedKeys.push(key);
      continue;
    }

    if (includeOnly && !MINIMAL_NONE_ENV_KEYS.has(key.toUpperCase()) && !matchesAnyGlob(includeOnly, key)) {
      strippedKeys.push(key);
      continue;
    }

    if (excludePatterns.length > 0 && matchesAnyGlob(excludePatterns, key)) {
      strippedKeys.push(key);
      continue;
    }

    out[key] = value;
  }

  if (policy.set) {
    for (const [k, v] of Object.entries(policy.set)) {
      out[k] = v;
    }
  }

  return { env: out, strippedKeys };
}
