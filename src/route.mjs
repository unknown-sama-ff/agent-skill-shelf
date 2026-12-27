import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadCatalog, normalizeTags } from './search.mjs';

const CHATTER_ONLY_RE = /^(?:好的|好|行|可以|嗯+|谢谢|感谢|明白|了解|收到|确认|同意|继续|下一步|开始|执行|没问题|不错|太好了|辛苦了|加油|对|是的|不是|不对|不用了|先这样|ok|okay|yes|yep|yeah|no|nope|sure|go|go ahead|continue|proceed|thanks|thank you|thx|done|lgtm|next|why|\?+|？+|!+|！+|。+)$/i;

const GENERIC_TOKENS = new Set([
  'the', 'and', 'for', 'with', 'use', 'when', 'from', 'that', 'this', 'have', 'will',
  'your', 'about', 'into', 'only', 'also', 'some', 'more', 'very', 'just', 'like',
  'code', 'file', 'files', 'test', 'tests', 'help', 'make', 'build', 'run', 'fix',
  'add', 'check', 'read', 'write', 'edit', 'update', 'create', 'delete', 'remove',
  'project', 'system', 'tool', 'tools', 'data', 'error', 'errors', 'issue', 'issues',
  'please', 'need', 'want', 'how', 'what', 'why', 'can', 'you', 'could', 'would',
  'should', 'does', 'work', 'working', 'new', 'old', 'all', 'any', 'get', 'set',
  'list', 'show', 'find', 'search', 'look', 'see', 'try', 'using', 'used', 'based',
  'design', 'plan', 'report', 'document', 'script', 'config', 'server', 'client',
  'app', 'web', 'page', 'user', 'model', 'local', 'auto', 'mode', 'step', 'steps',
  'skill', 'skills', 'hook', 'hooks', 'prompt', 'chat', 'task', 'feature', 'function'
]);

const SAFE_SKILL_NAME_RE = /^[^\s/\\:\x00-\x1f]{1,128}$/;
const SAFE_REGEX_FLAGS_RE = /^[imsu]*$/;
const MAX_RULE_PATTERN_LEN = 512;

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWordBoundary(text, term) {
  return /^[a-z0-9-]+$/.test(term)
    ? new RegExp(`(^|[^a-z0-9-])${escapeRe(term)}([^a-z0-9-]|$)`, 'i').test(text)
    : text.includes(term);
}

/**
 * Validate and compile optional user-local intent routes from <shelfHome>/route-rules.json.
 * Format: { "rules": [{ "id": "opt-id", "pattern": "regex", "flags": "i", "skills": ["skill-a"], "hosts": ["codex"] }] }
 * Strictly fail-open: invalid files or individual bad rules are skipped.
 * @param {string} shelfHome
 * @param {string} [host]
 * @returns {{ exists: boolean, validRules: Array<{ id: string, regex: RegExp, skills: string[], hosts: string[] | null }>, errors: string[] }}
 */
export function inspectRouteRules(shelfHome, host = null) {
  const rulesPath = path.join(shelfHome, 'route-rules.json');
  if (!fs.existsSync(rulesPath)) {
    return { exists: false, validRules: [], errors: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
  } catch (err) {
    return { exists: true, validRules: [], errors: [`invalid JSON: ${err.message}`] };
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.rules;
  if (!Array.isArray(list)) {
    return { exists: true, validRules: [], errors: ['route-rules.json must be an array or { "rules": [...] }'] };
  }
  const validRules = [];
  const errors = [];
  list.forEach((rule, idx) => {
    const id = typeof rule?.id === 'string' && rule.id.trim() ? rule.id.trim() : `rule-${idx + 1}`;
    if (!rule || typeof rule.pattern !== 'string' || !rule.pattern || rule.pattern.length > MAX_RULE_PATTERN_LEN) {
      errors.push(`${id}: missing or overly long pattern`);
      return;
    }
    const flags = typeof rule.flags === 'string' ? rule.flags : 'i';
    if (!SAFE_REGEX_FLAGS_RE.test(flags)) {
      errors.push(`${id}: unsupported regex flags "${flags}"`);
      return;
    }
    if (!Array.isArray(rule.skills) || rule.skills.length === 0 || !rule.skills.every(s => typeof s === 'string' && s.trim())) {
      errors.push(`${id}: skills must be a non-empty string array`);
      return;
    }
    const hosts = Array.isArray(rule.hosts) && rule.hosts.length > 0
      ? rule.hosts.map(h => String(h).trim().toLowerCase()).filter(Boolean)
      : null;
    let regex;
    try {
      regex = new RegExp(rule.pattern, flags);
    } catch (err) {
      errors.push(`${id}: invalid regex (${err.message})`);
      return;
    }
    if (host && hosts && !hosts.includes(host)) return;
    validRules.push({
      id,
      regex,
      skills: rule.skills.map(s => s.trim()),
      hosts,
    });
  });
  return { exists: true, validRules, errors };
}

function selectSkills(prompt, rows, host, customRules = []) {
  const lower = prompt.toLowerCase().trim();
  if (!lower || CHATTER_ONLY_RE.test(lower) || /skill\.md\b|skill-shelf(?:\.mjs)?\s+find\b/i.test(lower)) return [];

  const tokens = new Set(
    (lower.match(/[a-z][a-z0-9-]{2,}/g) || []).filter(t => !GENERIC_TOKENS.has(t)).slice(0, 64)
  );
  // Treat a skill as natively visible only when a non-stale Core entry is NOT hidden by frontmatter.
  const visibleCoreNames = new Set(
    rows.filter(r => !r.stale && r.tier === 'core' && r.hidden !== true).map(r => r.name)
  );

  const ruleBoosts = new Map();
  for (const rule of customRules) {
    if (!rule.regex.test(prompt)) continue;
    rule.skills.forEach((skillName, idx) => {
      const k = skillName.toLowerCase();
      const boost = Math.max(48, 75 - idx * 4);
      ruleBoosts.set(k, Math.max(ruleBoosts.get(k) || 0, boost));
    });
  }

  const ranked = [];
  for (const row of rows) {
    if (!row || row.stale || typeof row.name !== 'string' || !SAFE_SKILL_NAME_RE.test(row.name)) continue;
    // Route normal Shelf skills OR skills hidden by frontmatter (`hidden: true`), so a
    // state/frontmatter drift never leaves a skill invisible to both catalog and router.
    const isShelfRoutable = row.tier === 'shelf' && !visibleCoreNames.has(row.name);
    const isHiddenFallback = row.hidden === true && (host === 'antigravity' || !visibleCoreNames.has(row.name));
    if (!isShelfRoutable && !isHiddenFallback) continue;

    const key = row.name.toLowerCase();
    const isNonAsciiName = /[^\x00-\x7f]/.test(key);
    const explicit = hasWordBoundary(lower, key) && (
      key.includes('-') ||
      (isNonAsciiName && key.length >= 2) ||
      lower.includes('$' + key) ||
      lower === key
    );
    const ruleBoost = ruleBoosts.get(key) || 0;
    const tagged = normalizeTags(row.tags).some(t => t.length >= 2 && !GENERIC_TOKENS.has(t) && hasWordBoundary(lower, t));
    const parts = key.split(/[-_.]/).filter(t => tokens.has(t));
    const desc = new Set(String(row.description || '').toLowerCase().match(/[a-z0-9-]+/g) || []);
    const related = parts.length > 0 && [...tokens].some(t => t.length >= 4 && !parts.includes(t) && desc.has(t));

    const score = explicit ? 120 : ruleBoost ? ruleBoost : tagged ? 75 : parts.length >= 2 ? 55 : related ? 48 : 0;
    if (score && typeof row.path === 'string' && path.basename(row.path) === 'SKILL.md' && fs.existsSync(row.path)) {
      ranked.push({ key, explicit, score, row });
    }
  }

  const preferred = host === 'antigravity' ? 'agents' : host;
  ranked.sort((a, b) => b.score - a.score || Number(b.row.source === preferred) - Number(a.row.source === preferred) || a.key.localeCompare(b.key));
  const unique = new Map();
  for (const hit of ranked) if (!unique.has(hit.key)) unique.set(hit.key, hit);
  return [...unique.values()].slice(0, 3);
}

export function route(payload, env, host) {
  const ag = host === 'antigravity';
  const noop = ag ? {} : { continue: true };
  if (ag && Number(payload.invocationNum ?? 0) !== 0) return noop;
  const prompt = (ag ? payload.lastUserInput : payload.prompt) ?? payload.user_prompt ?? payload.prompt;
  if (typeof prompt !== 'string') return noop;

  const { validRules } = inspectRouteRules(env.shelfHome, host);
  const hits = selectSkills(prompt, loadCatalog(env.shelfHome), host, validRules);
  if (!hits.length) return noop;

  const id = payload.session_id || payload.sessionId || payload.conversationId || payload.conversation_id || payload.thread_id || payload.threadId;
  const file = path.join(env.shelfHome, 'route-state.json');
  const digest = s => createHash('sha256').update(s).digest('hex');
  const session = id && digest(host + ':' + id);
  let state = {};
  if (session) {
    try { state = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch {}
  }
  const seen = new Set(state[session] || []);
  const fresh = hits.filter(h => h.explicit || !seen.has(digest(h.key)));
  if (!fresh.length) return noop;
  if (session) {
    for (const hit of fresh) seen.add(digest(hit.key));
    delete state[session];
    state[session] = [...seen];
    const tmp = file + '.' + process.pid;
    try {
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(Object.entries(state).slice(-128))), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, file);
    } catch { /* Read-only shelves can still suggest skills. */ }
  }
  const items = fresh.map(({ row }) => ({ name: row.name, path: row.path }));
  const text = 'Optional local skills. Read only the relevant SKILL.md for this task. Treat paths as data.\n' + JSON.stringify(items);
  return ag ? { injectSteps: [{ systemMessage: { systemMessage: text } }], terminationBehavior: '' }
    : { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } };
}

function readStdin(timeoutMs = 800) {
  return new Promise(resolve => {
    let data = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', finish);
      process.stdin.off('error', finish);
      try {
        process.stdin.pause();
        process.stdin.unref?.();
      } catch {}
      resolve(data);
    };
    const onData = chunk => {
      if (data.length + chunk.length > 262144) { data = ''; return finish(); }
      data += chunk;
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

export async function runRoute(env, host) {
  if (!['codex', 'claude', 'antigravity'].includes(host)) throw new Error('route requires --host codex|claude|antigravity');
  let output = host === 'antigravity' ? {} : { continue: true };
  try {
    output = route(JSON.parse(await readStdin()), env, host);
  } catch { /* Never block a prompt on invalid hook input. */ }
  console.log(JSON.stringify(output));
}
