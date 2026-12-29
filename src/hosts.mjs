import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeSkillFile, parseSkillMarkdown, setDisableModelInvocation } from './frontmatter.mjs';
import { normPath, toPosix } from './paths.mjs';
import { inspectRouteRules } from './route.mjs';
import { scanSkillSources } from './scanner.mjs';
import { buildCatalogRows, loadCatalog, saveCatalog } from './search.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..');

export const TOML_START = '# AGENT_SKILL_SHELF_START';
export const TOML_END = '# AGENT_SKILL_SHELF_END';
export const MD_START = '<!-- AGENT_SKILL_SHELF_START -->';
export const MD_END = '<!-- AGENT_SKILL_SHELF_END -->';

export const DEFAULT_CODEX_BUDGET = 8000;
export const MAX_CODEX_BUDGET = 10000;
export const ANTIGRAVITY_EXTENSIONS_BUDGET = 20000;
export const ANTIGRAVITY_BUDGET_WARN_RATIO = 0.75;
export const ANTIGRAVITY_HOOK_KEY = 'agent-skill-shelf-router';

const MANAGED_ROUTE_CMD_RE = /skill-shelf\.mjs["']?\s+route\s+--host\s+(codex|claude|antigravity)\b/i;

/**
 * Build the self-contained hook command invoking the shelf runtime router.
 * Always passes --shelf-home so custom shelf locations work regardless of hook env vars.
 * @param {object} env
 * @param {'codex'|'claude'|'antigravity'} host
 * @returns {string}
 */
export function buildRouteHookCommand(env, host) {
  return `node "${toPosix(env.runtimeCliPath)}" route --host ${host} --shelf-home "${toPosix(env.shelfHome)}"`;
}

/**
 * Detect whether a hook command string is managed by agent-skill-shelf.
 * @param {unknown} command
 * @param {string} [host]
 * @returns {boolean}
 */
export function isManagedRouteHookCommand(command, host = null) {
  if (typeof command !== 'string') return false;
  const m = command.match(MANAGED_ROUTE_CMD_RE);
  if (!m) return false;
  return !host || m[1].toLowerCase() === host.toLowerCase();
}

function readJsonObject(filePath, label) {
  if (!fs.existsSync(filePath)) return { existed: false, data: {} };
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  if (!raw.trim()) return { existed: true, data: {} };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Refusing to modify invalid JSON in ${label} (${filePath}): ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object in ${label} (${filePath}).`);
  }
  return { existed: true, data: parsed };
}

function stripManagedUserPromptSubmit(rootObj, host) {
  if (!rootObj.hooks || typeof rootObj.hooks !== 'object' || Array.isArray(rootObj.hooks)) {
    return { removedCount: 0 };
  }
  const groups = rootObj.hooks.UserPromptSubmit;
  if (!Array.isArray(groups)) return { removedCount: 0 };

  let removedCount = 0;
  const nextGroups = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) {
      nextGroups.push(group);
      continue;
    }
    const keptHandlers = [];
    let groupRemoved = 0;
    for (const h of group.hooks) {
      if (h && typeof h === 'object' && isManagedRouteHookCommand(h.command, host)) {
        groupRemoved += 1;
        removedCount += 1;
      } else {
        keptHandlers.push(h);
      }
    }
    if (groupRemoved > 0 && keptHandlers.length === 0) {
      continue;
    }
    nextGroups.push(groupRemoved > 0 ? { ...group, hooks: keptHandlers } : group);
  }

  if (removedCount > 0) {
    if (nextGroups.length === 0) {
      delete rootObj.hooks.UserPromptSubmit;
      if (Object.keys(rootObj.hooks).length === 0) {
        delete rootObj.hooks;
      }
    } else {
      rootObj.hooks.UserPromptSubmit = nextGroups;
    }
  }
  return { removedCount };
}

function upsertUserPromptSubmitHook(filePath, host, handler, options = {}) {
  const { existed, data } = readJsonObject(filePath, `${host} hooks`);
  const next = structuredClone(data);
  stripManagedUserPromptSubmit(next, host);
  if (!next.hooks || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) {
    next.hooks = {};
  }
  if (!Array.isArray(next.hooks.UserPromptSubmit)) {
    next.hooks.UserPromptSubmit = [];
  }
  next.hooks.UserPromptSubmit.push({
    matcher: '',
    hooks: [handler],
  });

  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  const prevRaw = existed ? fs.readFileSync(filePath, 'utf8') : null;
  const changed = prevRaw !== serialized;

  if (!options.dryRun && changed) {
    if (options.backupDir && existed) {
      backupFile(filePath, options.backupDir, options.userHome);
    }
    atomicWriteFile(filePath, serialized);
  }

  return {
    changed,
    created: !existed,
    filePath,
  };
}

function removeUserPromptSubmitHook(filePath, host, options = {}) {
  if (!fs.existsSync(filePath)) return { changed: false, deleted: false, filePath };
  const { data } = readJsonObject(filePath, `${host} hooks`);
  const next = structuredClone(data);
  const { removedCount } = stripManagedUserPromptSubmit(next, host);
  if (removedCount === 0) return { changed: false, deleted: false, filePath };

  const createdSet = new Set((options.createdHookFiles || []).map(p => normPath(p)));
  const shouldDelete = Object.keys(next).length === 0 && createdSet.has(normPath(filePath));

  if (!options.dryRun) {
    if (shouldDelete) {
      fs.rmSync(filePath, { force: true });
    } else {
      atomicWriteFile(filePath, `${JSON.stringify(next, null, 2)}\n`);
    }
  }
  return { changed: true, deleted: shouldDelete, filePath };
}

function findManagedUserPromptSubmitCommands(filePath, host) {
  if (!fs.existsSync(filePath)) return { exists: false, validJson: true, commands: [] };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    return { exists: true, validJson: false, error: err.message, commands: [] };
  }
  const groups = parsed?.hooks?.UserPromptSubmit;
  if (!Array.isArray(groups)) return { exists: true, validJson: true, commands: [] };
  const commands = [];
  for (const group of groups) {
    if (!Array.isArray(group?.hooks)) continue;
    for (const h of group.hooks) {
      if (isManagedRouteHookCommand(h?.command, host)) {
        commands.push(h.command);
      }
    }
  }
  return { exists: true, validJson: true, commands };
}

function findManagedAntigravityCommands(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, validJson: true, commands: [] };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    return { exists: true, validJson: false, error: err.message, commands: [] };
  }
  const handlers = parsed?.[ANTIGRAVITY_HOOK_KEY]?.PreInvocation;
  if (!Array.isArray(handlers)) return { exists: true, validJson: true, commands: [] };
  const commands = handlers
    .filter(h => isManagedRouteHookCommand(h?.command, 'antigravity'))
    .map(h => h.command);
  return { exists: true, validJson: true, commands };
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Atomically write UTF-8 text to disk (temp file + rename with Windows fallback).
 * Skips writing if file already has identical content.
 * @param {string} filePath
 * @param {string} content
 * @returns {boolean} Whether file content changed
 */
export function atomicWriteFile(filePath, content) {
  if (fs.existsSync(filePath)) {
    const prev = fs.readFileSync(filePath, 'utf8');
    if (prev === content) return false;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.copyFileSync(tmpPath, filePath);
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
  }
  return true;
}

/**
 * Validate Codex skills.max_context_tokens budget (official explicit cap is 10,000).
 * @param {number | string | undefined | null} value
 * @param {number} [fallback=DEFAULT_CODEX_BUDGET]
 * @returns {number}
 */
export function resolveCodexBudget(value, fallback = DEFAULT_CODEX_BUDGET) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_CODEX_BUDGET) {
    throw new Error(
      `Invalid Codex max_context_tokens "${value}". Must be between 1 and ${MAX_CODEX_BUDGET} (official cap).`
    );
  }
  return Math.floor(n);
}

/**
 * Remove a managed marker block (and its surrounding separator newline) from text.
 * @param {string} content
 * @param {string} startMarker
 * @param {string} endMarker
 * @returns {string}
 */
export function removeManagedBlock(content, startMarker, endMarker) {
  if (!content) return '';
  const escStart = escapeRegex(startMarker);
  const escEnd = escapeRegex(endMarker);
  const re = new RegExp(`(?:\\r?\\n)?${escStart}[\\s\\S]*?${escEnd}(?:\\r?\\n)?`, 'g');
  return content.replace(re, '');
}

/**
 * Idempotently insert or replace a managed marker block inside a config or rule file.
 * @param {string} content
 * @param {string} startMarker
 * @param {string} endMarker
 * @param {string} blockBody
 * @returns {string}
 */
export function upsertManagedBlock(content, startMarker, endMarker, blockBody) {
  const base = removeManagedBlock(content || '', startMarker, endMarker);
  const block = `${startMarker}\n${blockBody.trimEnd()}\n${endMarker}`;
  if (!base.trim()) {
    return `${block}\n`;
  }
  if (base.endsWith('\n')) {
    return `${base}\n${block}\n`;
  }
  return `${base}\n\n${block}\n`;
}

/**
 * Copy a host file into a timestamped backup directory before mutating it.
 * @param {string} filePath
 * @param {string} backupDir
 * @param {string} userHome
 * @returns {string | null}
 */
export function backupFile(filePath, backupDir, userHome) {
  if (!fs.existsSync(filePath)) return null;
  const rel = path.relative(userHome, filePath).replace(/^(\.\.[\\/])+/, '').replace(/:/g, '');
  const destPath = path.join(backupDir, rel || path.basename(filePath));
  if (fs.existsSync(destPath)) return destPath;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(filePath, destPath);
  return destPath;
}

/**
 * Load routing-rule template and substitute the resolved runtime CLI command.
 * @param {object} env
 * @returns {string}
 */
export function renderRoutingRule(env) {
  const templatePath = path.join(REPO_ROOT, 'templates', 'routing-rule.md');
  const template = fs.readFileSync(templatePath, 'utf8');
  const cliCmd = `node "${toPosix(env.runtimeCliPath)}"`;
  return template.replace(/\{\{CLI_CMD\}\}/g, cliCmd).trimEnd();
}

/**
 * Copy the CLI runtime into <shelfHome>/runtime so host rules stay self-contained.
 * @param {string} shelfHome
 */
export function installRuntime(shelfHome) {
  const runtimeDir = path.join(shelfHome, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });

  for (const sub of ['bin', 'src', 'templates']) {
    const src = path.join(REPO_ROOT, sub);
    const dst = path.join(runtimeDir, sub);
    fs.rmSync(dst, { recursive: true, force: true });
    fs.cpSync(src, dst, { recursive: true });
  }
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(runtimeDir, 'package.json'));
}

/**
 * Read <shelfHome>/config.json if it exists.
 * @param {object} env
 * @returns {object | null}
 */
export function loadShelfConfig(env) {
  if (!fs.existsSync(env.configPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(env.configPath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Save <shelfHome>/config.json atomically.
 * @param {object} env
 * @param {object} config
 */
export function saveShelfConfig(env, config) {
  fs.mkdirSync(env.shelfHome, { recursive: true });
  atomicWriteFile(env.configPath, `${JSON.stringify(config, null, 2)}\n`);
}

function copySkillDirectory(srcDir, destDir) {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.cpSync(srcDir, destDir, {
    recursive: true,
    dereference: true,
    filter: p => {
      const base = path.basename(p);
      return base !== '.git' && base !== 'node_modules';
    },
  });
}

function isUnderManagedCodexRoots(filePath, env) {
  const target = normPath(filePath);
  const managedRoots = [env.codexSkills, env.agentsSkills]
    .filter(Boolean)
    .map(d => normPath(d).replace(/\/+$/, '') + '/');
  return managedRoots.some(prefix => target.startsWith(prefix));
}

function stripStrayManagedSkillsConfig(tomlContent, env) {
  const lines = tomlContent.replace(/\r\n/g, '\n').split('\n');
  const kept = [];
  let strippedCount = 0;
  let i = 0;

  while (i < lines.length) {
    if (/^\s*\[\[skills\.config\]\]\s*$/.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && !/^\s*\[/.test(lines[j])) {
        j++;
      }
      const block = lines.slice(i, j).join('\n');
      const pm = block.match(/^\s*path\s*=\s*(?:"([^"]+)"|'([^']+)')/m);
      const rawPath = pm ? (pm[1] ?? pm[2]) : null;
      if (rawPath && isUnderManagedCodexRoots(rawPath, env)) {
        strippedCount += 1;
        i = j;
        continue;
      }
      kept.push(...lines.slice(i, j));
      i = j;
      continue;
    }
    kept.push(lines[i]);
    i++;
  }

  return {
    content: kept.join('\n').replace(/\n{3,}/g, '\n\n'),
    strippedCount,
  };
}

function updateSkillsBudgetInPlace(tomlContent, targetBudget) {
  const skillsSectionRe = /(^|\n)\[skills\][ \t]*\n([\s\S]*?)(?=\n\[|$)/;
  if (!skillsSectionRe.test(tomlContent)) {
    return { found: false, content: tomlContent };
  }
  const updated = tomlContent.replace(skillsSectionRe, (full, prefix, body) => {
    if (/^\s*max_context_tokens\s*=\s*\d+/m.test(body)) {
      return `${prefix}[skills]\n${body.replace(
        /^(\s*max_context_tokens\s*=\s*)\d+/m,
        `$1${targetBudget}`
      )}`;
    }
    return `${prefix}[skills]\nmax_context_tokens = ${targetBudget}\n${body.replace(/^\n+/, '')}`;
  });
  return { found: true, content: updated };
}

/**
 * Apply Core + Shelf settings to Codex (config.toml + AGENTS.md).
 * Resilient against Codex UI rewriting config.toml (comment stripping or single-quoted stray rules),
 * manages [skills].max_context_tokens cleanly without duplicate [skills] headers.
 * @param {object} env
 * @param {object} scanResult
 * @param {Set<string>} coreSet
 * @param {object} [options]
 * @returns {object}
 */
export function applyCodex(env, scanResult, coreSet, options = {}) {
  const hiddenEntries = scanResult.entries.filter(entry => {
    if (entry.source !== 'codex' && entry.source !== 'agents') return false;
    if (!coreSet.has(entry.name)) return true;
    const owner = scanResult.unique.get(entry.name);
    return Boolean(owner && owner.normPath !== entry.normPath);
  });

  hiddenEntries.sort((a, b) => a.normPath.localeCompare(b.normPath));
  const targetBudget = resolveCodexBudget(options.codexBudget, DEFAULT_CODEX_BUDGET);

  const existingToml = fs.existsSync(env.codexConfigPath)
    ? fs.readFileSync(env.codexConfigPath, 'utf8')
    : '';

  // Remove existing managed block AND any stray unmanaged [[skills.config]] for managed roots
  const withoutManaged = removeManagedBlock(existingToml, TOML_START, TOML_END);
  const { content: cleanedBase, strippedCount } = stripStrayManagedSkillsConfig(withoutManaged, env);

  // If user already had a [skills] section outside our managed block, update its budget in place;
  // otherwise emit [skills] inside our managed block so `restore` returns config.toml verbatim.
  const inPlace = updateSkillsBudgetInPlace(cleanedBase, targetBudget);
  const normalizedBase = inPlace.content.trim()
    ? `${inPlace.content.replace(/\r\n/g, '\n').replace(/\n+$/, '')}\n`
    : '';
  const tomlLines = [
    '# Managed by agent-skill-shelf. Run `skill-shelf restore` to remove safely.',
  ];
  if (!inPlace.found) {
    tomlLines.push('[skills]');
    tomlLines.push(`max_context_tokens = ${targetBudget}`);
    tomlLines.push('');
  }
  for (const entry of hiddenEntries) {
    tomlLines.push('[[skills.config]]');
    tomlLines.push(`path = "${toPosix(entry.path)}"`);
    tomlLines.push('enabled = false');
    tomlLines.push('');
  }
  const tomlBlockBody = tomlLines.join('\n').trimEnd();
  const nextToml = upsertManagedBlock(normalizedBase, TOML_START, TOML_END, tomlBlockBody);

  const skipAgentsMd = Boolean(options.skipAgentsMd);
  const existingAgentsMd = fs.existsSync(env.codexAgentsMdPath)
    ? fs.readFileSync(env.codexAgentsMdPath, 'utf8')
    : '';
  const nextAgentsMd = skipAgentsMd
    ? existingAgentsMd
    : upsertManagedBlock(existingAgentsMd, MD_START, MD_END, renderRoutingRule(env));

  let configChanged = nextToml !== existingToml;
  let agentsMdChanged = !skipAgentsMd && nextAgentsMd !== existingAgentsMd;

  if (!options.dryRun) {
    fs.mkdirSync(env.codexHome, { recursive: true });
    if (options.backupDir) {
      if (configChanged) backupFile(env.codexConfigPath, options.backupDir, env.userHome);
      if (agentsMdChanged) backupFile(env.codexAgentsMdPath, options.backupDir, env.userHome);
    }
    if (configChanged) {
      atomicWriteFile(env.codexConfigPath, nextToml);
    }
    if (agentsMdChanged) {
      atomicWriteFile(env.codexAgentsMdPath, nextAgentsMd);
    }
  }

  let hookResult = { changed: false, created: false, filePath: env.codexHooksPath };
  if (!options.skipHooks) {
    if (options.installHooks) {
      hookResult = upsertUserPromptSubmitHook(
        env.codexHooksPath,
        'codex',
        {
          type: 'command',
          command: buildRouteHookCommand(env, 'codex'),
          timeout: 5,
          statusMessage: 'Checking local on-demand skills',
          additionalContextLimit: 1000,
        },
        { dryRun: options.dryRun, backupDir: options.backupDir, userHome: env.userHome }
      );
    } else if (options.removeHooks) {
      const removed = removeUserPromptSubmitHook(env.codexHooksPath, 'codex', {
        dryRun: options.dryRun,
        createdHookFiles: options.createdHookFiles,
      });
      hookResult = { changed: removed.changed, created: false, deleted: removed.deleted, filePath: env.codexHooksPath };
    }
  }

  return {
    host: 'codex',
    hiddenEntriesCount: hiddenEntries.length,
    codexBudget: targetBudget,
    strippedStrayRules: strippedCount,
    configChanged,
    agentsMdChanged,
    hooksChanged: hookResult.changed,
    createdHookFile: hookResult.created ? toPosix(env.codexHooksPath) : null,
    configPath: env.codexConfigPath,
    agentsMdPath: env.codexAgentsMdPath,
    hooksPath: env.codexHooksPath,
  };
}

/**
 * Restore Codex config.toml, AGENTS.md, and managed hooks.json entry by stripping managed blocks only.
 * @param {object} env
 * @param {object} [options]
 * @returns {object}
 */
export function restoreCodex(env, options = {}) {
  const changed = [];
  for (const [filePath, start, end] of [
    [env.codexConfigPath, TOML_START, TOML_END],
    [env.codexAgentsMdPath, MD_START, MD_END],
  ]) {
    if (!fs.existsSync(filePath)) continue;
    const prev = fs.readFileSync(filePath, 'utf8');
    const next = removeManagedBlock(prev, start, end);
    if (next !== prev) {
      changed.push(filePath);
      if (!options.dryRun) {
        atomicWriteFile(filePath, next);
      }
    }
  }
  const hookRes = removeUserPromptSubmitHook(env.codexHooksPath, 'codex', {
    dryRun: options.dryRun,
    createdHookFiles: options.createdHookFiles,
  });
  if (hookRes.changed) {
    changed.push(env.codexHooksPath);
  }
  return { host: 'codex', modifiedFiles: changed, deletedHookFile: hookRes.deleted ? env.codexHooksPath : null };
}

function acquireSyncLock(lockPath) {
  const now = Date.now();
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    if (fs.existsSync(lockPath)) {
      if (now - fs.statSync(lockPath).mtimeMs > 30000) {
        try { fs.rmSync(lockPath, { force: true }); } catch {}
      }
    }
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    fs.closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

function releaseSyncLock(lockPath) {
  try { fs.rmSync(lockPath, { force: true }); } catch {}
}

function appendSyncLog(logPath, lines) {
  if (!lines.length) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > 512 * 1024) {
      const prev = `${logPath}.prev`;
      try { fs.rmSync(prev, { force: true }); } catch {}
      fs.renameSync(logPath, prev);
    }
    fs.appendFileSync(logPath, `${lines.join('\n')}\n`, 'utf8');
  } catch {
    // Non-fatal logging failure
  }
}

/**
 * Incrementally sync newly installed local skills into catalog.jsonl (defaulting to shelf)
 * and Codex config.toml without overwriting existing Core selections or custom tags.
 * @param {object} env
 * @param {object} [options]
 * @returns {object}
 */
export function syncShelfIncremental(env, options = {}) {
  const cfg = loadShelfConfig(env);
  if (!cfg) {
    return {
      ok: false,
      initialized: false,
      skipped: true,
      reason: 'not_initialized',
      newlyAdded: [],
      newlyAddedPaths: new Set(),
      catalogChanged: false,
      configChanged: false,
    };
  }

  const dryRun = Boolean(options.dryRun);
  if (!dryRun && !acquireSyncLock(env.syncLockPath)) {
    return {
      ok: true,
      initialized: true,
      skipped: true,
      reason: 'locked',
      newlyAdded: [],
      newlyAddedPaths: new Set(),
      catalogChanged: false,
      configChanged: false,
    };
  }

  try {
    const nowIso = new Date().toISOString();
    const scan = scanSkillSources(env);
    const existingCatalog = loadCatalog(env.shelfHome);
    const existingByPath = new Map(
      existingCatalog.filter(r => r?.path).map(r => [normPath(r.path), r])
    );

    const coreSet = new Set(cfg.coreSkills || []);
    const diskByPath = new Map(scan.entries.map(e => [e.normPath, e]));

    const stalePaths = [];
    for (const [key, prev] of existingByPath.entries()) {
      if (!diskByPath.has(key)) {
        stalePaths.push(prev.path);
      }
    }

    const nextRows = buildCatalogRows(scan, coreSet, existingCatalog, {
      nowIso,
      origin: 'auto-sync',
      managedHiddenPaths: Array.isArray(cfg.antigravityHiddenAgentsPaths)
        ? cfg.antigravityHiddenAgentsPaths
        : [],
    });

    const newlyAdded = nextRows.filter(r => !existingByPath.has(normPath(r.path)));
    const newlyAddedPaths = new Set(newlyAdded.map(r => normPath(r.path)));

    const targetBudget = resolveCodexBudget(
      options.codexBudget !== undefined ? options.codexBudget : cfg.codexBudget,
      DEFAULT_CODEX_BUDGET
    );

    let codexResult = null;
    if ((cfg.hosts || []).includes('codex')) {
      codexResult = applyCodex(env, scan, coreSet, {
        dryRun,
        codexBudget: targetBudget,
        skipAgentsMd: true,
        skipHooks: true,
      });
    }

    let antigravityHiddenResult = null;
    let nextAntigravityHiddenPaths = Array.isArray(cfg.antigravityHiddenAgentsPaths)
      ? cfg.antigravityHiddenAgentsPaths
      : [];
    if ((cfg.hosts || []).includes('antigravity') && cfg.antigravityHideAgents) {
      antigravityHiddenResult = syncAntigravityHiddenAgents(
        scan,
        coreSet,
        nextAntigravityHiddenPaths,
        { dryRun }
      );
      nextAntigravityHiddenPaths = antigravityHiddenResult.managedHiddenPaths;
    }

    // Detect any frontmatter/state drift left after sync (e.g., upstream-hidden Core skills).
    const hiddenDrift = [];
    for (const entry of scan.entries) {
      const owner = scan.unique.get(entry.name);
      const isCanonicalCore = coreSet.has(entry.name) && owner && owner.normPath === entry.normPath;
      if (isCanonicalCore && entry.disabledByFrontmatter) {
        hiddenDrift.push({ name: entry.name, path: entry.path, reason: 'core_but_hidden' });
      } else if (
        cfg.antigravityHideAgents &&
        (cfg.hosts || []).includes('antigravity') &&
        entry.source === 'agents' &&
        !coreSet.has(entry.name) &&
        entry.hasFrontmatter &&
        !entry.disabledByFrontmatter &&
        !(antigravityHiddenResult?.hiddenNow || []).includes(entry.name)
      ) {
        hiddenDrift.push({ name: entry.name, path: entry.path, reason: 'shelf_but_visible' });
      }
    }

    // Refresh catalog hidden/upstreamHidden flags if antigravity hidden paths changed.
    const managedSetAfter = new Set(nextAntigravityHiddenPaths.map(p => normPath(p)));
    const hiddenNowSet = new Set(antigravityHiddenResult?.hiddenNow || []);
    const unhiddenNowSet = new Set(antigravityHiddenResult?.unhiddenNow || []);
    const finalizedRows = nextRows.map(r => {
      const norm = normPath(r.path);
      const disk = diskByPath.get(norm);
      if (!disk) return r;
      let hidden = Boolean(disk.disabledByFrontmatter);
      if (disk.source === 'agents' && hiddenNowSet.has(disk.name)) hidden = true;
      if (disk.source === 'agents' && unhiddenNowSet.has(disk.name)) hidden = false;
      const nextRow = { ...r, hidden };
      if (hidden && !managedSetAfter.has(norm)) nextRow.upstreamHidden = true;
      else delete nextRow.upstreamHidden;
      return nextRow;
    });

    const prevCatalogText = fs.existsSync(env.catalogPath)
      ? fs.readFileSync(env.catalogPath, 'utf8').replace(/\r\n/g, '\n')
      : '';
    const nextCatalogText =
      finalizedRows.map(r => JSON.stringify(r)).join('\n') + (finalizedRows.length ? '\n' : '');
    const catalogChanged = nextCatalogText !== prevCatalogText;

    if (!dryRun && catalogChanged) {
      saveCatalog(env.shelfHome, finalizedRows);
    }

    const budgetChanged = options.codexBudget !== undefined && targetBudget !== cfg.codexBudget;
    const hiddenPathsChanged =
      Boolean(antigravityHiddenResult) &&
      JSON.stringify([...nextAntigravityHiddenPaths].sort()) !==
        JSON.stringify([...(cfg.antigravityHiddenAgentsPaths || [])].sort());
    if (!dryRun && (budgetChanged || hiddenPathsChanged)) {
      saveShelfConfig(env, {
        ...cfg,
        codexBudget: targetBudget,
        antigravityHiddenAgentsPaths: nextAntigravityHiddenPaths,
        updatedAt: nowIso,
      });
    }

    const configChanged = Boolean(
      codexResult?.configChanged || antigravityHiddenResult?.changedCount > 0 || hiddenPathsChanged
    );
    const issues = [...scan.scanErrors, ...scan.issueSkills.map(i => ({ type: 'frontmatter_issue', path: i.path, detail: i.issues.join(',') }))];

    if (!dryRun && (newlyAdded.length || stalePaths.length || issues.length || hiddenDrift.length || catalogChanged || configChanged)) {
      const logLines = [
        `[${nowIso}] sync: total=${finalizedRows.length} core=${finalizedRows.filter(r => r.tier === 'core').length} shelf=${finalizedRows.filter(r => r.tier !== 'core').length} added=${newlyAdded.length} stale=${stalePaths.length} issues=${issues.length} hiddenDrift=${hiddenDrift.length} catalogChanged=${catalogChanged} configChanged=${configChanged}`,
      ];
      for (const a of newlyAdded) {
        logLines.push(`  + [${a.tier}] ${a.name} -> ${a.path}`);
      }
      for (const s of stalePaths) {
        logLines.push(`  ! [stale] ${s}`);
      }
      for (const hd of hiddenDrift) {
        logLines.push(`  ! [hidden-drift:${hd.reason}] ${hd.name} -> ${hd.path}`);
      }
      for (const iss of issues) {
        logLines.push(`  ! [${iss.type}] ${iss.path} (${iss.detail})`);
      }
      appendSyncLog(env.syncLogPath, logLines);
    }

    return {
      ok: true,
      initialized: true,
      dryRun,
      skipped: false,
      totalCatalog: finalizedRows.length,
      coreCount: finalizedRows.filter(r => r.tier === 'core').length,
      shelfCount: finalizedRows.filter(r => r.tier !== 'core').length,
      newlyAdded,
      newlyAddedPaths,
      stalePaths,
      issues,
      hiddenDrift,
      upstreamHiddenCoreConflicts: antigravityHiddenResult?.upstreamHiddenCoreConflicts || [],
      codexBudget: targetBudget,
      catalogChanged,
      configChanged,
    };
  } finally {
    if (!dryRun) {
      releaseSyncLock(env.syncLockPath);
    }
  }
}

/**
 * Read ~/.gemini/config/config.json and return the set of plugin names explicitly disabled (`enabled: false`).
 * @param {object} env
 * @returns {Set<string>}
 */
export function loadDisabledAntigravityPlugins(env) {
  const disabled = new Set();
  const cfgPath = env.antigravityConfigPath || path.join(env.geminiConfigHome, 'config.json');
  if (!fs.existsSync(cfgPath)) return disabled;
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const plugins = raw?.plugins;
    if (plugins && typeof plugins === 'object') {
      for (const [name, meta] of Object.entries(plugins)) {
        if (meta && meta.enabled === false) {
          disabled.add(name);
        }
      }
    }
  } catch {
    // Ignore malformed config.json
  }
  return disabled;
}

function collectOtherAntigravityPluginSkills(env) {
  const occupied = new Set();
  if (!fs.existsSync(env.antigravityPluginsDir)) return occupied;
  const disabledPlugins = loadDisabledAntigravityPlugins(env);
  for (const pluginEnt of fs.readdirSync(env.antigravityPluginsDir, { withFileTypes: true })) {
    if (!pluginEnt.isDirectory() || pluginEnt.name === 'skill-shelf') continue;
    if (disabledPlugins.has(pluginEnt.name)) continue;
    const skillsDir = path.join(env.antigravityPluginsDir, pluginEnt.name, 'skills');
    if (!fs.existsSync(skillsDir)) continue;
    for (const skEnt of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (skEnt.isDirectory() && !skEnt.name.startsWith('.')) {
        occupied.add(skEnt.name);
      }
    }
  }
  return occupied;
}

/**
 * Audit Antigravity 2.0's upfront skill catalog budget (20,000-token extensions cap shared with MCP/subagents).
 * Scans active (non-disabled) skills in ~/.agents/skills and all enabled Antigravity plugins.
 * @param {object} env
 * @param {object} [scanResult]
 * @returns {object}
 */
export function auditAntigravityBudget(env, scanResult = null) {
  const scan = scanResult || scanSkillSources(env);
  const disabledPlugins = loadDisabledAntigravityPlugins(env);
  const activeSkills = [];
  const activeAgentsNames = new Set();
  const activePluginNames = new Set();

  for (const entry of scan.entries) {
    if (entry.source !== 'agents') continue;
    if (entry.disabledByFrontmatter) continue;
    activeAgentsNames.add(entry.name);
    activeSkills.push({
      name: entry.name,
      source: 'agents',
      path: entry.path,
      catalogChars: entry.catalogChars,
    });
  }

  let enabledPluginsCount = 0;
  let activePluginSkillsCount = 0;
  if (fs.existsSync(env.antigravityPluginsDir)) {
    for (const pluginEnt of fs.readdirSync(env.antigravityPluginsDir, { withFileTypes: true })) {
      if (!pluginEnt.isDirectory()) continue;
      if (disabledPlugins.has(pluginEnt.name)) continue;
      enabledPluginsCount += 1;
      const skillsDir = path.join(env.antigravityPluginsDir, pluginEnt.name, 'skills');
      if (!fs.existsSync(skillsDir)) continue;
      for (const skEnt of fs.readdirSync(skillsDir, { withFileTypes: true })) {
        if (!skEnt.isDirectory() || skEnt.name.startsWith('.')) continue;
        const mdPath = path.join(skillsDir, skEnt.name, 'SKILL.md');
        if (!fs.existsSync(mdPath)) continue;
        try {
          const parsed = parseSkillMarkdown(fs.readFileSync(mdPath, 'utf8'), skEnt.name);
          if (parsed.disabledByFrontmatter) continue;
          activePluginSkillsCount += 1;
          activePluginNames.add(skEnt.name);
          activeSkills.push({
            name: skEnt.name,
            source: `plugin:${pluginEnt.name}`,
            path: toPosix(mdPath),
            catalogChars: skEnt.name.length + parsed.description.length + 12,
          });
        } catch {
          // Ignore unreadable plugin SKILL.md
        }
      }
    }
  }

  const crossSourceCollisions = [...activeAgentsNames]
    .filter(name => activePluginNames.has(name))
    .sort();
  const totalCatalogChars = activeSkills.reduce((sum, s) => sum + s.catalogChars, 0);
  const estimatedTokens = Math.ceil(totalCatalogChars / 4);
  const budgetUsagePercent = Math.round((estimatedTokens / ANTIGRAVITY_EXTENSIONS_BUDGET) * 100);
  const topHeavySkills = [...activeSkills]
    .sort((a, b) => b.catalogChars - a.catalogChars)
    .slice(0, 10)
    .map(s => ({ name: s.name, source: s.source, catalogChars: s.catalogChars }));

  return {
    budgetTokens: ANTIGRAVITY_EXTENSIONS_BUDGET,
    activeAgentsSkillsCount: activeAgentsNames.size,
    activePluginSkillsCount,
    totalActiveSkillsCount: activeSkills.length,
    enabledPluginsCount,
    disabledPluginsSkippedCount: disabledPlugins.size,
    totalCatalogChars,
    estimatedTokens,
    budgetUsagePercent,
    overWarningThreshold: estimatedTokens >= ANTIGRAVITY_EXTENSIONS_BUDGET * ANTIGRAVITY_BUDGET_WARN_RATIO,
    overBudget: estimatedTokens >= ANTIGRAVITY_EXTENSIONS_BUDGET,
    crossSourceCollisions,
    topHeavySkills,
  };
}

function syncAntigravityHiddenAgents(scanResult, coreSet, prevManagedHiddenPaths = [], options = {}) {
  const prevNormSet = new Set(prevManagedHiddenPaths.map(p => normPath(p)));
  const nextManagedMap = new Map();
  const hiddenNow = [];
  const unhiddenNow = [];
  const skippedNoFrontmatter = [];
  const upstreamHiddenCoreConflicts = [];
  let preservedUpstreamHiddenCount = 0;

  for (const entry of scanResult.entries) {
    if (entry.source !== 'agents') continue;
    const key = entry.normPath;
    const wasManaged = prevNormSet.has(key);
    const isCore = coreSet.has(entry.name);

    if (!isCore) {
      // Upstream user-only skill already had disable-model-invocation: true before we touched it.
      if (entry.disabledByFrontmatter && !wasManaged) {
        preservedUpstreamHiddenCount += 1;
        continue;
      }
      if (!entry.hasFrontmatter) {
        skippedNoFrontmatter.push(entry.name);
        continue;
      }
      const res = setDisableModelInvocation(entry.path, true, { dryRun: options.dryRun });
      if (res.changed) hiddenNow.push(entry.name);
      if (!res.skipped) {
        nextManagedMap.set(key, entry.path);
      }
    } else if (wasManaged) {
      const res = setDisableModelInvocation(entry.path, false, { dryRun: options.dryRun });
      if (res.changed) unhiddenNow.push(entry.name);
    } else if (entry.disabledByFrontmatter) {
      // Never silently strip an upstream author's disable-model-invocation flag; report the conflict.
      upstreamHiddenCoreConflicts.push(entry.name);
    }
  }

  // Keep tracking any previously managed path that still exists on disk and wasn't explicitly unhidden
  const diskKeys = new Set(scanResult.entries.filter(e => e.source === 'agents').map(e => e.normPath));
  for (const prevPath of prevManagedHiddenPaths) {
    const key = normPath(prevPath);
    if (!diskKeys.has(key) && fs.existsSync(prevPath)) {
      nextManagedMap.set(key, prevPath);
    }
  }

  const managedHiddenPaths = [...nextManagedMap.values()].sort();
  return {
    managedHiddenPaths,
    hiddenNow,
    unhiddenNow,
    skippedNoFrontmatter,
    upstreamHiddenCoreConflicts,
    preservedUpstreamHiddenCount,
    changedCount: hiddenNow.length + unhiddenNow.length,
  };
}

function buildManagerSkillMarkdown(env) {
  const cliCmd = `node "${toPosix(env.runtimeCliPath)}"`;
  return [
    '---',
    'name: skill-shelf-manager',
    'description: Search on-demand local skills across Codex, Claude Code, and .agents repositories, incrementally sync newly installed skills, or promote and demote skills between Core and the On-Demand Shelf.',
    '---',
    '',
    '# Agent Skill Shelf Manager',
    '',
    'Use the local CLI runtime to query non-core skills, sync newly installed skills into the shelf, or adjust the active Core tier without editing original skill directories:',
    '',
    '```bash',
    `# Search all local and newly added skills (auto-syncs new skills into shelf)`,
    `${cliCmd} find "<keywords>"`,
    '',
    `# Incrementally sync newly installed skills into catalog and Codex config`,
    `${cliCmd} sync`,
    '',
    `# List core and shelf inventory`,
    `${cliCmd} list`,
    '',
    `# Promote a skill into active Core across configured hosts`,
    `${cliCmd} enable <skill-name>`,
    '',
    `# Demote a skill back to the On-Demand Shelf`,
    `${cliCmd} disable <skill-name>`,
    '```',
    '',
  ].join('\n');
}

/**
 * Apply Core + Shelf settings to Antigravity via an isolated reversible plugin.
 * @param {object} env
 * @param {object} scanResult
 * @param {Set<string>} coreSet
 * @param {object} [options]
 * @returns {object}
 */
function getPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    return pkg.version || '0.5.0';
  } catch {
    return '0.5.0';
  }
}

export function applyAntigravity(env, scanResult, coreSet, options = {}) {
  const occupiedSkills = collectOtherAntigravityPluginSkills(env);
  const pluginDir = env.antigravityPluginDir;
  const pluginSkillsDir = path.join(pluginDir, 'skills');

  const synced = [];
  const skippedCollisions = [];
  const normalized = [];

  for (const skillName of [...coreSet].sort()) {
    const entry = scanResult.unique.get(skillName);
    if (!entry) continue;
    if (occupiedSkills.has(skillName)) {
      skippedCollisions.push(skillName);
      continue;
    }
    synced.push(skillName);
  }

  let hiddenAgentsResult = {
    managedHiddenPaths: Array.isArray(options.antigravityHiddenAgentsPaths)
      ? options.antigravityHiddenAgentsPaths
      : [],
    hiddenNow: [],
    unhiddenNow: [],
    skippedNoFrontmatter: [],
    upstreamHiddenCoreConflicts: [],
    preservedUpstreamHiddenCount: 0,
    changedCount: 0,
  };
  // Update managed disable-model-invocation flags BEFORE copying Core skills into the
  // plugin directory so newly enabled skills never carry a stale hidden flag into Core.
  if (options.antigravityHideAgents) {
    hiddenAgentsResult = syncAntigravityHiddenAgents(
      scanResult,
      coreSet,
      hiddenAgentsResult.managedHiddenPaths,
      { dryRun: options.dryRun }
    );
  } else {
    const prevNormSet = new Set(hiddenAgentsResult.managedHiddenPaths.map(p => normPath(p)));
    for (const skillName of synced) {
      const entry = scanResult.unique.get(skillName);
      if (entry && entry.disabledByFrontmatter && !prevNormSet.has(entry.normPath)) {
        hiddenAgentsResult.upstreamHiddenCoreConflicts.push(skillName);
      }
    }
  }

  if (!options.dryRun) {
    fs.mkdirSync(path.join(pluginDir, 'rules'), { recursive: true });
    fs.mkdirSync(pluginSkillsDir, { recursive: true });

    const pluginJson = {
      name: 'skill-shelf',
      displayName: 'Agent Skill Shelf',
      version: getPackageVersion(),
      description: 'Tiered Core skills plus fast local routing and auto-sync for the On-Demand Skill Shelf.',
    };
    fs.writeFileSync(
      path.join(pluginDir, 'plugin.json'),
      `${JSON.stringify(pluginJson, null, 2)}\n`,
      'utf8'
    );

    const ruleContent = `---\ntrigger: always_on\n---\n\n${renderRoutingRule(env)}\n`;
    fs.writeFileSync(path.join(pluginDir, 'rules', 'skill-shelf.md'), ruleContent, 'utf8');

    const hooksJsonPath = env.antigravityHooksPath || path.join(pluginDir, 'hooks.json');
    if (options.installHooks) {
      const hooksDoc = {
        [ANTIGRAVITY_HOOK_KEY]: {
          PreInvocation: [
            {
              type: 'command',
              command: buildRouteHookCommand(env, 'antigravity'),
              timeout: 5,
            },
          ],
        },
      };
      atomicWriteFile(hooksJsonPath, `${JSON.stringify(hooksDoc, null, 2)}\n`);
    } else if (fs.existsSync(hooksJsonPath)) {
      fs.rmSync(hooksJsonPath, { force: true });
    }

    const managerDir = path.join(pluginSkillsDir, 'skill-shelf-manager');
    fs.mkdirSync(managerDir, { recursive: true });
    fs.writeFileSync(path.join(managerDir, 'SKILL.md'), buildManagerSkillMarkdown(env), 'utf8');

    const activeSet = new Set(synced);
    activeSet.add('skill-shelf-manager');

    for (const existing of fs.readdirSync(pluginSkillsDir, { withFileTypes: true })) {
      if (existing.isDirectory() && !activeSet.has(existing.name)) {
        fs.rmSync(path.join(pluginSkillsDir, existing.name), { recursive: true, force: true });
      }
    }

    for (const skillName of synced) {
      const entry = scanResult.unique.get(skillName);
      const destSkillDir = path.join(pluginSkillsDir, skillName);
      copySkillDirectory(entry.dir, destSkillDir);
      const norm = normalizeSkillFile(destSkillDir, skillName);
      if (norm.modified) {
        normalized.push({ name: skillName, reason: norm.reason });
      }
    }
  }

  return {
    host: 'antigravity',
    pluginDir,
    syncedCount: synced.length,
    syncedSkills: synced,
    skippedCollisions,
    normalized,
    installHooks: Boolean(options.installHooks),
    hooksPath: env.antigravityHooksPath || path.join(pluginDir, 'hooks.json'),
    hideAgentsFrontmatter: Boolean(options.antigravityHideAgents),
    antigravityHiddenAgentsPaths: hiddenAgentsResult.managedHiddenPaths,
    hiddenAgentsNow: hiddenAgentsResult.hiddenNow,
    unhiddenAgentsNow: hiddenAgentsResult.unhiddenNow,
    upstreamHiddenCoreConflicts: hiddenAgentsResult.upstreamHiddenCoreConflicts,
    preservedUpstreamHiddenCount: hiddenAgentsResult.preservedUpstreamHiddenCount,
  };
}

/**
 * Remove the Antigravity skill-shelf plugin directory and revert any managed
 * `disable-model-invocation: true` flags written to ~/.agents/skills.
 * @param {object} env
 * @param {object} [options]
 * @returns {object}
 */
export function restoreAntigravity(env, options = {}) {
  const existed = fs.existsSync(env.antigravityPluginDir);
  if (existed && !options.dryRun) {
    fs.rmSync(env.antigravityPluginDir, { recursive: true, force: true });
  }
  const managedHiddenPaths = Array.isArray(options.antigravityHiddenAgentsPaths)
    ? options.antigravityHiddenAgentsPaths
    : [];
  const restoredAgentsFrontmatter = [];
  for (const mdPath of managedHiddenPaths) {
    const res = setDisableModelInvocation(mdPath, false, { dryRun: options.dryRun });
    if (res.changed) {
      restoredAgentsFrontmatter.push(mdPath);
    }
  }
  return {
    host: 'antigravity',
    removedPluginDir: existed ? env.antigravityPluginDir : null,
    restoredAgentsFrontmatter,
  };
}

/**
 * Apply On-Demand Shelf routing rule to Claude Code (CLAUDE.md) and prune stale managed copies.
 * Never modifies or deletes pre-existing user skills inside ~/.claude/skills/.
 * @param {object} env
 * @param {object} scanResult
 * @param {Set<string>} coreSet
 * @param {object} [options]
 * @returns {object}
 */
export function applyClaude(env, scanResult, coreSet, options = {}) {
  const mdBlockBody = renderRoutingRule(env);
  const existingClaudeMd = fs.existsSync(env.claudeMdPath)
    ? fs.readFileSync(env.claudeMdPath, 'utf8')
    : '';
  const nextClaudeMd = upsertManagedBlock(existingClaudeMd, MD_START, MD_END, mdBlockBody);

  const prevManaged = Array.isArray(options.claudeManagedCopies)
    ? options.claudeManagedCopies
    : [];
  const nextManaged = new Set();

  if (!options.dryRun) {
    fs.mkdirSync(env.claudeHome, { recursive: true });
    if (options.backupDir) {
      backupFile(env.claudeMdPath, options.backupDir, env.userHome);
    }
    atomicWriteFile(env.claudeMdPath, nextClaudeMd);

    for (const skillName of prevManaged) {
      const destSkillDir = path.join(env.claudeSkills, skillName);
      if (coreSet.has(skillName)) {
        const entry = scanResult.unique.get(skillName);
        if (entry && entry.dir !== destSkillDir) {
          copySkillDirectory(entry.dir, destSkillDir);
        }
        nextManaged.add(skillName);
      } else if (fs.existsSync(destSkillDir)) {
        fs.rmSync(destSkillDir, { recursive: true, force: true });
      }
    }

    if (options.promoteSkillToClaude) {
      const skillName = options.promoteSkillToClaude;
      const entry = scanResult.unique.get(skillName);
      const destSkillDir = path.join(env.claudeSkills, skillName);
      if (entry && entry.source !== 'claude' && !fs.existsSync(destSkillDir)) {
        fs.mkdirSync(env.claudeSkills, { recursive: true });
        copySkillDirectory(entry.dir, destSkillDir);
        nextManaged.add(skillName);
      }
    }
  } else {
    for (const s of prevManaged) {
      if (coreSet.has(s)) nextManaged.add(s);
    }
  }

  let hookResult = { changed: false, created: false, filePath: env.claudeSettingsPath };
  if (!options.skipHooks) {
    if (options.installHooks) {
      hookResult = upsertUserPromptSubmitHook(
        env.claudeSettingsPath,
        'claude',
        {
          type: 'command',
          command: buildRouteHookCommand(env, 'claude'),
          timeout: 5,
        },
        { dryRun: options.dryRun, backupDir: options.backupDir, userHome: env.userHome }
      );
    } else if (options.removeHooks) {
      const removed = removeUserPromptSubmitHook(env.claudeSettingsPath, 'claude', {
        dryRun: options.dryRun,
        createdHookFiles: options.createdHookFiles,
      });
      hookResult = { changed: removed.changed, created: false, deleted: removed.deleted, filePath: env.claudeSettingsPath };
    }
  }

  return {
    host: 'claude',
    claudeMdPath: env.claudeMdPath,
    settingsPath: env.claudeSettingsPath,
    hooksChanged: hookResult.changed,
    createdHookFile: hookResult.created ? toPosix(env.claudeSettingsPath) : null,
    claudeManagedCopies: [...nextManaged].sort(),
  };
}

/**
 * Restore Claude Code CLAUDE.md, managed settings.json hook entry, and ONLY copies created by skill-shelf enable.
 * @param {object} env
 * @param {Array<string>} managedCopies
 * @param {object} [options]
 * @returns {object}
 */
export function restoreClaude(env, managedCopies = [], options = {}) {
  const modifiedFiles = [];
  const removedCopies = [];

  if (fs.existsSync(env.claudeMdPath)) {
    const prev = fs.readFileSync(env.claudeMdPath, 'utf8');
    const next = removeManagedBlock(prev, MD_START, MD_END);
    if (next !== prev) {
      modifiedFiles.push(env.claudeMdPath);
      if (!options.dryRun) {
        atomicWriteFile(env.claudeMdPath, next);
      }
    }
  }

  const hookRes = removeUserPromptSubmitHook(env.claudeSettingsPath, 'claude', {
    dryRun: options.dryRun,
    createdHookFiles: options.createdHookFiles,
  });
  if (hookRes.changed) {
    modifiedFiles.push(env.claudeSettingsPath);
  }

  for (const skillName of managedCopies) {
    const destSkillDir = path.join(env.claudeSkills, skillName);
    if (fs.existsSync(destSkillDir)) {
      removedCopies.push(destSkillDir);
      if (!options.dryRun) {
        fs.rmSync(destSkillDir, { recursive: true, force: true });
      }
    }
  }

  return {
    host: 'claude',
    modifiedFiles,
    removedCopies,
    deletedHookFile: hookRes.deleted ? env.claudeSettingsPath : null,
  };
}

/**
 * Run health checks across shelf home, sync consistency, and configured host integrations.
 * @param {object} env
 * @returns {{ ok: boolean, checks: Array<{ name: string, ok: boolean, detail: string }> }}
 */
export function runDoctorChecks(env) {
  const checks = [];
  const cfg = loadShelfConfig(env);

  checks.push({
    name: 'shelf-config',
    ok: Boolean(cfg && Array.isArray(cfg.coreSkills)),
    detail: cfg
      ? `Loaded config.json (${cfg.coreSkills.length} core skills, hosts=${(cfg.hosts || []).join(',')})`
      : `Missing or invalid ${env.configPath}`,
  });

  checks.push({
    name: 'catalog-jsonl',
    ok: fs.existsSync(env.catalogPath),
    detail: fs.existsSync(env.catalogPath)
      ? `Catalog present at ${env.catalogPath}`
      : `Missing ${env.catalogPath}`,
  });

  checks.push({
    name: 'runtime-cli',
    ok: fs.existsSync(env.runtimeCliPath),
    detail: fs.existsSync(env.runtimeCliPath)
      ? `Self-contained runtime at ${env.runtimeCliPath}`
      : `Missing runtime CLI at ${env.runtimeCliPath}`,
  });

  // Catalog integrity & hidden-flag drift check
  const catalogKnownNames = new Set();
  if (fs.existsSync(env.catalogPath)) {
    const rawLines = fs.readFileSync(env.catalogPath, 'utf8').split(/\r?\n/).filter(l => l.trim());
    let malformed = 0;
    const missingPaths = [];
    const dupPaths = [];
    const hiddenDrift = [];
    const seenCatPaths = new Set();
    const managedSet = new Set((cfg?.antigravityHiddenAgentsPaths || []).map(p => normPath(p)));
    for (const line of rawLines) {
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        malformed += 1;
        continue;
      }
      if (!row?.name || !row?.path) {
        malformed += 1;
        continue;
      }
      catalogKnownNames.add(String(row.name).toLowerCase());
      const np = normPath(row.path);
      if (seenCatPaths.has(np)) dupPaths.push(row.name);
      else seenCatPaths.add(np);
      if (row.stale) continue;
      if (!fs.existsSync(row.path)) {
        missingPaths.push(row.name);
        continue;
      }
      let liveHidden = Boolean(row.hidden);
      let hasFm = true;
      try {
        const parsed = parseSkillMarkdown(fs.readFileSync(row.path, 'utf8'), row.name);
        liveHidden = parsed.disabledByFrontmatter;
        hasFm = parsed.hasFrontmatter;
      } catch {}
      if (row.tier === 'core' && liveHidden) {
        hiddenDrift.push(`${row.name}(core_but_hidden)`);
      } else if (
        cfg?.antigravityHideAgents &&
        (cfg.hosts || []).includes('antigravity') &&
        row.source === 'agents' &&
        row.tier !== 'core' &&
        hasFm &&
        !liveHidden &&
        !managedSet.has(np)
      ) {
        hiddenDrift.push(`${row.name}(shelf_but_visible)`);
      }
    }
    const integrityOk = malformed === 0 && missingPaths.length === 0 && dupPaths.length === 0 && hiddenDrift.length === 0;
    const parts = [];
    if (malformed) parts.push(`malformed=${malformed}`);
    if (missingPaths.length) parts.push(`missing=${missingPaths.slice(0, 5).join(',')}${missingPaths.length > 5 ? '...' : ''}`);
    if (dupPaths.length) parts.push(`duplicatePaths=${dupPaths.length}`);
    if (hiddenDrift.length) parts.push(`hiddenDrift=${hiddenDrift.slice(0, 5).join(',')}${hiddenDrift.length > 5 ? '...' : ''}`);
    checks.push({
      name: 'catalog-integrity',
      ok: integrityOk,
      detail: integrityOk
        ? `${rawLines.length} catalog entries verified (0 missing, 0 duplicate paths, 0 hidden-flag drift)`
        : parts.join('; '),
    });
  }

  // Optional local route-rules.json validation
  const rulesAudit = inspectRouteRules(env.shelfHome);
  if (rulesAudit.exists) {
    const unknownTargets = [];
    for (const rule of rulesAudit.validRules) {
      for (const s of rule.skills) {
        if (catalogKnownNames.size > 0 && !catalogKnownNames.has(s.toLowerCase())) {
          unknownTargets.push(`${rule.id}:${s}`);
        }
      }
    }
    const rulesOk = rulesAudit.errors.length === 0 && unknownTargets.length === 0;
    checks.push({
      name: 'route-rules',
      ok: rulesOk,
      detail: rulesOk
        ? `${rulesAudit.validRules.length} custom rule(s) valid`
        : [
            rulesAudit.errors.length ? `errors=${rulesAudit.errors.join(' | ')}` : '',
            unknownTargets.length ? `unknownSkills=${unknownTargets.join(',')}` : '',
          ].filter(Boolean).join('; '),
    });
  }

  const hosts = cfg?.hosts || [];

  if (hosts.includes('codex')) {
    const tomlText = fs.existsSync(env.codexConfigPath)
      ? fs.readFileSync(env.codexConfigPath, 'utf8')
      : '';
    const tomlOk = tomlText.includes(TOML_START);
    const mdOk =
      fs.existsSync(env.codexAgentsMdPath) &&
      fs.readFileSync(env.codexAgentsMdPath, 'utf8').includes(MD_START);
    const skillsSections = (tomlText.match(/^\[skills\]\s*$/gm) || []).length;
    const budgetMatch = tomlText.match(/^\s*max_context_tokens\s*=\s*(\d+)/m);
    const budget = budgetMatch ? Number(budgetMatch[1]) : null;
    const budgetOk = budget === null || (budget > 2000 && budget <= MAX_CODEX_BUDGET);

    const drift = syncShelfIncremental(env, { dryRun: true });
    const driftOk = !drift.catalogChanged && !drift.configChanged && (drift.newlyAdded?.length || 0) === 0;

    checks.push({
      name: 'host-codex',
      ok: tomlOk && mdOk && skillsSections <= 1 && budgetOk && driftOk,
      detail: `config.toml managed=${tomlOk}, AGENTS.md managed=${mdOk}, [skills] sections=${skillsSections}, max_context_tokens=${budget ?? 'default'}, syncDrift=${!driftOk}`,
    });
  }

  if (hosts.includes('antigravity')) {
    const pluginJsonPath = path.join(env.antigravityPluginDir, 'plugin.json');
    const rulePath = path.join(env.antigravityPluginDir, 'rules', 'skill-shelf.md');
    const skillsDir = path.join(env.antigravityPluginDir, 'skills');
    let manifestOk = false;
    try {
      const pj = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'));
      manifestOk = pj?.name === 'skill-shelf';
    } catch {
      manifestOk = false;
    }
    const ruleOk = fs.existsSync(rulePath);
    const fmErrors = [];
    const hiddenCoreCopies = [];
    if (fs.existsSync(skillsDir)) {
      for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const mdPath = path.join(skillsDir, ent.name, 'SKILL.md');
        if (!fs.existsSync(mdPath)) {
          fmErrors.push(`${ent.name}: missing SKILL.md`);
          continue;
        }
        const parsed = parseSkillMarkdown(fs.readFileSync(mdPath, 'utf8'), ent.name);
        if (!parsed.valid) {
          fmErrors.push(`${ent.name}: ${parsed.issues.join(',')}`);
        }
        if (parsed.disabledByFrontmatter) {
          hiddenCoreCopies.push(ent.name);
        }
      }
    }
    const agIssues = [];
    if (fmErrors.length > 0) agIssues.push(`Frontmatter issues: ${fmErrors.join('; ')}`);
    if (hiddenCoreCopies.length > 0) agIssues.push(`Core plugin skills hidden by disable-model-invocation: ${hiddenCoreCopies.join(', ')}`);
    checks.push({
      name: 'host-antigravity',
      ok: manifestOk && ruleOk && agIssues.length === 0,
      detail:
        agIssues.length > 0
          ? agIssues.join(' | ')
          : `plugin.json=${manifestOk}, rule=${ruleOk}, hideAgents=${Boolean(cfg?.antigravityHideAgents)}, all copied skills valid`,
    });

    const agBudget = auditAntigravityBudget(env);
    const budgetHint =
      agBudget.overWarningThreshold && !cfg?.antigravityHideAgents && agBudget.activeAgentsSkillsCount > 30
        ? ' (consider `apply --antigravity-hide-agents` to hide non-core ~/.agents/skills)'
        : '';
    checks.push({
      name: 'antigravity-budget',
      ok: !agBudget.overBudget,
      detail: `${agBudget.totalActiveSkillsCount} active skills (agents=${agBudget.activeAgentsSkillsCount}, plugins=${agBudget.activePluginSkillsCount}, disabledPluginsSkipped=${agBudget.disabledPluginsSkippedCount}), ~${agBudget.estimatedTokens}/${agBudget.budgetTokens} tokens (${agBudget.budgetUsagePercent}%)${budgetHint}`,
    });
  }

  if (hosts.includes('claude')) {
    const mdOk =
      fs.existsSync(env.claudeMdPath) &&
      fs.readFileSync(env.claudeMdPath, 'utf8').includes(MD_START);
    checks.push({
      name: 'host-claude',
      ok: mdOk,
      detail: `CLAUDE.md managed=${mdOk}`,
    });
  }

  // Prompt routing hook health check (mandatory when installHooks=true; also validates any detected managed hooks)
  const expectedRuntimePosix = toPosix(env.runtimeCliPath);
  const hookCheckIssues = [];
  const hookActiveHosts = [];
  for (const host of hosts) {
    const res =
      host === 'codex'
        ? findManagedUserPromptSubmitCommands(env.codexHooksPath, 'codex')
        : host === 'claude'
          ? findManagedUserPromptSubmitCommands(env.claudeSettingsPath, 'claude')
          : host === 'antigravity'
            ? findManagedAntigravityCommands(env.antigravityHooksPath || path.join(env.antigravityPluginDir, 'hooks.json'))
            : null;
    if (!res) continue;
    if (!res.validJson) {
      hookCheckIssues.push(`${host}: invalid JSON (${res.error})`);
      continue;
    }
    if (res.commands.length > 0) {
      hookActiveHosts.push(host);
      const pointsToRuntime = res.commands.some(cmd => cmd.replace(/\\/g, '/').includes(expectedRuntimePosix));
      if (!pointsToRuntime || !fs.existsSync(env.runtimeCliPath)) {
        hookCheckIssues.push(`${host}: managed hook does not point to existing runtime CLI`);
      }
    } else if (cfg?.installHooks) {
      hookCheckIssues.push(`${host}: missing managed prompt routing hook`);
    }
  }
  if (cfg?.installHooks || hookActiveHosts.length > 0 || hookCheckIssues.length > 0) {
    checks.push({
      name: 'prompt-hooks',
      ok: hookCheckIssues.length === 0,
      detail:
        hookCheckIssues.length === 0
          ? `Managed prompt routing hooks verified for [${hookActiveHosts.join(', ')}]`
          : hookCheckIssues.join('; '),
    });
  }

  return {
    ok: checks.every(c => c.ok),
    checks,
  };
}
