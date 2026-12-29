/**
 * Zero-dependency BM25F + bilingual synonym search engine shared by
 * `skill-shelf find` (src/search.mjs) and `skill-shelf route` (src/route.mjs).
 *
 * Design goals:
 * - Pure Node.js ESM, zero external packages, zero LLM calls, <5 ms index build.
 * - WeakMap-cached BM25F index per catalog array reference.
 * - Separate precision thresholds for `route` (auto-hook) vs `find` (interactive CLI).
 */

export const GENERIC_TOKENS = new Set([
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
  'skill', 'skills', 'hook', 'hooks', 'prompt', 'chat', 'task', 'feature', 'function',
  'patterns', 'pattern', 'workflow', 'workflows', 'guide', 'best', 'practice', 'practices',
  'agent', 'agents', 'dev', 'development', 'setup', 'manage', 'management', 'review',
  'audit', 'clean', 'change', 'changes', 'log', 'logs', 'name', 'variable',
  'git', 'status', 'diff', 'commit', 'branch', 'json', 'yaml', 'html', 'css', 'text',
  'string', 'array', 'table', 'image', 'path', 'folder', 'dir', 'line', 'lines',
  'desktop', 'download', 'downloads', 'documents',
]);

/**
 * Built-in generic bilingual (Chinese <-> English) synonym expansion rules.
 * Every rule targets specialist technical or domain phrases (never generic words
 * like "file/fix/error") so it is safe for both auto-routing hooks and CLI search.
 */
export const BILINGUAL_SYNONYMS = [
  // Academic / scientific writing
  { pattern: /(写论文|改论文|论文润色|学术论文|学位论文|毕业论文|开题报告|期刊投稿|sci论文|核心期刊|中英文摘要|实验章节|方法章节|讨论章节)/i, tokens: ['academic', 'scientific', 'writing', 'manuscript', 'paper'] },
  { pattern: /(参考文献|引文|核对引用|检查引用|bibtex|\.bib\b)/i, tokens: ['citation', 'bibtex'] },
  { pattern: /(文献综述|系统综述|literature\s*review)/i, tokens: ['literature', 'scientific'] },
  { pattern: /(审稿意见|回复审稿|逐条回复|rebuttal|大修|小修|拒稿修改|同行评审)/i, tokens: ['peer', 'rebuttal', 'manuscript', 'evaluation'] },
  { pattern: /(期刊模板|投稿模板|latex\s*模板|overleaf|ieee|elsevier|springer|mdpi)/i, tokens: ['venue', 'templates', 'latex', 'manuscript'] },
  { pattern: /(pubmed|生物医学文献|医学文献库)/i, tokens: ['pubmed', 'scientific'] },
  { pattern: /(专利检索|uspto|美国专利)/i, tokens: ['uspto', 'patent', 'scientific'] },

  // Engineering discipline & process workflows
  { pattern: /(约束驱动|硬约束|契约驱动|不变量驱动|constraint[\s-]*driven)/i, tokens: ['constraint', 'driven', 'contract', 'invariant'] },
  { pattern: /(质疑驱动|证伪驱动|反证驱动|doubt[\s-]*driven)/i, tokens: ['doubt', 'driven', 'falsification'] },
  { pattern: /(废弃迁移|平滑迁移|接口迁移|渐进迁移|版本迁移|下线迁移|deprecation)/i, tokens: ['deprecation', 'migration', 'backward'] },
  { pattern: /(可观测性|链路追踪|分布式追踪|指标埋点|opentelemetry|\botel\b|prometheus|grafana|jaeger|tracing)/i, tokens: ['observability', 'instrumentation', 'telemetry', 'tracing', 'metrics'] },
  { pattern: /(举证验证|证据链验证|拿出证据|prove[\s-]*it)/i, tokens: ['prove', 'verification', 'evidence'] },
  { pattern: /(系统排错|根因排查|疑难排错|定位根因|复现排查|diagnosing[\s-]*bugs)/i, tokens: ['diagnosing', 'bugs', 'rootcause', 'debugging'] },
  { pattern: /(头脑风暴|方案发散|创意发散|思路发散|brainstorm)/i, tokens: ['brainstorming', 'ideation'] },
  { pattern: /(代码简化|重构清理|去冗余|精简代码)/i, tokens: ['simplification', 'refactor'] },
  { pattern: /(合并冲突|rebase\s*冲突|解决冲突|merge\s*conflict)/i, tokens: ['resolving', 'merge', 'conflicts'] },
  { pattern: /(代码审查|code\s*review|pr\s*review|评审pr)/i, tokens: ['code', 'review', 'pr'] },
  { pattern: /(安全审计|漏洞扫描|安全审查|\bowasp\b|sql注入|\bxss\b|csrf)/i, tokens: ['security', 'owasp', 'vulnerability'] },

  // Languages & backend/frontend frameworks
  { pattern: /(后端架构|服务端架构|后端最佳实践|接口规范|restful|api\s*设计|接口设计)/i, tokens: ['backend', 'api', 'architecture'] },
  { pattern: /(\bgolang\b|\bgo\s*(语言|并发|服务|测试|协程)|goroutine)/i, tokens: ['golang', 'goroutine'] },
  { pattern: /(\brust\b|\bcargo\b|\btokio\b|生命周期.*借用|借用检查)/i, tokens: ['rust', 'cargo', 'tokio'] },
  { pattern: /(\bfastapi\b|\bpydantic\b|\buvicorn\b)/i, tokens: ['fastapi', 'pydantic'] },
  { pattern: /(\bdjango\b|\bdrf\b|django\s*rest|celery)/i, tokens: ['django', 'celery'] },
  { pattern: /(\bspring\s*boot\b|\bspringboot\b|\bmybatis\b|\bquarkus\b|\bjpa\b)/i, tokens: ['springboot', 'mybatis', 'quarkus', 'jpa', 'java'] },
  { pattern: /(\blaravel\b|\beloquent\b)/i, tokens: ['laravel', 'eloquent', 'php'] },
  { pattern: /(\brails\b|ruby\s*on\s*rails)/i, tokens: ['rails', 'ruby'] },
  { pattern: /(\bnestjs\b|\bnest\.js\b)/i, tokens: ['nestjs', 'typescript'] },
  { pattern: /(\bvue\b|\bvue3\b|\bnuxt\b|\bnuxt4\b|\bpinia\b)/i, tokens: ['vue', 'nuxt'] },
  { pattern: /(\breact\b|next\.js|\bnextjs\b|\bturbopack\b|react\s*native)/i, tokens: ['react', 'nextjs', 'turbopack'] },
  { pattern: /(\bangular\b|\brxjs\b)/i, tokens: ['angular', 'typescript'] },
  { pattern: /(\bvite\b|\bvitest\b)/i, tokens: ['vite', 'vitest', 'frontend'] },
  { pattern: /(\bbun\b|bun\s*runtime)/i, tokens: ['bun', 'runtime'] },
  { pattern: /(\bc#\b|\.net\s*\d*|\bdotnet\b|\.csproj\b|\bwpf\b|\bf#\b)/i, tokens: ['dotnet', 'csharp', 'fsharp'] },
  { pattern: /(\bc\+\+\b|\bcpp\b|\bcmake\b)/i, tokens: ['cpp', 'cmake'] },
  { pattern: /(\bflutter\b|\bdart\b)/i, tokens: ['flutter', 'dart'] },
  { pattern: /(\bswiftui\b|\bswift\b|\bxcode\b|\bios\s*app\b|ios模拟器)/i, tokens: ['swiftui', 'swift', 'ios'] },
  { pattern: /(\bkotlin\b|jetpack\s*compose|coroutines|\bktor\b)/i, tokens: ['kotlin', 'coroutines', 'ktor', 'android'] },

  // Data, databases, infrastructure & DevOps
  { pattern: /(postgres(ql)?|\bpg\b)/i, tokens: ['postgres', 'postgresql', 'database'] },
  { pattern: /(mysql|mariadb)/i, tokens: ['mysql', 'mariadb', 'database'] },
  { pattern: /(慢查询|索引优化|sql\s*(优化|调优))/i, tokens: ['sql', 'query', 'index'] },
  { pattern: /(表结构迁移|数据库迁移|schema\s*migrat)/i, tokens: ['database', 'migrations'] },
  { pattern: /(\bprisma\b|prisma\s*schema)/i, tokens: ['prisma', 'orm', 'database'] },
  { pattern: /(\bredis\b|缓存穿透|缓存击穿|缓存雪崩)/i, tokens: ['redis', 'caching'] },
  { pattern: /(\bclickhouse\b|列式存储|olap)/i, tokens: ['clickhouse', 'olap'] },
  { pattern: /(\bdocker\b|dockerfile|容器编排|镜像打包|docker\s*compose)/i, tokens: ['docker', 'container'] },
  { pattern: /(\bk8s\b|kubernetes|\bhelm\b|ingress|pod\s*排查)/i, tokens: ['kubernetes', 'k8s'] },
  { pattern: /(github\s*actions|github\s*工作流|\bgh\s*cli\b|分支策略|提交规范|git\s*工作流|pre-commit)/i, tokens: ['github', 'git', 'workflow'] },

  // AI / ML / MCP / Evaluation
  { pattern: /(\bpytorch\b|模型训练|深度学习|微调|finetune|fine-tune)/i, tokens: ['pytorch', 'ml', 'training'] },
  { pattern: /(提示词缓存|prompt\s*cach|token\s*预算|上下文预算)/i, tokens: ['prompt', 'caching', 'token', 'budget'] },
  { pattern: /(写(一个)?\s*mcp|开发\s*mcp|构建\s*mcp|mcp\s*server|mcp\s*app|mcpb|打包\s*mcp)/i, tokens: ['mcp', 'mcpb', 'server'] },
  { pattern: /(评估框架|评测集|回归测试.*ai|eval\s*harness|llm\s*评测)/i, tokens: ['eval', 'harness', 'benchmark', 'regression'] },

  // CAD, 3D, Media, Docs, Accessibility & Testing
  { pattern: /(cad\s*(绘图|制图|出图|画图)|机械制图|工程制图|\bdwg\b|\bdxf\b)/i, tokens: ['cad', 'drafting', 'dwg', 'dxf'] },
  { pattern: /(\bblender\b|\.blend\b)/i, tokens: ['blender', '3d'] },
  { pattern: /(\bglsl\b|\bhlsl\b|\bwgsl\b|shader|着色器|片元着色器|顶点着色器|raymarch)/i, tokens: ['glsl', 'shader', 'raymarch'] },
  { pattern: /(\bobsidian\b|双链笔记|dataview|obsidian\s*canvas|json\s*canvas)/i, tokens: ['obsidian', 'vault', 'canvas'] },
  { pattern: /(\bppt\b|\bpptx\b|幻灯片|演示文稿|slide\s*deck)/i, tokens: ['ppt', 'pptx', 'slides'] },
  { pattern: /(信息图|infographic|封面图|文章配图|知识卡片)/i, tokens: ['infographic', 'cover', 'illustration'] },
  { pattern: /(中后台|后台管理(系统|页面|界面)|管理后台|admin\s*(panel|dashboard|console)|\bcrm\b|\berp\b)/i, tokens: ['admin', 'dashboard', 'enterprise'] },
  { pattern: /(无障碍|可访问性|\ba11y\b|wcag)/i, tokens: ['accessibility', 'a11y', 'wcag'] },
  { pattern: /(国际化|多语言|本地化|\bi18n\b|\bl10n\b)/i, tokens: ['i18n', 'localization'] },
  { pattern: /(搜索引擎优化|\bseo\b)/i, tokens: ['seo', 'search'] },
  { pattern: /(\bremotion\b|程序化视频|动效片头)/i, tokens: ['remotion', 'video', 'animation'] },
  { pattern: /(网页抓取|数据采集|爬虫|web\s*scraper)/i, tokens: ['scraper', 'scrape'] },
  { pattern: /(markdown\s*转\s*pdf|md\s*转\s*pdf|导出.*pdf)/i, tokens: ['pdf', 'markdown'] },
  { pattern: /(端到端测试|e2e\s*测试|playwright|浏览器自动化|自动化截图|页面回归)/i, tokens: ['e2e', 'playwright', 'browser', 'qa'] },
  { pattern: /(写单测|单元测试|补单测|tdd\s*流程|测试驱动开发)/i, tokens: ['tdd', 'testing'] },
];

const CJK_STOP_BIGRAMS = new Set([
  '帮我', '一下', '这个', '那个', '怎么', '什么', '可以', '需要', '进行', '使用',
  '一个', '一些', '我们', '你们', '他们', '已经', '现在', '目前', '如何', '为什么',
  '没有', '不是', '就是', '如果', '因为', '所以', '或者', '以及', '关于', '通过',
  '用于', '适用', '支持', '提供', '包含', '包括', '生成', '创建', '修改', '查看',
  '检查', '处理', '分析', '完成', '实现', '相关', '内容', '文件', '代码', '问题',
  '工具', '方法', '方式', '方案', '系统', '项目', '功能', '技能', '任务', '流程',
]);

/**
 * Lightweight English suffix stemmer (zero external dependencies).
 * @param {string} token
 * @returns {string}
 */
export function stemEnglish(token) {
  if (!token || token.length < 5 || !/^[a-z]+$/.test(token)) return token;
  if (token.endsWith('ies') && token.length > 5) return token.slice(0, -3) + 'y';
  if (token.endsWith('ing') && token.length > 6) return token.slice(0, -3);
  if (token.endsWith('ied') && token.length > 5) return token.slice(0, -3) + 'y';
  if (token.endsWith('ed') && token.length > 5) return token.slice(0, -2);
  if (token.endsWith('es') && token.length > 5 && /(shes|ches|xes|zes|sses)$/.test(token)) {
    return token.slice(0, -2);
  }
  if (
    token.endsWith('s') &&
    !token.endsWith('ss') &&
    !token.endsWith('us') &&
    !token.endsWith('is') &&
    token.length > 4
  ) {
    return token.slice(0, -1);
  }
  return token;
}

/**
 * Tokenize text into normalized ASCII slugs/parts, English stems, and CJK bigrams.
 * @param {string} text
 * @param {{ includeCjkBigrams?: boolean, filterGeneric?: boolean }} [options]
 * @returns {string[]}
 */
export function tokenizeText(text, { includeCjkBigrams = true, filterGeneric = false } = {}) {
  const lower = String(text || '').toLowerCase();
  const tokens = [];

  const asciiMatches = lower.match(/[a-z0-9][a-z0-9+#._-]{1,}/g) || [];
  for (const raw of asciiMatches) {
    const clean = raw.replace(/^[._-]+|[._-]+$/g, '');
    if (!clean) continue;
    const parts = clean.split(/[._/-]+/).filter(Boolean);
    const candidates = parts.length > 1 ? [clean, ...parts] : [clean];
    for (const tok of candidates) {
      if (tok.length < 2) continue;
      if (/^\d+$/.test(tok)) continue;
      if (filterGeneric && GENERIC_TOKENS.has(tok)) continue;
      tokens.push(tok);
      const stemmed = stemEnglish(tok);
      if (stemmed !== tok && stemmed.length >= 3 && !(filterGeneric && GENERIC_TOKENS.has(stemmed))) {
        tokens.push(stemmed);
      }
    }
  }

  if (includeCjkBigrams) {
    const cjkRuns = lower.match(/[\u4e00-\u9fff\u3400-\u4dbf]{2,}/g) || [];
    for (const run of cjkRuns) {
      for (let i = 0; i < run.length - 1; i++) {
        const bg = run.slice(i, i + 2);
        if (filterGeneric && CJK_STOP_BIGRAMS.has(bg)) continue;
        tokens.push(bg);
      }
    }
  }

  return tokens;
}

/**
 * Expand a query string with built-in bilingual synonym rules and normalized tokenization.
 * @param {string} prompt
 * @param {{ filterGeneric?: boolean }} [options]
 * @returns {{ rawTokens: string[], synonymTokens: string[], allTokens: string[] }}
 */
export function expandQuery(prompt, { filterGeneric = false } = {}) {
  const text = String(prompt || '');
  const rawTokens = tokenizeText(text, { includeCjkBigrams: true, filterGeneric });
  const synonymTokens = [];

  for (const rule of BILINGUAL_SYNONYMS) {
    if (rule.pattern.test(text)) {
      for (const tok of rule.tokens) {
        const lower = tok.toLowerCase();
        if (filterGeneric && GENERIC_TOKENS.has(lower)) continue;
        synonymTokens.push(lower);
        const stemmed = stemEnglish(lower);
        if (stemmed !== lower && stemmed.length >= 3 && !(filterGeneric && GENERIC_TOKENS.has(stemmed))) {
          synonymTokens.push(stemmed);
        }
      }
    }
  }

  const rawSet = new Set(rawTokens);
  const synSet = new Set(synonymTokens);
  const allSet = new Set([...rawSet, ...synSet]);
  return {
    rawTokens: [...rawSet],
    synonymTokens: [...synSet],
    allTokens: [...allSet],
  };
}

function countTermFreqs(tokens) {
  const map = new Map();
  for (const t of tokens) {
    map.set(t, (map.get(t) || 0) + 1);
  }
  return map;
}

const INDEX_CACHE = new WeakMap();

/**
 * Build (or reuse cached) BM25F index over a catalog array of { name, tags, description, ... }.
 * @param {Array<object>} catalog
 */
export function getOrBuildBm25Index(catalog) {
  if (!Array.isArray(catalog)) return null;
  const cached = INDEX_CACHE.get(catalog);
  if (cached && cached.size === catalog.length) return cached;

  const N = catalog.length;
  const docs = new Array(N);
  const df = new Map();
  let totalNameLen = 0;
  let totalTagsLen = 0;
  let totalDescLen = 0;

  for (let i = 0; i < N; i++) {
    const row = catalog[i] || {};
    const nameTokens = tokenizeText(row.name || '', { includeCjkBigrams: true, filterGeneric: false });
    const tagsText = Array.isArray(row.tags) ? row.tags.join(' ') : '';
    const tagsTokens = tokenizeText(tagsText, { includeCjkBigrams: true, filterGeneric: false });
    const descTokens = tokenizeText(row.description || '', { includeCjkBigrams: true, filterGeneric: false });

    const nameTf = countTermFreqs(nameTokens);
    const tagsTf = countTermFreqs(tagsTokens);
    const descTf = countTermFreqs(descTokens);

    totalNameLen += nameTokens.length || 1;
    totalTagsLen += tagsTokens.length || 1;
    totalDescLen += descTokens.length || 1;

    const docUnique = new Set([...nameTf.keys(), ...tagsTf.keys(), ...descTf.keys()]);
    for (const term of docUnique) {
      df.set(term, (df.get(term) || 0) + 1);
    }

    docs[i] = {
      row,
      nameLen: nameTokens.length || 1,
      tagsLen: tagsTokens.length || 1,
      descLen: descTokens.length || 1,
      nameTf,
      tagsTf,
      descTf,
    };
  }

  const avgNameLen = N > 0 ? totalNameLen / N : 1;
  const avgTagsLen = N > 0 ? totalTagsLen / N : 1;
  const avgDescLen = N > 0 ? totalDescLen / N : 1;
  const idf = new Map();
  for (const [term, freq] of df.entries()) {
    idf.set(term, Math.log(1 + (N - freq + 0.5) / (freq + 0.5)));
  }

  const index = { size: N, N, docs, idf, avgNameLen, avgTagsLen, avgDescLen };
  INDEX_CACHE.set(catalog, index);
  return index;
}

/**
 * Compute BM25F score for a single indexed document against query terms.
 * @param {object} doc
 * @param {string[]} queryTerms
 * @param {object} index
 * @param {object} [options]
 */
export function scoreDocumentBm25(doc, queryTerms, index, {
  k1 = 1.2,
  bName = 0.5,
  bTags = 0.5,
  bDesc = 0.75,
  nameWeight = 3.2,
  tagsWeight = 2.6,
  descWeight = 1.0,
  synonymSet = null,
  synonymDiscount = 0.85,
} = {}) {
  let score = 0;
  let nameHits = 0;
  let tagsHits = 0;
  let descHits = 0;
  let matchedTerms = 0;
  let maxHitIdf = 0;

  for (const term of queryTerms) {
    const termIdf = index.idf.get(term);
    if (!termIdf) continue;

    const tfName = doc.nameTf.get(term) || 0;
    const tfTags = doc.tagsTf.get(term) || 0;
    const tfDesc = doc.descTf.get(term) || 0;
    if (tfName === 0 && tfTags === 0 && tfDesc === 0) continue;

    const weightMult = synonymSet && synonymSet.has(term) ? synonymDiscount : 1.0;
    let termScore = 0;
    if (tfName > 0) {
      const normName = (tfName * (k1 + 1)) / (tfName + k1 * (1 - bName + bName * (doc.nameLen / index.avgNameLen)));
      termScore += nameWeight * termIdf * normName;
      nameHits += 1;
    }
    if (tfTags > 0) {
      const normTags = (tfTags * (k1 + 1)) / (tfTags + k1 * (1 - bTags + bTags * (doc.tagsLen / index.avgTagsLen)));
      termScore += tagsWeight * termIdf * normTags;
      tagsHits += 1;
    }
    if (tfDesc > 0) {
      const normDesc = (tfDesc * (k1 + 1)) / (tfDesc + k1 * (1 - bDesc + bDesc * (doc.descLen / index.avgDescLen)));
      termScore += descWeight * termIdf * normDesc;
      descHits += 1;
    }

    score += termScore * weightMult;
    matchedTerms += 1;
    if (termIdf > maxHitIdf) maxHitIdf = termIdf;
  }

  return { score, nameHits, tagsHits, descHits, matchedTerms, maxHitIdf };
}
