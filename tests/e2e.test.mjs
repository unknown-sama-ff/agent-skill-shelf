import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'skill-shelf.mjs');

function runCliCmd(args) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return res;
}

function writeSkill(root, name, content) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf8');
  return dir;
}

describe('agent-skill-shelf end-to-end', () => {
  let tmpRoot;
  let userHome;
  let shelfHome;
  let origConfigToml;
  let origAgentsMd;
  let origClaudeMd;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-shelf-test-'));
    userHome = path.join(tmpRoot, 'home');
    shelfHome = path.join(tmpRoot, 'shelf');

    const codexHome = path.join(userHome, '.codex');
    const agentsHome = path.join(userHome, '.agents');
    const claudeHome = path.join(userHome, '.claude');
    const geminiPlugins = path.join(userHome, '.gemini', 'config', 'plugins');

    fs.mkdirSync(path.join(codexHome, 'skills', '.system', 'ignored-system'), { recursive: true });
    fs.writeFileSync(
      path.join(codexHome, 'skills', '.system', 'ignored-system', 'SKILL.md'),
      '---\nname: ignored-system\ndescription: hidden system skill\n---\n',
      'utf8'
    );
    fs.mkdirSync(path.join(agentsHome, 'skills', '.updater', 'backup-1'), { recursive: true });
    fs.writeFileSync(
      path.join(agentsHome, 'skills', '.updater', 'backup-1', 'SKILL.md'),
      '---\nname: backup-1\ndescription: hidden backup skill\n---\n',
      'utf8'
    );

    // Codex skills
    writeSkill(
      path.join(codexHome, 'skills'),
      'api-design',
      '---\nname: api-design\ndescription: REST API design guidelines and status codes.\n---\n\n# API Design\n'
    );
    writeSkill(
      path.join(codexHome, 'skills'),
      'python-testing',
      '---\nname: python-testing\ndescription: Pytest testing patterns and fixtures.\n---\n\n# Python Testing\n'
    );

    // Shared .agents skills (including a duplicate of api-design and a frontmatter-less skill)
    writeSkill(
      path.join(agentsHome, 'skills'),
      'api-design',
      '---\nname: api-design\ndescription: Duplicate shared copy.\n---\n'
    );
    writeSkill(
      path.join(agentsHome, 'skills'),
      'no-frontmatter-skill',
      '# No Frontmatter Skill\n\nHelpful workflow for rendering geometric CAD sections.\n'
    );
    writeSkill(
      path.join(agentsHome, 'skills'),
      'postgres-patterns',
      '---\nname: postgres-patterns\ndescription: PostgreSQL schema design, indexing, and SQL optimization.\n---\n'
    );
    writeSkill(
      path.join(agentsHome, 'skills'),
      'already-in-other-plugin',
      '---\nname: already-in-other-plugin\ndescription: Should be skipped inside Antigravity plugin on collision.\n---\n'
    );

    // Pre-existing Claude skill (must NEVER be deleted by disable/restore)
    writeSkill(
      path.join(claudeHome, 'skills'),
      'claude-native-skill',
      '---\nname: claude-native-skill\ndescription: User-installed native Claude skill.\n---\n'
    );

    // Another pre-existing Antigravity plugin containing already-in-other-plugin
    writeSkill(
      path.join(geminiPlugins, 'official-vendor', 'skills'),
      'already-in-other-plugin',
      '---\nname: already-in-other-plugin\ndescription: Vendor copy.\n---\n'
    );
    fs.writeFileSync(
      path.join(geminiPlugins, 'official-vendor', 'plugin.json'),
      '{"name":"official-vendor"}\n',
      'utf8'
    );

    origConfigToml = 'model = "gpt-5"\nsandbox_mode = "workspace-write"\n';
    origAgentsMd = '# User Codex Rules\nKeep edits minimal.\n';
    origClaudeMd = '# User Claude Rules\nRun tests before finishing.\n';

    fs.writeFileSync(path.join(codexHome, 'config.toml'), origConfigToml, 'utf8');
    fs.writeFileSync(path.join(codexHome, 'AGENTS.md'), origAgentsMd, 'utf8');
    fs.writeFileSync(path.join(claudeHome, 'CLAUDE.md'), origClaudeMd, 'utf8');
  });

  after(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('1. audit detects hosts, excludes dot-dirs, flags duplicates & frontmatter issues', () => {
    const res = runCliCmd(['audit', '--json', '--max-core', '2', '--user-home', userHome, '--shelf-home', shelfHome]);
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(res.stdout);

    assert.equal(data.detectedHosts.codex, true);
    assert.equal(data.detectedHosts.antigravity, true);
    assert.equal(data.detectedHosts.claude, true);
    assert.equal(data.uniqueCount, 6);
    assert.equal(data.totalEntriesCount, 7);
    assert.equal(data.duplicatesCount, 1);
    assert.equal(data.duplicates[0].name, 'api-design');
    assert.equal(data.duplicates[0].kept.source, 'codex');
    assert.equal(data.frontmatterIssuesCount, 1);
    assert.equal(data.frontmatterIssues[0].name, 'no-frontmatter-skill');
    assert.ok(data.estimatedReductionPercent > 0);
  });

  it('2. apply --dry-run performs zero mutations', () => {
    const res = runCliCmd([
      'apply',
      '--dry-run',
      '--core', 'api-design,no-frontmatter-skill,already-in-other-plugin',
      '--user-home', userHome,
      '--shelf-home', shelfHome,
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(shelfHome), false);
    assert.equal(
      fs.readFileSync(path.join(userHome, '.codex', 'config.toml'), 'utf8'),
      origConfigToml
    );
    assert.equal(
      fs.existsSync(path.join(userHome, '.gemini', 'config', 'plugins', 'skill-shelf')),
      false
    );
  });

  it('3. apply writes runtime, backups, normalized Antigravity copies, and preserves host files', () => {
    const res = runCliCmd([
      'apply',
      '--core', 'api-design,no-frontmatter-skill,already-in-other-plugin',
      '--user-home', userHome,
      '--shelf-home', shelfHome,
    ]);
    assert.equal(res.status, 0, res.stderr);

    assert.equal(fs.existsSync(path.join(shelfHome, 'runtime', 'bin', 'skill-shelf.mjs')), true);
    assert.equal(fs.existsSync(path.join(shelfHome, 'catalog.jsonl')), true);
    assert.equal(fs.existsSync(path.join(shelfHome, 'config.json')), true);

    const backups = fs.readdirSync(path.join(shelfHome, 'backups'));
    assert.ok(backups.length >= 1);

    const toml = fs.readFileSync(path.join(userHome, '.codex', 'config.toml'), 'utf8');
    assert.ok(toml.includes('model = "gpt-5"'));
    assert.ok(toml.includes('# AGENT_SKILL_SHELF_START'));
    assert.ok(toml.includes('.agents/skills/api-design/SKILL.md'));
    assert.ok(toml.includes('postgres-patterns/SKILL.md'));

    const agentsMd = fs.readFileSync(path.join(userHome, '.codex', 'AGENTS.md'), 'utf8');
    assert.ok(agentsMd.includes('# User Codex Rules'));
    assert.ok(agentsMd.includes('<!-- AGENT_SKILL_SHELF_START -->'));

    const claudeMd = fs.readFileSync(path.join(userHome, '.claude', 'CLAUDE.md'), 'utf8');
    assert.ok(claudeMd.includes('# User Claude Rules'));
    assert.ok(claudeMd.includes('<!-- AGENT_SKILL_SHELF_START -->'));

    // Antigravity plugin checks
    const pluginDir = path.join(userHome, '.gemini', 'config', 'plugins', 'skill-shelf');
    const pluginJson = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
    assert.equal(pluginJson.name, 'skill-shelf');
    const pkgJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pluginJson.version, pkgJson.version);
    assert.equal(fs.existsSync(path.join(shelfHome, 'runtime', 'src', 'bm25.mjs')), true);

    // Normalized frontmatter in copy, while original remains untouched
    const normMd = fs.readFileSync(
      path.join(pluginDir, 'skills', 'no-frontmatter-skill', 'SKILL.md'),
      'utf8'
    );
    assert.ok(normMd.startsWith('---\nname: no-frontmatter-skill\ndescription:'));
    const origNoFm = fs.readFileSync(
      path.join(userHome, '.agents', 'skills', 'no-frontmatter-skill', 'SKILL.md'),
      'utf8'
    );
    assert.ok(origNoFm.startsWith('# No Frontmatter Skill'));

    // Collision with official-vendor plugin should be skipped
    assert.equal(
      fs.existsSync(path.join(pluginDir, 'skills', 'already-in-other-plugin')),
      false
    );
  });

  it('4. re-running apply is strictly idempotent', () => {
    const res = runCliCmd([
      'apply',
      '--core', 'api-design,no-frontmatter-skill,already-in-other-plugin',
      '--user-home', userHome,
      '--shelf-home', shelfHome,
    ]);
    assert.equal(res.status, 0, res.stderr);

    for (const [file, marker] of [
      [path.join(userHome, '.codex', 'config.toml'), '# AGENT_SKILL_SHELF_START'],
      [path.join(userHome, '.codex', 'AGENTS.md'), '<!-- AGENT_SKILL_SHELF_START -->'],
      [path.join(userHome, '.claude', 'CLAUDE.md'), '<!-- AGENT_SKILL_SHELF_START -->'],
    ]) {
      const content = fs.readFileSync(file, 'utf8');
      const occurrences = content.split(marker).length - 1;
      assert.equal(occurrences, 1, `Expected 1 managed block in ${file}, found ${occurrences}`);
    }
  });

  it('5. tags persist across re-apply and find supports English, Chinese, and new disk skills', () => {
    const setRes = runCliCmd([
      'tags', '--set', 'postgres-patterns', '数据库,索引,postgresql',
      '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(setRes.status, 0, setRes.stderr);

    const importFile = path.join(tmpRoot, 'tags-import.json');
    fs.writeFileSync(
      importFile,
      JSON.stringify({ 'python-testing': ['单测', 'pytest', '夹具'] }),
      'utf8'
    );
    const impRes = runCliCmd([
      'tags', '--import', importFile,
      '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(impRes.status, 0, impRes.stderr);

    // Re-apply must preserve tags
    const reapplyRes = runCliCmd([
      'apply',
      '--core', 'api-design,no-frontmatter-skill',
      '--user-home', userHome,
      '--shelf-home', shelfHome,
    ]);
    assert.equal(reapplyRes.status, 0, reapplyRes.stderr);

    const cnRes = runCliCmd([
      'find', '数据库索引', '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(cnRes.status, 0, cnRes.stderr);
    const firstCn = JSON.parse(cnRes.stdout.trim().split(/\r?\n/)[0]);
    assert.equal(firstCn.name, 'postgres-patterns');

    const enRes = runCliCmd([
      'find', 'pytest fixtures', '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(enRes.status, 0, enRes.stderr);
    const firstEn = JSON.parse(enRes.stdout.trim().split(/\r?\n/)[0]);
    assert.equal(firstEn.name, 'python-testing');

    // Drop a brand new skill onto disk without running apply again
    writeSkill(
      path.join(userHome, '.agents', 'skills'),
      'docker-compose-helper',
      '---\nname: docker-compose-helper\ndescription: Multi-container Docker Compose orchestration.\n---\n'
    );
    const liveRes = runCliCmd([
      'find', 'docker compose', '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(liveRes.status, 0, liveRes.stderr);
    const firstLive = JSON.parse(liveRes.stdout.trim().split(/\r?\n/)[0]);
    assert.equal(firstLive.name, 'docker-compose-helper');
    assert.equal(firstLive.tier, 'shelf');
    assert.equal(firstLive.discovery, 'new');

    // Auto-sync via find must also write the new skill into catalog.jsonl and Codex config.toml
    const tomlAfterAutoSync = fs.readFileSync(path.join(userHome, '.codex', 'config.toml'), 'utf8');
    assert.ok(tomlAfterAutoSync.includes('docker-compose-helper/SKILL.md'));
    assert.ok(tomlAfterAutoSync.includes('max_context_tokens = 8000'));
  });

  it('6. sync command is idempotent, heals Codex UI comment-stripped config, and preserves nested & multi-source skills', () => {
    // 1. Add a nested skill and a same-name skill with DIFFERENT content across roots
    writeSkill(
      path.join(userHome, '.agents', 'skills', 'collection-pack', 'nested'),
      'nested-helper',
      '---\nname: nested-helper\ndescription: Nested skill inside a bundle directory.\n---\n'
    );
    writeSkill(
      path.join(userHome, '.codex', 'skills'),
      'dual-source-skill',
      '---\nname: dual-source-skill\ndescription: Codex specialized version for dual source testing.\n---\n'
    );
    writeSkill(
      path.join(userHome, '.agents', 'skills'),
      'dual-source-skill',
      '---\nname: dual-source-skill\ndescription: Shared agents alternate version for dual source testing.\n---\n'
    );

    // 2. Simulate Codex UI stripping comments & accidentally disabling Core skill with single quotes
    const codexConfigPath = path.join(userHome, '.codex', 'config.toml');
    const brokenToml = [
      'model = "gpt-5"',
      'sandbox_mode = "workspace-write"',
      '',
      '[skills]',
      'max_context_tokens = 2000',
      '',
      '[[skills.config]]',
      `path = '${path.join(userHome, '.codex', 'skills', 'api-design', 'SKILL.md')}'`,
      'enabled = false',
      '',
    ].join('\n');
    fs.writeFileSync(codexConfigPath, brokenToml, 'utf8');

    // sync --check should detect drift and exit 1
    const checkBefore = runCliCmd(['sync', '--check', '--user-home', userHome, '--shelf-home', shelfHome]);
    assert.equal(checkBefore.status, 1);

    // Run sync to heal config.toml, update budget to 8000, and index new skills as shelf
    const sync1 = runCliCmd(['sync', '--json', '--codex-budget', '8000', '--user-home', userHome, '--shelf-home', shelfHome]);
    assert.equal(sync1.status, 0, sync1.stderr);
    const s1 = JSON.parse(sync1.stdout);
    assert.equal(s1.newlyAdded.length, 3);
    assert.equal(s1.codexBudget, 8000);
    assert.equal(s1.configChanged, true);

    const healedToml = fs.readFileSync(codexConfigPath, 'utf8');
    // Strictly one [skills] section, budget 8000, Core api-design no longer disabled
    assert.equal((healedToml.match(/^\[skills\]\s*$/gm) || []).length, 1);
    assert.ok(healedToml.includes('max_context_tokens = 8000'));
    assert.equal(healedToml.includes('.codex/skills/api-design/SKILL.md'), false);
    assert.ok(healedToml.includes('nested-helper/SKILL.md'));
    assert.ok(healedToml.includes('# AGENT_SKILL_SHELF_START'));

    // Second sync must be strictly idempotent
    const sync2 = runCliCmd(['sync', '--json', '--user-home', userHome, '--shelf-home', shelfHome]);
    assert.equal(sync2.status, 0, sync2.stderr);
    const s2 = JSON.parse(sync2.stdout);
    assert.equal(s2.catalogChanged, false);
    assert.equal(s2.configChanged, false);
    assert.equal(s2.newlyAdded.length, 0);

    const checkAfter = runCliCmd(['sync', '--check', '--user-home', userHome, '--shelf-home', shelfHome]);
    assert.equal(checkAfter.status, 0, checkAfter.stderr);

    // Search must return BOTH distinct-content copies of dual-source-skill
    const dualRes = runCliCmd(['find', 'dual source testing', '--user-home', userHome, '--shelf-home', shelfHome]);
    assert.equal(dualRes.status, 0, dualRes.stderr);
    const dualHits = dualRes.stdout.trim().split(/\r?\n/).map(l => JSON.parse(l));
    const dualMatches = dualHits.filter(h => h.name === 'dual-source-skill');
    assert.equal(dualMatches.length, 2);
    assert.deepEqual(dualMatches.map(m => m.source).sort(), ['agents', 'codex']);

    // Budget above official 10000 cap must be rejected
    const badBudget = runCliCmd(['sync', '--codex-budget', '20000', '--user-home', userHome, '--shelf-home', shelfHome]);
    assert.notEqual(badBudget.status, 0);

    // Reset codex config back to clean managed apply state before restore test
    fs.writeFileSync(codexConfigPath, origConfigToml, 'utf8');
    const cleanApply = runCliCmd([
      'apply',
      '--core', 'api-design,no-frontmatter-skill',
      '--user-home', userHome,
      '--shelf-home', shelfHome,
    ]);
    assert.equal(cleanApply.status, 0, cleanApply.stderr);
  });

  it('7. enable and disable sync skills between shelf and core without deleting sources', () => {
    const enRes = runCliCmd([
      'enable', 'postgres-patterns', '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(enRes.status, 0, enRes.stderr);

    const pluginSkill = path.join(
      userHome, '.gemini', 'config', 'plugins', 'skill-shelf', 'skills', 'postgres-patterns', 'SKILL.md'
    );
    assert.equal(fs.existsSync(pluginSkill), true);
    assert.equal(
      fs.existsSync(path.join(userHome, '.claude', 'skills', 'postgres-patterns', 'SKILL.md')),
      true
    );

    const tomlAfterEnable = fs.readFileSync(path.join(userHome, '.codex', 'config.toml'), 'utf8');
    assert.equal(tomlAfterEnable.includes('postgres-patterns/SKILL.md'), false);

    const disRes = runCliCmd([
      'disable', 'postgres-patterns', '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(disRes.status, 0, disRes.stderr);
    assert.equal(fs.existsSync(pluginSkill), false);
    assert.equal(fs.existsSync(path.join(userHome, '.claude', 'skills', 'postgres-patterns')), false);

    // Original source skill must remain untouched
    assert.equal(
      fs.existsSync(path.join(userHome, '.agents', 'skills', 'postgres-patterns', 'SKILL.md')),
      true
    );
    // Pre-existing Claude native skill must remain untouched
    assert.equal(
      fs.existsSync(path.join(userHome, '.claude', 'skills', 'claude-native-skill', 'SKILL.md')),
      true
    );
  });

  it('8. doctor exits 0 with all checks passing', () => {
    const res = runCliCmd(['doctor', '--json', '--user-home', userHome, '--shelf-home', shelfHome]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.ok(report.checks.every(c => c.ok));
  });

  it('9. restore cleanly removes managed configs/plugins and preserves original files verbatim', () => {
    // Enable one skill so Claude managed copy cleanup is also exercised on restore
    const enRes = runCliCmd([
      'enable', 'postgres-patterns', '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(enRes.status, 0, enRes.stderr);

    const res = runCliCmd([
      'restore', '--purge-home', '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(res.status, 0, res.stderr);

    assert.equal(
      fs.readFileSync(path.join(userHome, '.codex', 'config.toml'), 'utf8'),
      origConfigToml
    );
    assert.equal(
      fs.readFileSync(path.join(userHome, '.codex', 'AGENTS.md'), 'utf8'),
      origAgentsMd
    );
    assert.equal(
      fs.readFileSync(path.join(userHome, '.claude', 'CLAUDE.md'), 'utf8'),
      origClaudeMd
    );
    assert.equal(
      fs.existsSync(path.join(userHome, '.gemini', 'config', 'plugins', 'skill-shelf')),
      false
    );
    assert.equal(fs.existsSync(path.join(userHome, '.claude', 'skills', 'postgres-patterns')), false);
    assert.equal(
      fs.existsSync(path.join(userHome, '.claude', 'skills', 'claude-native-skill', 'SKILL.md')),
      true
    );
    assert.equal(
      fs.existsSync(path.join(userHome, '.agents', 'skills', 'postgres-patterns', 'SKILL.md')),
      true
    );
    assert.equal(fs.existsSync(shelfHome), false);
  });

  it('10. Antigravity v0.3.0: disabled plugins ignored, 20K budget audited, opt-in --antigravity-hide-agents & reversible restore', () => {
    const agRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-shelf-agy-v030-'));
    try {
      const agHome = path.join(agRoot, 'home');
      const agShelf = path.join(agRoot, 'shelf');
      const agentsSkills = path.join(agHome, '.agents', 'skills');
      const geminiConfigDir = path.join(agHome, '.gemini', 'config');
      const pluginsDir = path.join(geminiConfigDir, 'plugins');

      // Core skill, non-core skill, and upstream user-only skill in ~/.agents/skills
      writeSkill(
        agentsSkills,
        'core-shared',
        '---\nname: core-shared\ndescription: Core skill kept visible in Antigravity.\n---\n'
      );
      writeSkill(
        agentsSkills,
        'heavy-shelf-skill',
        '---\nname: heavy-shelf-skill\ndescription: Heavy infrequent skill moved to shelf.\n---\n'
      );
      writeSkill(
        agentsSkills,
        'upstream-user-only',
        '---\ndisable-model-invocation: true\nname: upstream-user-only\ndescription: Already hidden upstream.\n---\n'
      );

      // A disabled plugin in config.json containing a same-name copy of core-shared
      writeSkill(
        path.join(pluginsDir, 'disabled-vendor', 'skills'),
        'core-shared',
        '---\nname: core-shared\ndescription: Disabled plugin copy should be ignored.\n---\n'
      );
      fs.writeFileSync(
        path.join(pluginsDir, 'disabled-vendor', 'plugin.json'),
        '{"name":"disabled-vendor"}\n',
        'utf8'
      );
      // An enabled plugin
      writeSkill(
        path.join(pluginsDir, 'active-vendor', 'skills'),
        'vendor-only',
        '---\nname: vendor-only\ndescription: Active vendor skill.\n---\n'
      );
      fs.writeFileSync(
        path.join(pluginsDir, 'active-vendor', 'plugin.json'),
        '{"name":"active-vendor"}\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(geminiConfigDir, 'config.json'),
        JSON.stringify({ plugins: { 'disabled-vendor': { enabled: false }, 'active-vendor': { enabled: true } } }, null, 2),
        'utf8'
      );

      // 1. audit must report antigravityBudget and skip disabled-vendor
      const auditRes = runCliCmd(['audit', '--json', '--user-home', agHome, '--shelf-home', agShelf]);
      assert.equal(auditRes.status, 0, auditRes.stderr);
      const auditData = JSON.parse(auditRes.stdout);
      assert.ok(auditData.antigravityBudget);
      assert.equal(auditData.antigravityBudget.budgetTokens, 20000);
      assert.equal(auditData.antigravityBudget.disabledPluginsSkippedCount, 1);
      // active agents = core-shared + heavy-shelf-skill (upstream-user-only already hidden)
      assert.equal(auditData.antigravityBudget.activeAgentsSkillsCount, 2);
      assert.equal(auditData.antigravityBudget.activePluginSkillsCount, 1);

      // 2. apply --antigravity-hide-agents must NOT treat disabled-vendor's core-shared as collision,
      //    must hide heavy-shelf-skill, and must NOT touch upstream-user-only
      const applyRes = runCliCmd([
        'apply', '--hosts', 'antigravity', '--core', 'core-shared', '--antigravity-hide-agents',
        '--json', '--user-home', agHome, '--shelf-home', agShelf,
      ]);
      assert.equal(applyRes.status, 0, applyRes.stderr);
      const applyData = JSON.parse(applyRes.stdout);
      const agyRes = applyData.hostResults[0];
      assert.deepEqual(agyRes.skippedCollisions, []);
      assert.deepEqual(agyRes.syncedSkills, ['core-shared']);
      assert.deepEqual(agyRes.hiddenAgentsNow, ['heavy-shelf-skill']);
      assert.equal(agyRes.preservedUpstreamHiddenCount, 1);

      const heavyMd = fs.readFileSync(path.join(agentsSkills, 'heavy-shelf-skill', 'SKILL.md'), 'utf8');
      assert.ok(/^disable-model-invocation:\s*true$/m.test(heavyMd));
      const coreMd = fs.readFileSync(path.join(agentsSkills, 'core-shared', 'SKILL.md'), 'utf8');
      assert.equal(/^disable-model-invocation:\s*true$/m.test(coreMd), false);

      // 3. Drop a new skill into ~/.agents/skills and run sync -> auto-hidden as shelf
      writeSkill(
        agentsSkills,
        'newly-installed-agent-skill',
        '---\nname: newly-installed-agent-skill\ndescription: Newly installed skill.\n---\n'
      );
      const syncRes = runCliCmd(['sync', '--json', '--user-home', agHome, '--shelf-home', agShelf]);
      assert.equal(syncRes.status, 0, syncRes.stderr);
      const newMd = fs.readFileSync(path.join(agentsSkills, 'newly-installed-agent-skill', 'SKILL.md'), 'utf8');
      assert.ok(/^disable-model-invocation:\s*true$/m.test(newMd));

      // 4. enable heavy-shelf-skill -> removes disable-model-invocation: true
      const enRes = runCliCmd(['enable', 'heavy-shelf-skill', '--user-home', agHome, '--shelf-home', agShelf]);
      assert.equal(enRes.status, 0, enRes.stderr);
      const heavyAfterEnable = fs.readFileSync(path.join(agentsSkills, 'heavy-shelf-skill', 'SKILL.md'), 'utf8');
      assert.equal(/^disable-model-invocation:\s*true$/m.test(heavyAfterEnable), false);

      // 5. doctor passes and includes antigravity-budget check
      const docRes = runCliCmd(['doctor', '--json', '--user-home', agHome, '--shelf-home', agShelf]);
      assert.equal(docRes.status, 0, docRes.stdout + docRes.stderr);
      const docData = JSON.parse(docRes.stdout);
      assert.equal(docData.ok, true);
      assert.ok(docData.checks.some(c => c.name === 'antigravity-budget' && c.ok));

      // 6. restore reverts managed flags (newly-installed-agent-skill) but keeps upstream-user-only hidden
      const restoreRes = runCliCmd(['restore', '--purge-home', '--user-home', agHome, '--shelf-home', agShelf]);
      assert.equal(restoreRes.status, 0, restoreRes.stderr);
      const newAfterRestore = fs.readFileSync(path.join(agentsSkills, 'newly-installed-agent-skill', 'SKILL.md'), 'utf8');
      assert.equal(/^disable-model-invocation:\s*true$/m.test(newAfterRestore), false);
      const upstreamAfterRestore = fs.readFileSync(path.join(agentsSkills, 'upstream-user-only', 'SKILL.md'), 'utf8');
      assert.ok(/^disable-model-invocation:\s*true$/m.test(upstreamAfterRestore));
    } finally {
      fs.rmSync(agRoot, { recursive: true, force: true });
    }
  });
});

it('routes cached Shelf skills privately across host hook formats', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'route-test-'));
  try {
    const invoke = (payload, host = 'claude') => {
      const res = spawnSync(process.execPath, [CLI_PATH, 'route', '--host', host, '--shelf-home', home], {
        input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8', windowsHide: true,
      });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout);
    };
    const rows = ['db-plan', 'db-review', 'db-audit', 'db-tuning', 'db-active'].map(name => ({
      name, tier: name === 'db-active' ? 'core' : 'shelf', tags: ['数据库'],
      path: path.join(writeSkill(home, name, 'private body'), 'SKILL.md'),
    }));
    fs.writeFileSync(path.join(home, 'catalog.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
    const payload = { prompt: '检查数据库', session_id: 'private-id' };
    const context = invoke(payload).hookSpecificOutput.additionalContext;
    assert.equal(context.match(/SKILL\.md"/g).length, 3);
    assert.doesNotMatch(context, /private body|db-active/);
    assert.deepEqual(invoke(payload), { continue: true });
    assert.match(invoke({ ...payload, prompt: '$db-plan' }).hookSpecificOutput.additionalContext, /db-plan/);
    assert.equal(invoke(payload, 'codex').hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.doesNotMatch(fs.readFileSync(path.join(home, 'route-state.json'), 'utf8'), /private-id|数据库|db-plan/);
    const ag = { lastUserInput: 'db-review' };
    assert.ok(invoke(ag, 'antigravity').injectSteps);
    assert.deepEqual(invoke({ ...ag, invocationNum: 1 }, 'antigravity'), {});
    assert.deepEqual(invoke('{'), { continue: true });
    assert.deepEqual(invoke({ prompt: '继续' }), { continue: true });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it('handles hidden-flag drift, non-ASCII names, and local route-rules.json without leaking state', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'route-drift-test-'));
  try {
    const invoke = (payload, host = 'antigravity') => {
      const res = spawnSync(process.execPath, [CLI_PATH, 'route', '--host', host, '--shelf-home', home], {
        input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8', windowsHide: true,
      });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout);
    };
    const driftPath = path.join(writeSkill(home, 'drift-hidden-core', '---\ndisable-model-invocation: true\n---\n'), 'SKILL.md');
    const visiblePath = path.join(writeSkill(home, 'visible-core', '---\nname: visible-core\n---\n'), 'SKILL.md');
    const zhPath = path.join(writeSkill(home, 'zh-skill-dir', '---\nname: 示例绘图技能\n---\n'), 'SKILL.md');
    const rows = [
      { name: 'drift-hidden-core', tier: 'core', hidden: true, source: 'agents', path: driftPath, description: 'Drifted hidden skill.' },
      { name: 'visible-core', tier: 'core', hidden: false, source: 'agents', path: visiblePath, description: 'Visible core skill.' },
      { name: '示例绘图技能', tier: 'shelf', hidden: true, source: 'agents', path: zhPath, description: 'Example non-ASCII skill.' },
      { name: 'stale-skill', tier: 'shelf', hidden: true, stale: true, source: 'agents', path: driftPath, description: 'Stale row.' },
    ];
    fs.writeFileSync(path.join(home, 'catalog.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(home, 'route-rules.json'), JSON.stringify({
      rules: [
        { id: 'example-zh', pattern: '示例关键词', skills: ['drift-hidden-core'] },
        { id: 'bad-regex', pattern: '([unclosed', skills: ['visible-core'] },
      ],
    }), 'utf8');

    // Drifted Core skill with hidden:true MUST still be routed (via local route-rules.json)
    const driftHit = invoke({ lastUserInput: '请帮我处理示例关键词任务', conversationId: 's-1' });
    assert.match(driftHit.injectSteps[0].systemMessage.systemMessage, /drift-hidden-core/);
    assert.doesNotMatch(driftHit.injectSteps[0].systemMessage.systemMessage, /visible-core|stale-skill/);

    // Explicit mention of visible Core skill MUST NOT trigger router
    assert.deepEqual(invoke({ lastUserInput: 'visible-core', conversationId: 's-2' }), {});

    // Non-ASCII skill name is explicitly routable
    const zhHit = invoke({ lastUserInput: '请使用示例绘图技能', conversationId: 's-3' });
    assert.match(zhHit.injectSteps[0].systemMessage.systemMessage, /示例绘图技能/);

    // route-state.json must only contain hashes, never raw prompt/session/skill names
    const stateText = fs.readFileSync(path.join(home, 'route-state.json'), 'utf8');
    assert.doesNotMatch(stateText, /示例关键词|drift-hidden-core|示例绘图技能|s-1|s-3/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it('detects quoted disable-model-invocation, upstream-hidden Core conflicts, catalog drift, and invalid route rules in doctor/sync', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shelf-drift-doctor-'));
  try {
    const userHome = path.join(root, 'home');
    const shelfHome = path.join(root, 'shelf');
    const agentsSkills = path.join(userHome, '.agents', 'skills');
    fs.mkdirSync(path.join(userHome, '.gemini', 'config', 'plugins'), { recursive: true });

    // Skill with quoted + inline-comment disable-model-invocation: "true" # upstream
    writeSkill(
      agentsSkills,
      'upstream-quoted',
      '---\nname: upstream-quoted\ndisable-model-invocation: "true" # upstream only\ndescription: Upstream user-only skill.\n---\n'
    );
    writeSkill(
      agentsSkills,
      'healthy-core',
      '---\nname: healthy-core\ndescription: Healthy visible core skill.\n---\n'
    );

    const auditRes = runCliCmd(['audit', '--json', '--user-home', userHome, '--shelf-home', shelfHome]);
    assert.equal(auditRes.status, 0, auditRes.stderr);
    const audit = JSON.parse(auditRes.stdout);
    assert.equal(audit.upstreamHiddenCount, 1);
    assert.deepEqual(audit.upstreamHiddenSkills, ['upstream-quoted']);

    // Intentionally put upstream-quoted into Core to simulate hidden-flag drift
    const applyRes = runCliCmd([
      'apply', '--hosts', 'antigravity', '--core', 'upstream-quoted,healthy-core',
      '--antigravity-hide-agents', '--json', '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(applyRes.status, 0, applyRes.stderr);
    const applyData = JSON.parse(applyRes.stdout);
    assert.deepEqual(applyData.hostResults[0].upstreamHiddenCoreConflicts, ['upstream-quoted']);

    // catalog.jsonl must record hidden:true & upstreamHidden:true
    const catLines = fs.readFileSync(path.join(shelfHome, 'catalog.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse);
    const upRow = catLines.find(r => r.name === 'upstream-quoted');
    assert.equal(upRow.hidden, true);
    assert.equal(upRow.upstreamHidden, true);

    // sync --check must exit 1 due to hiddenDrift (core_but_hidden)
    const checkRes = runCliCmd(['sync', '--check', '--user-home', userHome, '--shelf-home', shelfHome]);
    assert.equal(checkRes.status, 1);

    // Add invalid route-rules.json and verify doctor catches catalog-integrity, host-antigravity, and route-rules
    fs.writeFileSync(path.join(shelfHome, 'route-rules.json'), JSON.stringify({
      rules: [{ id: 'broken', pattern: '[invalid', skills: ['nonexistent-skill'] }],
    }), 'utf8');
    const docBad = runCliCmd(['doctor', '--json', '--user-home', userHome, '--shelf-home', shelfHome]);
    assert.equal(docBad.status, 1);
    const badReport = JSON.parse(docBad.stdout);
    assert.equal(badReport.checks.find(c => c.name === 'catalog-integrity').ok, false);
    assert.equal(badReport.checks.find(c => c.name === 'host-antigravity').ok, false);
    assert.equal(badReport.checks.find(c => c.name === 'route-rules').ok, false);

    // Fix config (move upstream-quoted out of Core) and fix route-rules.json -> doctor exits 0
    const fixApply = runCliCmd([
      'apply', '--hosts', 'antigravity', '--core', 'healthy-core',
      '--antigravity-hide-agents', '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(fixApply.status, 0, fixApply.stderr);
    fs.writeFileSync(path.join(shelfHome, 'route-rules.json'), JSON.stringify({
      rules: [{ id: 'ok-rule', pattern: 'upstream', skills: ['upstream-quoted'] }],
    }), 'utf8');
    const docOk = runCliCmd(['doctor', '--json', '--user-home', userHome, '--shelf-home', shelfHome]);
    assert.equal(docOk.status, 0, docOk.stdout + docOk.stderr);
    const okReport = JSON.parse(docOk.stdout);
    assert.equal(okReport.ok, true);
    assert.equal(okReport.checks.find(c => c.name === 'catalog-integrity').ok, true);
    assert.equal(okReport.checks.find(c => c.name === 'route-rules').ok, true);

    // Upstream quoted flag must NEVER have been stripped by apply or restore
    const restoreRes = runCliCmd(['restore', '--purge-home', '--user-home', userHome, '--shelf-home', shelfHome]);
    assert.equal(restoreRes.status, 0, restoreRes.stderr);
    const afterRestore = fs.readFileSync(path.join(agentsSkills, 'upstream-quoted', 'SKILL.md'), 'utf8');
    assert.match(afterRestore, /disable-model-invocation:\s*"true"\s*# upstream only/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('v0.5.0: BM25F + built-in bilingual synonyms work in find & route with intra-rule rerank, zero false positives, and upstreamHidden guard', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shelf-bm25-v050-'));
  try {
    const shelfHome = path.join(root, 'shelf');
    fs.mkdirSync(shelfHome, { recursive: true });

    const skillDefs = [
      ['observability-and-instrumentation', 'OpenTelemetry tracing, Prometheus metrics, and distributed observability instrumentation.', false],
      ['postgres-patterns', 'PostgreSQL schema design, SQL indexing, and slow query optimization.', false],
      ['mysql-patterns', 'MySQL and MariaDB indexing, query tuning, and transaction patterns.', false],
      ['database-migrations', 'Safe zero-downtime database schema migrations and rollback checklists.', false],
      ['scientific-writing', 'Academic manuscript drafting, journal paper editing, and abstract polishing.', false],
      ['prisma-patterns', 'Prisma ORM schema modeling, queries, and connection pooling.', false],
      ['redis-patterns', 'Redis caching patterns, cache stampede prevention, and eviction tuning.', false],
      ['docker-patterns', 'Dockerfile best practices and multi-container Compose workflows.', false],
      ['kubernetes-patterns', 'Kubernetes deployments, Helm charts, and pod debugging.', false],
      ['rust-patterns', 'Rust ownership, async Tokio services, and Cargo workspace conventions.', false],
      ['desktop-e2e-helper', 'Desktop GUI E2E testing automation for native windows.', false],
      ['git-workflow', 'Git branching strategy and commit hygiene workflow.', false],
      ['upstream-secret-redis', 'Redis cluster maintenance reserved for explicit user invocation only.', true],
    ];

    const rows = skillDefs.map(([name, description, upstreamHidden]) => {
      const dir = writeSkill(
        path.join(root, 'skills'),
        name,
        `---\nname: ${name}\ndescription: ${description}\n${upstreamHidden ? 'disable-model-invocation: true\n' : ''}---\n`
      );
      return {
        name,
        tier: 'shelf',
        source: 'agents',
        path: path.join(dir, 'SKILL.md').replace(/\\/g, '/'),
        sha256: name,
        hidden: upstreamHidden,
        ...(upstreamHidden ? { upstreamHidden: true } : {}),
        description,
        tags: [],
      };
    });
    fs.writeFileSync(path.join(shelfHome, 'catalog.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const findTop = q => {
      const res = runCliCmd(['find', q, '--no-sync', '--user-home', root, '--shelf-home', shelfHome]);
      assert.equal(res.status, 0, res.stderr);
      const firstLine = res.stdout.trim().split(/\r?\n/)[0];
      return firstLine ? JSON.parse(firstLine) : null;
    };

    // 1. Out-of-the-box bilingual find WITHOUT manual tags
    assert.equal(findTop('可观测性 链路追踪').name, 'observability-and-instrumentation');
    assert.equal(findTop('论文润色').name, 'scientific-writing');
    assert.equal(findTop('表结构迁移').name, 'database-migrations');
    assert.equal(findTop('migrating databases').name, 'database-migrations');

    const invokeRoute = (prompt, host = 'antigravity', session = 's-bm25') => {
      const payload = host === 'antigravity'
        ? { lastUserInput: prompt, conversationId: session }
        : { prompt, session_id: session };
      const res = spawnSync(process.execPath, [CLI_PATH, 'route', '--host', host, '--shelf-home', shelfHome], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout);
    };

    // 2. Standalone BM25F + bilingual synonym auto-routing WITHOUT route-rules.json or tags
    const otelHit = invokeRoute('帮我配置 OpenTelemetry 可观测性和链路追踪', 'antigravity', 's-otel');
    assert.match(otelHit.injectSteps[0].systemMessage.systemMessage, /observability-and-instrumentation/);

    const prismaHit = invokeRoute('帮我优化 Prisma schema 查询性能', 'codex', 's-prisma');
    assert.match(prismaHit.hookSpecificOutput.additionalContext, /prisma-patterns/);

    // 3. upstreamHidden (user-only) skill NEVER surfaces via fuzzy BM25 auto-routing, ONLY via explicit mention
    const redisFuzzy = invokeRoute('帮我解决 Redis 缓存穿透和缓存雪崩', 'antigravity', 's-redis');
    const redisText = redisFuzzy.injectSteps[0].systemMessage.systemMessage;
    assert.match(redisText, /redis-patterns/);
    assert.doesNotMatch(redisText, /upstream-secret-redis/);
    const redisExplicit = invokeRoute('请按 $upstream-secret-redis 执行维护', 'antigravity', 's-redis');
    assert.match(redisExplicit.injectSteps[0].systemMessage.systemMessage, /upstream-secret-redis/);

    // 4. Generic dev prompts (including git status & Desktop file paths) produce ZERO false positives
    const genericPrompts = [
      '帮我看看 git status 改了哪些文件',
      '把这行代码里的变量名改一下',
      '检查一下 D:\\Desktop\\my-project 这个目录有什么改动',
      '请帮我修一下这个 JSON 文件的格式错误',
      'ok',
      '继续',
    ];
    for (const [idx, gp] of genericPrompts.entries()) {
      assert.deepEqual(invokeRoute(gp, 'antigravity', `s-neg-${idx}`), {}, `Unexpected route hit for generic prompt: ${gp}`);
      assert.deepEqual(invokeRoute(gp, 'claude', `s-neg-c-${idx}`), { continue: true }, `Unexpected claude hit for: ${gp}`);
    }

    // 5. Intra-rule ASCII BM25 reranking inside route-rules.json (MySQL ranks #1 even when listed 2nd)
    fs.writeFileSync(path.join(shelfHome, 'route-rules.json'), JSON.stringify({
      rules: [
        { id: 'db-sql', pattern: '(postgres|mysql|慢查询|索引优化)', skills: ['postgres-patterns', 'mysql-patterns', 'database-migrations'] },
      ],
    }), 'utf8');
    const mysqlHit = invokeRoute('帮我优化 MySQL 慢查询和索引优化', 'antigravity', 's-mysql');
    const mysqlMsg = mysqlHit.injectSteps[0].systemMessage.systemMessage;
    const mysqlItems = JSON.parse(mysqlMsg.split('\n')[1]);
    assert.equal(mysqlItems[0].name, 'mysql-patterns');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('v0.6.0: --install-hooks registers reversible hooks across Codex, Claude, and Antigravity, passes doctor, executes live, and restores cleanly', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shelf-hooks-v060-'));
  try {
    const userHome = path.join(root, 'home');
    const shelfHome = path.join(root, 'shelf');
    const codexHome = path.join(userHome, '.codex');
    const claudeHome = path.join(userHome, '.claude');
    const agentsSkills = path.join(userHome, '.agents', 'skills');
    fs.mkdirSync(path.join(userHome, '.gemini', 'config', 'plugins'), { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(claudeHome, { recursive: true });

    writeSkill(
      agentsSkills,
      'core-base',
      '---\nname: core-base\ndescription: Core base skill.\n---\n'
    );
    writeSkill(
      agentsSkills,
      'observability-and-instrumentation',
      '---\nname: observability-and-instrumentation\ndescription: OpenTelemetry tracing and Prometheus metrics instrumentation.\n---\n'
    );

    // Pre-existing user Codex hooks.json (must preserve SessionStart & existing UserPromptSubmit hook)
    const origCodexHooks = {
      description: 'User custom hooks',
      hooks: {
        SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo session' }] }],
        UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: 'echo user-hook' }] }],
      },
    };
    fs.writeFileSync(path.join(codexHome, 'hooks.json'), JSON.stringify(origCodexHooks, null, 2) + '\n', 'utf8');

    // Pre-existing user Claude settings.json (must preserve model, env, PreToolUse)
    const origClaudeSettings = {
      model: 'claude-sonnet',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo guard' }] }],
      },
    };
    fs.writeFileSync(path.join(claudeHome, 'settings.json'), JSON.stringify(origClaudeSettings, null, 2) + '\n', 'utf8');

    // 1. --dry-run --install-hooks mutates nothing
    const dryRes = runCliCmd([
      'apply', '--core', 'core-base', '--install-hooks', '--dry-run',
      '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(dryRes.status, 0, dryRes.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8')), origCodexHooks);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(claudeHome, 'settings.json'), 'utf8')), origClaudeSettings);
    assert.equal(fs.existsSync(path.join(userHome, '.gemini', 'config', 'plugins', 'skill-shelf', 'hooks.json')), false);

    // 2. apply --install-hooks installs hooks across all 3 hosts and backs up originals
    const applyRes = runCliCmd([
      'apply', '--core', 'core-base', '--install-hooks', '--json',
      '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(applyRes.status, 0, applyRes.stderr);
    const applyData = JSON.parse(applyRes.stdout);
    assert.equal(applyData.installHooks, true);

    const codexHooks = JSON.parse(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8'));
    assert.equal(codexHooks.description, 'User custom hooks');
    assert.equal(codexHooks.hooks.SessionStart.length, 1);
    assert.equal(codexHooks.hooks.UserPromptSubmit.length, 2);
    assert.equal(codexHooks.hooks.UserPromptSubmit[0].hooks[0].command, 'echo user-hook');
    const codexCmd = codexHooks.hooks.UserPromptSubmit[1].hooks[0].command;
    assert.match(codexCmd, /skill-shelf\.mjs"\s+route\s+--host\s+codex/);

    const claudeSettings = JSON.parse(fs.readFileSync(path.join(claudeHome, 'settings.json'), 'utf8'));
    assert.equal(claudeSettings.model, 'claude-sonnet');
    assert.equal(claudeSettings.hooks.PreToolUse.length, 1);
    assert.equal(claudeSettings.hooks.UserPromptSubmit.length, 1);
    const claudeCmd = claudeSettings.hooks.UserPromptSubmit[0].hooks[0].command;
    assert.match(claudeCmd, /skill-shelf\.mjs"\s+route\s+--host\s+claude/);

    const agHooksPath = path.join(userHome, '.gemini', 'config', 'plugins', 'skill-shelf', 'hooks.json');
    const agHooks = JSON.parse(fs.readFileSync(agHooksPath, 'utf8'));
    const agCmd = agHooks['agent-skill-shelf-router'].PreInvocation[0].command;
    assert.match(agCmd, /skill-shelf\.mjs"\s+route\s+--host\s+antigravity/);

    // 3. Re-running apply is strictly idempotent (no duplicate hook entries)
    const reapplyRes = runCliCmd([
      'apply', '--core', 'core-base', '--install-hooks',
      '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(reapplyRes.status, 0, reapplyRes.stderr);
    const codexHooksAfterReapply = JSON.parse(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8'));
    assert.equal(codexHooksAfterReapply.hooks.UserPromptSubmit.length, 2);

    // 4. Execute each registered hook command live (matching runtime argv)
    const runtimeCli = path.join(shelfHome, 'runtime', 'bin', 'skill-shelf.mjs');
    const liveAg = spawnSync(process.execPath, [runtimeCli, 'route', '--host', 'antigravity', '--shelf-home', shelfHome], {
      input: JSON.stringify({ lastUserInput: '帮我配置 OpenTelemetry 可观测性和链路追踪', conversationId: 'live-ag' }),
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(liveAg.status, 0, liveAg.stderr);
    assert.match(JSON.parse(liveAg.stdout).injectSteps[0].systemMessage.systemMessage, /observability-and-instrumentation/);

    const liveCodex = spawnSync(process.execPath, [runtimeCli, 'route', '--host', 'codex', '--shelf-home', shelfHome], {
      input: JSON.stringify({ prompt: '帮我配置 OpenTelemetry 可观测性和链路追踪', session_id: 'live-codex' }),
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(liveCodex.status, 0, liveCodex.stderr);
    assert.match(JSON.parse(liveCodex.stdout).hookSpecificOutput.additionalContext, /observability-and-instrumentation/);

    // 5. doctor verifies prompt-hooks and catches missing hook file
    const docOk = runCliCmd(['doctor', '--json', '--user-home', userHome, '--shelf-home', shelfHome]);
    assert.equal(docOk.status, 0, docOk.stdout + docOk.stderr);
    const docOkData = JSON.parse(docOk.stdout);
    assert.equal(docOkData.checks.find(c => c.name === 'prompt-hooks').ok, true);

    fs.rmSync(agHooksPath, { force: true });
    const docMissing = runCliCmd(['doctor', '--json', '--user-home', userHome, '--shelf-home', shelfHome]);
    assert.equal(docMissing.status, 1);
    assert.equal(JSON.parse(docMissing.stdout).checks.find(c => c.name === 'prompt-hooks').ok, false);

    // 6. apply --no-install-hooks cleanly removes managed hooks while preserving user hooks/settings
    const removeRes = runCliCmd([
      'apply', '--core', 'core-base', '--no-install-hooks',
      '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(removeRes.status, 0, removeRes.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8')), origCodexHooks);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(claudeHome, 'settings.json'), 'utf8')), origClaudeSettings);
    assert.equal(fs.existsSync(agHooksPath), false);

    // 7. Re-install hooks, then test brand-new file creation cleanup on restore
    fs.rmSync(path.join(codexHome, 'hooks.json'), { force: true });
    const reinstallRes = runCliCmd([
      'apply', '--core', 'core-base', '--install-hooks',
      '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(reinstallRes.status, 0, reinstallRes.stderr);
    assert.equal(fs.existsSync(path.join(codexHome, 'hooks.json')), true);

    const restoreRes = runCliCmd([
      'restore', '--purge-home', '--user-home', userHome, '--shelf-home', shelfHome,
    ]);
    assert.equal(restoreRes.status, 0, restoreRes.stderr);
    // File created from scratch by --install-hooks is deleted cleanly on restore
    assert.equal(fs.existsSync(path.join(codexHome, 'hooks.json')), false);
    // Pre-existing Claude settings.json is preserved verbatim with managed hook removed
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(claudeHome, 'settings.json'), 'utf8')), origClaudeSettings);
    assert.equal(fs.existsSync(path.join(userHome, '.gemini', 'config', 'plugins', 'skill-shelf')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
