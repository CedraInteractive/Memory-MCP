// Pure, worker-independent helpers. Tests run this module directly (test/lib.test.ts).

// Diacritic + case fold — makes search accent- and case-insensitive.
// Handles Turkish letters specifically (dotless/dotted i, ç ğ ş ö ü) plus general
// Latin diacritics: "Café", "cafe", "CAFE" all fold to "cafe".
// Note: locale-insensitive toLowerCase is used on purpose (a tr-locale lowercase would
// keep the dotted/dotless i distinction, which we want to collapse for search).
export function fold(s: string): string {
  const lowered = s.replace(/İ/g, "i").toLowerCase().normalize("NFD");
  let out = "";
  for (const ch of lowered) {
    const code = ch.codePointAt(0)!;
    if (code >= 0x0300 && code <= 0x036f) continue; // strip combining diacritics
    out += code === 0x0131 ? "i" : ch; // dotless i -> i
  }
  return out;
}

// FTS5 query — fold + tokenize + prefix wildcard.
// A short query stem matches inflected forms in the data ("cafe" -> "cafeteria").
// Only letter/digit/_ tokens are quoted, so there is no FTS injection surface.
export function toFtsQuery(raw: string): string {
  const tokens = fold(raw).match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (tokens.length === 0) return '""';
  return tokens.map((t) => `"${t}"*`).join(" ");
}

// Team memory must never store secrets — reject key/token/password shaped content.
// Defense-in-depth: stops accidental pastes (it does not need to be perfect).
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, // PEM private key
  /\bBearer\s+[A-Za-z0-9._-]{20,}/, // bearer token
  /\bghp_[A-Za-z0-9]{20,}\b/, // GitHub PAT
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\b(password|passwd|api[_-]?key|secret)\s*[:=]\s*["']?[^\s"']{6,}/i, // key: value
  /\btoken\s*[:=]\s*["']?[^\s"']{8,}/i, // token: value (admin/service token)
];

export function looksLikeSecret(text: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(text));
}

// /index output — trim once the total character budget is exceeded.
// Keeps the SessionStart injection small (the index is meant to be lightweight).
export interface IndexRow {
  name: string;
  description: string;
  status: string;
  author: string;
}

export function buildIndexMarkdown(rows: IndexRow[], charBudget = 6000): string {
  const lines: string[] = [];
  let used = 0;
  for (const r of rows) {
    const line = `- [${r.name}] (${r.status}/@${r.author}) ${r.description}`;
    if (used + line.length > charBudget && lines.length > 0) break;
    lines.push(line);
    used += line.length + 1;
  }
  const omitted = rows.length - lines.length;
  const foot = omitted > 0 ? `\n… +${omitted} more (use memory_search)` : "";
  return `# Team Memory — ${rows.length} notes\n${lines.join("\n")}${foot}`;
}

// AUTH_TOKENS secret: {"<token>":"author"} JSON. Maps a token to a verified author.
// Backward compatible: a single shared AUTH_TOKEN is also accepted (author 'shared').
export function resolveAuthor(
  bearer: string | null,
  tokensJson: string | undefined,
  legacyToken: string | undefined
): string | null {
  if (!bearer) return null;
  if (tokensJson) {
    try {
      const map = JSON.parse(tokensJson) as Record<string, string>;
      const author = map[bearer];
      if (author) return author;
    } catch {
      // malformed JSON -> ignore the map, fall through to legacy
    }
  }
  if (legacyToken && bearer === legacyToken) return "shared";
  return null;
}
