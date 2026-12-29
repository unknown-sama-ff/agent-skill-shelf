import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { expandQuery, GENERIC_TOKENS, getOrBuildBm25Index, scoreDocumentBm25 } from './bm25.mjs';
import { loadCatalog, normalizeTags } from './search.mjs';

const CHATTER_ONLY_RE = /^(?:好的|好|行|可以|嗯+|谢谢|感谢|明白|了解|收到|确认|同意|继续|下一步|开始|执行|没问题|不错|太好了|辛苦了|加油|对|是的|不是|不对|不用了|先这样|ok|okay|yes|yep|yeah|no|nope|sure|go|go ahead|continue|proceed|thanks|thank you|thx|done|lgtm|next|why|\?+|？+|!+|！+|。+)$/i;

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

function isChatterOrTooShort(prompt) {
  const trimmed = String(prompt ?? '').trim();
  if (!trimmed) return true;
  if (CHATTER_ONLY_RE.test(trimmed)) return true;
  if (/skill\.md\b|skill-shelf(?:\.mjs)?\s+find\b/i.test(trimmed)) return true;
  const visible = trimmed.replace(/[\s\p{P}\p{S}]/gu, '');
  if (visible.length < 4 && !/^\$?[a-z0-9]+-[a-z0-9-]+$/i.test(trimmed)) return true;
  return false;
}

function selectSkills(prompt, rows, host, customRules = []) {
  const lower = prompt.toLowerCase().trim();
  if (isChatterOrTooShort(prompt) || !Array.isArray(rows) || rows.length === 0) return [];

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

  // Index all non-stale skills for accurate corpus IDF, then score routable candidates.
  const activeRows = rows.filter(r => r && !r.stale && typeof r.name === 'string' && SAFE_SKILL_NAME_RE.test(r.name));
  const bm25Index = getOrBuildBm25Index(activeRows);
  const { rawTokens, synonymTokens, allTokens } = expandQuery(prompt, { filterGeneric: true });
  const rawSet = new Set(rawTokens);
  const synOnlySet = new Set(synonymTokens.filter(t => !rawSet.has(t)));
  const asciiRawTokens = rawTokens.filter(t => /^[a-z0-9]/.test(t));

  // Adaptive IDF & score gates so precision stays tight on both small (~10) and large (~500) shelves.
  const maxPossibleIdf = Math.log(1 + Math.max(0.5, bm25Index.N - 0.5) / 1.5);
  const rareIdfMin = Math.min(3.2, Math.max(1.2, maxPossibleIdf * 0.72));
  const descIdfMin = Math.min(2.8, Math.max(1.0, maxPossibleIdf * 0.62));
  const scoreScale = Math.min(1, maxPossibleIdf / 4.2);
  const rareNameScoreMin = 16 * scoreScale;
  const multiNameScoreMin = 14 * scoreScale;
  const multiDescScoreMin = 16 * scoreScale;

  const ranked = [];
  for (let i = 0; i < activeRows.length; i++) {
    const row = activeRows[i];
    const doc = bm25Index.docs[i];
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

    let score = 0;
    if (explicit) {
      score = 120;
    } else if (ruleBoost) {
      score = ruleBoost;
      // Use literal ASCII/technical tokens for intra-rule tie-breaking (avoids CJK-description bias vs English skills)
      if (asciiRawTokens.length > 0) {
        const bm25Raw = scoreDocumentBm25(doc, asciiRawTokens, bm25Index);
        if (bm25Raw.score > 0) {
          score += Math.min(35, Math.round(bm25Raw.score * 0.85));
        }
      }
    } else if (row.upstreamHidden === true) {
      // Upstream author-hidden (user-only) skills never surface via fuzzy auto-routing.
      continue;
    } else {
      const tagged = normalizeTags(row.tags).some(t => t.length >= 2 && !GENERIC_TOKENS.has(t) && hasWordBoundary(lower, t));
      if (tagged) {
        score = 75;
        if (asciiRawTokens.length > 0) {
          const bm25Raw = scoreDocumentBm25(doc, asciiRawTokens, bm25Index);
          if (bm25Raw.score > 0) {
            score += Math.min(25, Math.round(bm25Raw.score * 0.7));
          }
        }
      } else if (allTokens.length > 0) {
        const bm25 = scoreDocumentBm25(doc, allTokens, bm25Index, {
          synonymSet: synOnlySet,
          synonymDiscount: 0.85,
        });
        const strongRareName = bm25.nameHits >= 1 && bm25.maxHitIdf >= rareIdfMin && bm25.score >= rareNameScoreMin;
        const multiTermName = bm25.nameHits >= 1 && bm25.matchedTerms >= 2 && bm25.score >= multiNameScoreMin;
        const strongMultiDesc = bm25.matchedTerms >= 3 && bm25.maxHitIdf >= descIdfMin && bm25.score >= multiDescScoreMin;
        if (strongRareName || multiTermName || strongMultiDesc) {
          const normalizedBm25 = bm25.score / Math.max(0.3, scoreScale);
          score = Math.min(70, Math.round(32 + normalizedBm25 * 1.1));
        }
      }
    }

    if (score >= 45 && typeof row.path === 'string' && path.basename(row.path) === 'SKILL.md' && fs.existsSync(row.path)) {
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
