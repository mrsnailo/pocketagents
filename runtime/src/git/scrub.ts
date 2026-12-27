/**
 * Credential scrubbing for anything git prints (docs/git-integration-design.md §3.3).
 *
 * Applied to stdout/stderr before results reach logs, errors or the model. Pattern
 * based (token shapes, URL userinfo, auth headers) plus exact literals the caller
 * registers (e.g. a token handed to the runtime for the current session).
 */

const REDACTED = '***';

const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // URL userinfo: https://user:token@host -> https://***@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]+@/gi, `$1${REDACTED}@`],
  // GitHub classic/fine-grained tokens, GitLab PATs, Slack-style bot tokens.
  [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, `gh_${REDACTED}`],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, `github_pat_${REDACTED}`],
  [/\bglpat-[A-Za-z0-9_-]{16,}\b/g, `glpat-${REDACTED}`],
  // HTTP auth headers echoed by GIT_CURL_VERBOSE / GIT_TRACE_CURL.
  [/\b((?:proxy-)?authorization:\s*(?:basic|bearer|token)\s+)[^\s'"]+/gi, `$1${REDACTED}`],
  // key=value / key: value credentials (credential helper protocol, query strings).
  [/\b(password|passwd|token|access_token|refresh_token|secret)(\s*[=:]\s*)[^\s&'"]+/gi, `$1$2${REDACTED}`],
  // JWT-shaped bearer values.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
];

/** Literals shorter than this are not scrubbed verbatim (too likely to match prose). */
const MIN_LITERAL_LENGTH = 8;

export function scrubSecrets(text: string, literals: Iterable<string> = []): string {
  if (!text) return text;
  let out = text;
  for (const literal of literals) {
    if (literal.length >= MIN_LITERAL_LENGTH) out = out.split(literal).join(REDACTED);
  }
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}
