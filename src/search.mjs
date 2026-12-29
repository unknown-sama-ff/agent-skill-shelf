import fs from 'node:fs';
import path from 'node:path';
import { expandQuery, getOrBuildBm25Index, scoreDocumentBm25 } from './bm25.mjs';
import { normPath, toPosix } from './paths.mjs';

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'use', 'when', 'this', 'that', 'from', 'into',
  'your', 'skill', 'agent', 'to', 'of', 'in', 'on', 'a', 'an', 'is', 'are',
  'or', 'by', 'as', 'at', 'be', 'it', 'if', 'can', 'will',
]);

const CJK_REGEX = /[\u4e00-\u9fff\u3400-\u4dbf]+/g;
const ASCII_REGEX = /[a-z0-9][a-z0-9_-]*/g;

/**
 * Extract searchable ASCII tokens and CJK terms/bigrams from a query string.
 * @param {string} query
 * @returns {{ ascii: string[], cjkPhrases: string[], cjkBigrams: string[] }}
 */
export function extractQueryTerms(query) {
  const lower = String(query || '').trim().toLowerCase();
  const rawAscii = lower.match(ASCII_REGEX) || [];
  const filteredAscii = rawAscii.filter(t => !STOPWORDS.has(t));
  const ascii = [...new Set(filteredAscii.length > 0 ? filteredAscii : rawAscii)];

  const cjkPhrases = [...new Set(lower.match(CJK_REGEX) || [])];
  const cjkBigrams = new Set();
  for (const phrase of cjkPhrases) {
    if (phrase.length <= 2) {
      cjkBigrams.add(phrase);
      continue;
    }
    for (let i = 0; i < phrase.length - 1; i++) {
      cjkBigrams.add(phrase.slice(i, i + 2));
    }
  }

  return { ascii, cjkPhrases, cjkBigrams: [...cjkBigrams] };
}

/**
 * Load catalog.jsonl entries from shelfHome if present.
 * @param {string} shelfHome
 * @returns {Array<object>}
 */
export function loadCatalog(shelfHome) {
  const catalogPath = path.join(shelfHome, 'catalog.jsonl');
  if (!fs.existsSync(catalogPath)) return [];
  const lines = fs.readFileSync(catalogPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const rows = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed?.name) rows.push(parsed);
    } catch {
      // Ignore malformed lines in user-edited catalog
    }
  }
  return rows;
}

/**
 * Persist catalog rows to <shelfHome>/catalog.jsonl atomically when changed.
 * @param {string} shelfHome
 * @param {Array<object>} rows
 * @returns {boolean} Whether the file was written (changed)
 */
export function saveCatalog(shelfHome, rows) {
  fs.mkdirSync(shelfHome, { recursive: true });
  const catalogPath = path.join(shelfHome, 'catalog.jsonl');
  const content = rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');
  if (fs.existsSync(catalogPath)) {
    const prev = fs.readFileSync(catalogPath, 'utf8').replace(/\r\n/g, '\n');
    if (prev === content) return false;
  }
  const tmpPath = `${catalogPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, catalogPath);
  } catch {
    fs.copyFileSync(tmpPath, catalogPath);
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
  }
  return true;
}

/**
 * Normalize a list of tag strings.
 * @param {Array<string>} tags
 * @returns {string[]}
 */
export function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const t of tags) {
    const clean = String(t || '').trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Build path-keyed catalog rows from scanResult while preserving all distinct skill paths,
 * existing bilingual tags, and auto-sync metadata.
 * @param {object} scanResult
 * @param {Set<string>} coreSet
 * @param {Array<object>} existingRows
 * @param {object} [options]
 * @returns {Array<object>}
 */
export function buildCatalogRows(scanResult, coreSet, existingRows = [], options = {}) {
  const existingByPath = new Map();
  const tagsByName = new Map();

  for (const row of existingRows) {
    if (row?.path) {
      existingByPath.set(normPath(row.path), row);
    }
    if (row?.name && Array.isArray(row.tags) && row.tags.length > 0 && !tagsByName.has(row.name)) {
      tagsByName.set(row.name, normalizeTags(row.tags));
    }
  }

  const nowIso = options.nowIso || new Date().toISOString();
  const markNewOrigin = options.origin || null;
  const managedHiddenSet = new Set(
    (options.managedHiddenPaths || []).map(p => normPath(p))
  );

  return scanResult.entries.map(entry => {
    const owner = scanResult.unique.get(entry.name);
    const isCanonicalCore = coreSet.has(entry.name) && owner && owner.normPath === entry.normPath;
    const prev = existingByPath.get(entry.normPath);
    const tags =
      prev && Array.isArray(prev.tags) && prev.tags.length > 0
        ? normalizeTags(prev.tags)
        : tagsByName.get(entry.name) || [];
    const hidden = Boolean(entry.disabledByFrontmatter);
    const upstreamHidden = hidden && !managedHiddenSet.has(entry.normPath);

    const row = {
      name: entry.name,
      tier: isCanonicalCore ? 'core' : 'shelf',
      source: entry.source,
      path: toPosix(entry.path),
      sha256: entry.sha256 || '',
      hidden,
      description: entry.description,
      tags,
    };

    if (upstreamHidden) {
      row.upstreamHidden = true;
    }

    if (prev?.addedAt) {
      if (prev.origin) row.origin = prev.origin;
      row.addedAt = prev.addedAt;
    } else if (!prev && markNewOrigin) {
      row.origin = markNewOrigin;
      row.addedAt = nowIso;
    }

    return row;
  });
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWordBoundary(text, term) {
  const re = new RegExp(`(^|[^a-z0-9])${escapeRegex(term)}([^a-z0-9]|$)`, 'i');
  return re.test(text);
}

/**
 * Search skills using BM25F field-weighted ranking, English stemming, built-in
 * bilingual synonym expansion, and CJK tag/phrase matching.
 * Deduplicates only exact-content duplicates (same name + sha256), preserving same-name skills
 * with distinct content across different roots, and distinguishes core, shelf, and newly discovered skills.
 * @param {Array<object>} rows
 * @param {string} query
 * @param {object} [options]
 * @returns {Array<object>}
 */
export function searchSkills(rows, query, options = {}) {
  const limit = Math.max(1, Number.isFinite(options.limit) ? options.limit : 5);
  const tierFilter = options.tier && options.tier !== 'all' ? options.tier : null;
  const newlyAddedPaths = options.newlyAddedPaths || new Set();
  const cleanQuery = String(query || '').trim().toLowerCase();
  if (!cleanQuery) return [];

  const pool = rows.filter(r => {
    if (r.stale) return false;
    if (!tierFilter) return true;
    if (tierFilter === 'new') {
      return r.path ? newlyAddedPaths.has(normPath(r.path)) : false;
    }
    return r.tier === tierFilter;
  });
  if (pool.length === 0) return [];

  const index = getOrBuildBm25Index(pool);
  const { rawTokens, synonymTokens, allTokens } = expandQuery(cleanQuery, { filterGeneric: false });
  const rawSet = new Set(rawTokens);
  const synOnlySet = new Set(synonymTokens.filter(t => !rawSet.has(t)));
  const { cjkPhrases } = extractQueryTerms(cleanQuery);
  const rawWords = cleanQuery.split(/[\s,;/]+/).filter(Boolean);

  const scored = [];
  for (const doc of index.docs) {
    const row = doc.row;
    const nameLower = String(row.name || '').toLowerCase();
    const descLower = String(row.description || '').toLowerCase();
    const tagsLower = normalizeTags(row.tags || []);
    const tagsJoined = tagsLower.join(' ');

    const bm25 = scoreDocumentBm25(doc, allTokens, index, {
      synonymSet: synOnlySet,
      synonymDiscount: 0.85,
    });

    let score = bm25.score;
    if (nameLower === cleanQuery) {
      score += 1000;
    } else if (cleanQuery.length >= 3 && nameLower.includes(cleanQuery)) {
      score += 35;
    }

    for (const phrase of cjkPhrases) {
      if (tagsLower.includes(phrase)) score += 24;
      else if (tagsJoined.includes(phrase)) score += 12;
      if (nameLower.includes(phrase)) score += 20;
    }

    for (const w of rawWords) {
      if (w.length < 2) continue;
      if (hasWordBoundary(nameLower, w)) score += 12;
      else if (nameLower.includes(w)) score += 8;
      else if (tagsLower.includes(w)) score += 10;
      else if (descLower.includes(w)) score += 1.5;
    }

    if (rawTokens.length > 1 && bm25.matchedTerms >= Math.min(rawTokens.length, 2)) {
      score += 6 * Math.min(bm25.matchedTerms, 4);
    }

    if (score > 0) {
      const isNew = row.path ? newlyAddedPaths.has(normPath(row.path)) : false;
      const tier = row.tier || 'shelf';
      scored.push({
        name: row.name,
        tier,
        discovery: isNew ? 'new' : tier,
        source: row.source,
        path: row.path,
        sha256: row.sha256 || '',
        tags: row.tags || [],
        description: String(row.description || '').slice(0, 240),
        score: Math.round(score * 100) / 100,
      });
    }
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      Number(b.tier === 'core') - Number(a.tier === 'core') ||
      Number(b.source === 'codex') - Number(a.source === 'codex') ||
      a.name.localeCompare(b.name) ||
      String(a.path || '').localeCompare(String(b.path || ''))
  );

  // Deduplicate ONLY exact-content duplicates (same name + same sha256)
  const seenExact = new Set();
  const deduped = [];
  for (const item of scored) {
    const key = item.sha256
      ? `${item.name.toLowerCase()}::${item.sha256}`
      : `${item.name.toLowerCase()}::${item.description.slice(0, 120).toLowerCase()}`;
    if (seenExact.has(key)) continue;
    seenExact.add(key);
    const { sha256: _omit, ...publicItem } = item;
    deduped.push(publicItem);
    if (deduped.length >= limit) break;
  }

  return deduped;
}
