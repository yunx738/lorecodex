/**
 * LoreCodex ↔ Story Oracle (`yunx738/story-oracle` + `yunx738/story-oracle-outline`)
 * + `Fate-Director` + `SillyTavern-Auto-Rewrite` Pure Read-Only Canon & Style Provider.
 *
 * Responsibilities (strictly retrieval & context assembly — NEVER writes outlines, NEVER injects UI
 * into Story Oracle, and NEVER monkey-patches Story Oracle internals):
 *  1. Read & parse active `${name2}-剧情指导` entries (`<arc_outline>`, `<volume_outline>`, `<plot_outline>`)
 *     — preferring `globalThis.StoryOracleOutlineAPI.getActivePlotGuides()` when installed, with native
 *     TavernHelper / ST world-info fallback — so main-chat retrieval stays aligned with the current chapter.
 *  2. Read `Fate-Director` active arc metadata (`activeArc.stageIndex ?? activeArc.currentBeatIdx ?? 0`).
 *  3. Format the plain-Chinese canon progress, upcoming non-conflict summary, and original author writing-style
 *     packet (`buildOracleOrchestrationXml`) and expose it via `window.__ST_CONTEXT_PROVIDERS__`.
 */

import { isOrderAllowed, normalizeOrder, stripMarkup } from './engine/core_utils.js';
import { deriveCorpusAuthorStyle, extractLookaheadHorizon, isLoreWorldbookArc } from './engine/author_style.js';
import { canonPage } from './engine/role_wiki.js';

const PLOT_ENTRY_RE = /^剧情指导(?:\d+)?$/;
const NATURAL_LANGUAGE_RULE = '大纲与正文表述使用贴合故事背景的自然语言，避免出现网络黑话、圈层术语或评论腔套话（除非角色自身设定原本就使用这类词汇）。';

export function normalizeLookaheadSteps(val, fallback = 2) {
    if (val === '' || val === null || val === undefined) return fallback;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 1) return fallback;
    return Math.min(8, Math.floor(n));
}

function parseWindowBound(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.floor(n);
}

function buildDirectorBrief(rawText, maxChars = 360) {
    const limit = Math.min(1200, Math.max(80, Math.floor(Number(maxChars) || 360)));
    const clean = stripMarkup(typeof rawText === 'string' ? rawText : String(rawText?.text || ''))
        .replace(/\s+/g, ' ')
        .trim();
    if (!clean) return null;
    let excerpt = clean;
    if (clean.length > limit) {
        const sep = ' … ';
        const usable = Math.max(40, limit - sep.length);
        const headLen = Math.ceil(usable * 0.6);
        const tailLen = Math.max(0, usable - headLen);
        excerpt = `${clean.slice(0, headLen).trim()}${sep}${tailLen > 0 ? clean.slice(clean.length - tailLen).trim() : ''}`;
    }
    return {
        excerpt: excerpt.slice(0, limit),
        forDirectorOnly: true,
        sourceChars: clean.length,
        truncated: clean.length > limit,
    };
}

function scanOutlineTags(text) {
    const src = String(text ?? '');
    const tags = [];
    const pattern = /<(\/?)([a-z_][a-z0-9_-]*)(?=[\s/>]|$)/gi;
    let match;
    while ((match = pattern.exec(src))) {
        const nameEnd = pattern.lastIndex;
        let end = nameEnd;
        let quote = '';
        for (; end < src.length; end++) {
            const ch = src[end];
            if (quote) {
                if (ch === quote) quote = '';
            } else if (ch === '"' || ch === "'") {
                quote = ch;
            } else if (ch === '>' || ch === '<') {
                break;
            }
        }
        const terminated = src[end] === '>';
        const tail = src.slice(nameEnd, end);
        const closing = match[1] === '/';
        tags.push({
            name: match[2],
            closing,
            start: match.index,
            nameEnd,
            end: terminated ? end + 1 : nameEnd,
            complete: terminated && (closing ? /^\s*$/.test(tail) : !tail || /^\s/.test(tail) || /^\/\s*$/.test(tail)),
            selfClosing: terminated && /\/\s*$/.test(tail),
        });
        pattern.lastIndex = terminated ? end + 1 : nameEnd;
    }
    return tags;
}

function lastCompleteBlock(text, tags) {
    let opening = null;
    let last = null;
    for (const tag of tags) {
        if (!tag.complete || tag.selfClosing) return null;
        if (tag.closing) {
            if (!opening) return null;
            last = text.slice(opening.start, tag.end);
            opening = null;
        } else {
            if (opening) return null;
            opening = tag;
        }
    }
    return opening ? null : last;
}

export function extractTagNameFromTemplate(template) {
    if (typeof template !== 'string') return null;
    const tags = scanOutlineTags(template);
    for (const tag of tags) {
        if (tag.closing) continue;
        if (tag.name.toLowerCase() === 'pre' || tag.name.toLowerCase() === 'think') continue;
        const sameName = tags.filter((item) => item.name.toLowerCase() === tag.name.toLowerCase());
        if (lastCompleteBlock(template, sameName) !== null) return tag.name;
    }
    return null;
}

export function extractTagContentFromEnd(text, tagName = 'plot_outline') {
    if (typeof text !== 'string' || typeof tagName !== 'string' || !tagName.trim()) return null;
    const tags = scanOutlineTags(text).filter((tag) => tag.name.toLowerCase() === tagName.toLowerCase());
    return lastCompleteBlock(text, tags);
}

function outlineTierPriority(tagName) {
    const low = String(tagName || '').toLowerCase();
    if (low === 'arc_outline') return 1;
    if (low === 'volume_outline') return 2;
    return 3;
}

function outlineTierLabel(tier) {
    if (tier === 1) return '篇章总纲';
    if (tier === 2) return '本卷大纲';
    return '本章安排';
}

function entryNumber(entry) {
    if (entry?.comment === '剧情指导') return 1;
    const n = Number(String(entry?.comment || '').slice('剧情指导'.length));
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function getPlotEntriesSorted(entries) {
    return (Array.isArray(entries) ? entries : [])
        .filter((e) => typeof e?.comment === 'string' && PLOT_ENTRY_RE.test(e.comment))
        .sort((a, b) => entryNumber(a) - entryNumber(b));
}

export function parsePlotGuideContent(content, fallbackTagName = 'plot_outline', meta = {}) {
    const raw = String(content ?? '').trim();
    if (!raw) return null;
    const detectedTag = extractTagNameFromTemplate(raw) || fallbackTagName || 'plot_outline';
    const body = extractTagContentFromEnd(raw, detectedTag) || raw;
    const innerBody = body
        .replace(new RegExp(`^\\s*<${detectedTag}(?:\\s[^>]*)?>`, 'i'), '')
        .replace(new RegExp(`<\\/${detectedTag}\\s*>\\s*$`, 'i'), '')
        .trim();
    const escapedTag = detectedTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    const extractSections = (...headingPatterns) => {
        const found = [];
        for (const pat of headingPatterns) {
            const re = new RegExp(`(?:^##\\s*[^\\n]*(?:${pat})[^\\n]*|^【[^】\\n]*(?:${pat})[^】\\n]*】)\\n([\\s\\S]*?)(?=^##\\s|^【[^】\\n]+】\\s*\\n|<\\/${escapedTag}>|$)`, 'gim');
            let m;
            while ((m = re.exec(body))) {
                const cleaned = m[1].replace(/^━+\s*$/gm, '').trim();
                if (cleaned && !found.includes(cleaned)) found.push(cleaned);
            }
        }
        return found.join('\n\n').trim();
    };

    const chapterHeader = extractSections(
        '当前章节',
        '世界状态快照|WORLD STATE SNAPSHOT',
        '作品基调|文学基因',
        '第[^\\n]{1,12}卷[：:]',
        '第[^\\n]{1,12}篇[：:]',
    );

    const mustBeats = extractSections(
        '必须触发事件|\\bMUST\\b',
        '世界自转推进表|WORLD CLOCK',
        '开场自然切入|热切入|HOT DROP',
        '线索脉络|线索逻辑|CLUE LOGIC',
        '收尾的基本条件|章节完结|阶段收尾|破局与分支|结局矩阵|ENDING MATRIX',
        '十章',
        '女主状态追踪|重点人物心理|核心角色心理|CHARACTER METRICS|HEROINE METRICS',
        '五卷',
        '主线目标|战略|MACRO GOALS',
    );

    const shouldBeats = extractSections(
        '建议触发事件|\\bSHOULD\\b',
        '互动反馈|动态响应|DYNAMIC RESPONSE',
        '人物动机|动机矩阵|MOTIVATION MATRIX',
        '核心事务|核心冲突',
        '重点人物分批|人物梯度|图鉴',
        '长期连贯|宏观',
    );

    const gmHidden = extractSections(
        'GM专用',
        'GM\\s*知识库|FORBIDDEN LAYER',
        '走向分岔|结局锁定',
        '暗线|UNDERCURRENT',
        '隐秘内情|秘密|SECRETS',
    );

    const hooks = extractSections(
        '悬念',
        '开场画面|入场状态|ENTRY STATE',
    );

    const forbidden = innerBody
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => /(?:严禁|禁止|不得|不要)/.test(l))
        .slice(0, 8);

    const summarySource = mustBeats || chapterHeader || innerBody;
    const summary = summarySource
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !/^\|[-\s|]+\|$/.test(l))
        .slice(0, 6)
        .join(' ')
        .slice(0, 320);

    const tier = outlineTierPriority(detectedTag);
    const hintParts = [];
    if (chapterHeader) {
        const chapLines = chapterHeader
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l && !l.startsWith('【题材与表达') && !l.startsWith('【硬性排除'))
            .slice(0, 3)
            .join(' | ');
        if (chapLines) hintParts.push(chapLines.slice(0, 130));
    }
    if (mustBeats) {
        const beatLines = mustBeats
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => /^(\|\s*(?:M|T|C)\d+|◆\s*第|•\s*【第|\d+[.)]|[-•*])/i.test(l) && !/^\|[-\s|]+\|$/.test(l))
            .slice(0, 5)
            .map((l) => l.replace(/^\|\s*|\s*\|$/g, '').replace(/\s*\|\s*/g, '：'));
        if (beatLines.length) hintParts.push(beatLines.join('；'));
    }
    if (!hintParts.length && summary) {
        hintParts.push(summary.slice(0, 220));
    }
    const compactRetrievalHint = `[${outlineTierLabel(tier)}] ${hintParts.join(' · ')}`.trim().slice(0, 340);

    return {
        bookName: String(meta.bookName || ''),
        ...(meta.uid !== undefined ? { uid: meta.uid } : {}),
        comment: String(meta.comment || '剧情指导'),
        tagName: detectedTag,
        tier,
        isSandboxDirector: /世界运行基本原则|SANDBOX DOCTRINE|世界自转推进表|GM\s*知识库/i.test(body),
        content: body,
        summary,
        forbidden,
        ...(chapterHeader ? { chapterHeader } : {}),
        ...(mustBeats ? { mustBeats } : {}),
        ...(shouldBeats ? { shouldBeats } : {}),
        ...(gmHidden ? { gmHidden } : {}),
        ...(hooks ? { hooks } : {}),
        compactRetrievalHint,
    };
}

export function mergeStackedPlotGuides(guides = []) {
    const valid = (Array.isArray(guides) ? guides : []).filter(Boolean);
    if (!valid.length) return null;
    const sorted = [...valid].sort((a, b) => (a.tier - b.tier) || (entryNumber(a) - entryNumber(b)));
    const primary = sorted.at(-1);
    if (sorted.length === 1) {
        return { ...primary, activeGuides: sorted };
    }

    const joinField = (field, maxPerItem = 1400) => sorted
        .filter((g) => g[field])
        .map((g) => `[${g.comment} · ${outlineTierLabel(g.tier)}]\n${String(g[field]).slice(0, maxPerItem)}`)
        .join('\n\n');

    return {
        ...primary,
        summary: primary.summary || sorted.map((g) => g.summary).filter(Boolean).join(' / ').slice(0, 320),
        forbidden: [...new Set(sorted.flatMap((g) => g.forbidden || []))].slice(0, 10),
        chapterHeader: joinField('chapterHeader', 800) || primary.chapterHeader,
        mustBeats: joinField('mustBeats', 1600) || primary.mustBeats,
        ...(joinField('shouldBeats', 1200) ? { shouldBeats: joinField('shouldBeats', 1200) } : {}),
        ...(joinField('gmHidden', 1000) ? { gmHidden: joinField('gmHidden', 1000) } : {}),
        compactRetrievalHint: sorted
            .map((g) => g.compactRetrievalHint)
            .filter(Boolean)
            .join(' | ')
            .slice(0, 380),
        activeGuides: sorted,
    };
}

export function buildOracleOrchestrationXml(planCtx, { fateDirectorArc = null } = {}) {
    if (!planCtx || planCtx.enabled === false) return '';
    const tg = planCtx.temporalGate || {};
    const maxOrd = tg.maxOrder ?? tg.currentMaxOrder ?? null;
    const orderLabel = tg.orderLabel || '章节进度';
    const lookaheadRange = maxOrd !== null && maxOrd !== undefined
        ? `${maxOrd + 1}..${maxOrd + (tg.lookaheadSteps || 2)}`
        : 'auto';

    const unlockedLines = [];
    if (tg.unlockedStageSummary) {
        unlockedLines.push(`- 当前所处时间点与原著进度：${tg.unlockedStageSummary}`);
    }
    if (planCtx.bookOverviewText) {
        unlockedLines.push(`- 当前书库目录索引（仅作章节导航，不含正文细节；核对具体情节、台词、伏笔与人物动向请优先调用 LoreCodex 检索原文）：\n${planCtx.bookOverviewText}`);
    }
    if (planCtx.matchedScenesText) {
        unlockedLines.push(`- 检索命中的已发生原著片段：\n${planCtx.matchedScenesText}`);
    } else if (planCtx.unlockedEvidenceDigest) {
        unlockedLines.push(`- 当前已发生的原著情节与人物参考依据：\n${planCtx.unlockedEvidenceDigest}`);
    }
    if (planCtx.canonCharacterDigest) {
        unlockedLines.push(`- 当前阶段人物档案参考：\n${planCtx.canonCharacterDigest}`);
    }
    if (!unlockedLines.length) {
        unlockedLines.push('- 当前阶段暂无额外的原著旧章节检索结果，请紧扣当前对话现场与角色卡设定自然推进。');
    }

    const lookaheadAnchors = Array.isArray(tg.lookaheadAnchors) ? tg.lookaheadAnchors : [];
    const lookaheadText = lookaheadAnchors.length
        ? lookaheadAnchors
            .map((a) => `  • [${orderLabel} ${a.order} · 后续章节参考（本章尚未发生）] 《${a.title}》：${a.preconditionHint}`)
            .join('\n')
        : '  • （当前参考范围内无紧邻的下一章摘要，请顺着故事世界常理与眼下因果稳步安排过渡情节）';

    const invariants = Array.isArray(tg.futureInvariants) && tg.futureInvariants.length
        ? tg.futureInvariants.map((line) => `- ${line}`).join('\n')
        : '- 保持人物原有性格、存活状态与世界观基本设定前后一致。';

    const onionRule = tg.onionLockRule || '';
    const microSubs = Array.isArray(tg.microSubtractions) && tg.microSubtractions.length
        ? `- 写作细节注意事项：${tg.microSubtractions.join('；')}。`
        : '';
    const fdLabel = fateDirectorArc?.source === 'chuyue_lorecodex' ? '初月·典籍' : 'Fate & Weave';
    const fdLine = fateDirectorArc && !fateDirectorArc.paused && (fateDirectorArc.arcGravity || fateDirectorArc.beatTitle)
        ? `- 当前并行剧情方向参考（${fdLabel}）：主线方向「${fateDirectorArc.arcGravity || ''}」${fateDirectorArc.beatTitle ? ` · 当前阶段「${fateDirectorArc.beatTitle}」` : ''}${fateDirectorArc.structuralTask ? `（${fateDirectorArc.structuralTask}）` : ''}，请保持方向协调一致。`
        : '';

    const ceilingRule = maxOrd !== null && maxOrd !== undefined
        ? `- 本章主动推进的情节（如 \`MUST / SHOULD\`、\`世界自转推进表 T1..T5\` 或当前分卷前段）：**只允许**安排当前已发生进度（${orderLabel} <= ${maxOrd}）范围内的延续情节，或通往下一阶段之前的**过渡铺垫**；**不要**把上方（${orderLabel} > ${maxOrd}）列出的后续原著事件、重要场面、关键对决或核心秘密揭晓直接写进本章主动触发的情节里。`
        : `- **按时间顺序稳步推进**：即使未手动指定章节进度上限，也请根据当前对话实际所处阶段循序渐进安排过渡情节，不要跳过中间过程直接把原著中后期的重要高潮场面搬到本章。`;

    const styleMandate = planCtx.authorStyle?.outlineMandateText
        || `请贴合当前作品原本的叙述基调、事件规模、言外之意分寸与松紧节奏来安排过渡剧情。${NATURAL_LANGUAGE_RULE}`;

    return [
        `<lorecodex_oracle_orchestration corpus="${String(planCtx.corpusName || planCtx.corpusId || '').replace(/"/g, '&quot;')}" unlocked_max_order="${maxOrd ?? 'open'}" lookahead_horizon="${lookaheadRange}">`,
        `【LoreCodex 原著剧情进度、后续衔接与原作写作风格参考（编写大纲时优先遵守）】`,
        '',
        `1. 【当前已发生的原著情节与参考依据${maxOrd ? `（${orderLabel} <= ${maxOrd}，可在本章正常延续或回忆提及）` : ''}】`,
        unlockedLines.join('\n'),
        '',
        `2. 【后续章节才会发生的情节（${maxOrd ? `${maxOrd} < ${orderLabel} <= ${maxOrd + (tg.lookaheadSteps || 2)}，` : ''}仅作铺垫参考，本章不要提前写出）】`,
        `以下为后续阶段才会到来的原著情节摘要，你当前正在编写的是【到达这些情节之前的过渡章节】：`,
        lookaheadText,
        `- 过渡铺垫做法：推进时间前先核对当前节点与后续节点之间的紧邻章节，确认中间没有漏掉原著事件；控制单章信息密度，不把多段大事件挤进一章。若两段节点之间存在时间空档，不要用空洞概括一笔带过，由你根据前后文脉络、人物性格处境与原作作者风格自由发挥，把中间具体可以发生的情节推进与互动空间写清楚（不限题材与事件形态），只做铺垫，不在本章提前引爆后续冲突。`,
        '',
        `3. 【避免与后续情节产生矛盾的注意事项及玩家能力保护】`,
        invariants,
        `- 玩家角色能力保护：不要把玩家角色自身的能力、天赋或特殊体质设计成失控、被污染或遭受反噬的危机来源。`,
        '',
        `4. 【严格守住当前剧情进度与叙事节奏】`,
        ceilingRule,
        `- 若需要为后续章节埋下伏笔，只能化作日常可解释的细微迹象放进 \`主视角可观察/可感知现象\` 或 \`暗线迹象\`，把场外其他人物的私下动向放进 \`GM专用 / GM知识库（禁止在主视角叙事中透露）\`，或把未解疑问放进 \`悬念与后续线索\`。`,
        ...(onionRule ? [`- ${onionRule}`] : []),
        ...(microSubs ? [microSubs] : []),
        ...(fdLine ? [fdLine] : []),
        '',
        `5. 【本作品原作者写作风格与过渡剧情安排要求】`,
        styleMandate,
        `</lorecodex_oracle_orchestration>`,
    ].join('\n');
}

function effectiveSceneOrder(sc, arc) {
    const sOrd = normalizeOrder(sc?.order);
    if (sOrd !== null) return sOrd;
    return normalizeOrder(arc?.order);
}

function resolveEffectiveCeiling(packConfig, requestedMaxOrder) {
    if (requestedMaxOrder === 0) return null; // explicit open
    const explicit = normalizeOrder(requestedMaxOrder);
    if (explicit !== null) return explicit;
    const defOrd = normalizeOrder(packConfig?.spoiler_gate?.default_max_order);
    if (packConfig?.spoiler_gate?.enabled && defOrd !== null && defOrd > 0) return defOrd;
    return null;
}

function buildAliasLookup(aliases) {
    const groups = [];
    if (Array.isArray(aliases)) {
        for (const g of aliases) {
            if (Array.isArray(g) && g.length) groups.push(g.map((x) => String(x || '').trim()).filter(Boolean));
        }
    } else if (aliases && typeof aliases === 'object') {
        for (const [k, v] of Object.entries(aliases)) {
            const list = [String(k || '').trim(), ...(Array.isArray(v) ? v : [v]).map((x) => String(x || '').trim())].filter(Boolean);
            if (list.length) groups.push([...new Set(list)]);
        }
    }
    return (term) => {
        const t = String(term || '').trim();
        if (!t) return [];
        const low = t.toLowerCase();
        const found = new Set([t]);
        for (const g of groups) {
            if (g.some((x) => x.toLowerCase() === low)) {
                for (const x of g) found.add(x);
            }
        }
        return [...found];
    };
}

function extractGrepTokens(query, expandAliases, knownTerms = []) {
    const raw = String(query || '').trim();
    if (!raw) return [];
    const rawLow = raw.toLowerCase();
    const out = new Set();
    if (raw.length >= 2 && raw.length <= 24) out.add(raw);
    for (const term of knownTerms) {
        const t = String(term || '').trim();
        if (t.length >= 2 && rawLow.includes(t.toLowerCase())) {
            out.add(t);
            for (const a of expandAliases(t)) {
                if (a.length >= 2) out.add(a);
            }
        }
    }
    const pieces = raw
        .split(/[\s,，、。！？!?；;：:（）()「」『』""''【】\[\]·—\-/\\|的了与和在把对去给]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2);
    for (const p of pieces.slice(0, 14)) {
        out.add(p);
        for (const a of expandAliases(p)) {
            if (a.length >= 2) out.add(a);
        }
        // For long unspaced CJK phrases, add 2-char/3-char sub-tokens + ASCII runs so natural sentences match reliably
        const asciiRuns = p.match(/[a-zA-Z0-9_+-]{2,}/g) || [];
        for (const run of asciiRuns) out.add(run);
        if (p.length >= 5) {
            for (let i = 0; i <= Math.min(p.length - 2, 16); i += 2) {
                const seg = p.slice(i, i + 2);
                if (seg.length === 2) out.add(seg);
            }
        }
    }
    if (!out.size && raw.length >= 1) out.add(raw);
    return [...out].slice(0, 28);
}

export function formatTimelineTag(ord, M, orderLabel = '章节进度') {
    const stagePrefix = ord !== null && ord !== undefined ? `${orderLabel} ${ord} · ` : '';
    if (M !== null && ord !== null && ord > M) {
        return `[${stagePrefix}后续原著章节原文（完整开放供核对伏笔细节、人物底牌与因果衔接，确保中间过渡绝不与后续原文冲突；仅注意不要把该章事件提前搬到当前章上演，也不要让剧中角色提前知晓未发生的事）]`;
    }
    return `[${stagePrefix}当前及过往已发生情节]`;
}

/**
 * Execute one of the 6 zero-LLM local book-reading tools (`<5ms`, 0 LoreCodex LLM calls):
 *  - `lore_get_overview` (alias `getBookOverview`)
 *  - `lore_get_window`
 *  - `lore_get_arc_scenes`
 *  - `lore_grep`
 *  - `lore_read_scene`
 *  - `lore_get_character`
 *
 * By default (`strictSpoilerGate: false`), ALL chapters (past, current, and future) are open for
 * full-book verification with timeline tags relative to `M`. When `strictSpoilerGate: true` and `M !== null`,
 * prose/profile reads separate past established facts from future-only director hints.
 */
export function executeLocalBookTool(toolName, args = {}, {
    pack = null,
    maxOrder = null,
    lookaheadSteps = 2,
    wiki = null,
    fateDirectorArc = null,
    authorStyleOverride = null,
    strictSpoilerGate = undefined,
} = {}) {
    if (!pack || typeof pack !== 'object') {
        return { ok: false, error: '当前未加载可用的原著书库，请先选择或导入书库。' };
    }
    const name = String(toolName || '').trim().toLowerCase();
    const cfg = pack.config || {};
    const indexData = pack.indexData || { arcs: [] };
    const textsData = pack.textsData || {};
    const arcs = Array.isArray(indexData.arcs) ? indexData.arcs : [];
    const M = resolveEffectiveCeiling(cfg, maxOrder);
    const delta = normalizeLookaheadSteps(lookaheadSteps, 2);
    const orderLabel = String(cfg?.spoiler_gate?.order_label || '章节进度').trim() || '章节进度';
    const expandAliases = buildAliasLookup(cfg.aliases);
    const corpusId = String(pack.id || cfg.id || '').trim();
    const corpusName = String(cfg.name || corpusId || '当前作品').trim();
    const useStrictGate = Boolean(strictSpoilerGate ?? args?.strictSpoilerGate) && M !== null;

    // 1) lore_get_overview / getBookOverview
    if (name === 'lore_get_overview' || name === 'getbookoverview') {
        const temporalGate = extractLookaheadHorizon({
            corpusConfig: cfg,
            indexData,
            maxOrder: M,
            lookaheadSteps: delta,
            canonProfiles: Array.isArray(wiki?.canon) ? wiki.canon : [],
            fateDirectorArc,
        });
        const authorStyle = deriveCorpusAuthorStyle({
            corpusConfig: cfg,
            indexData,
            textsData,
            maxOrder: M,
            overrideProfile: authorStyleOverride,
        });

        const unlockedArcs = [];
        const upcomingArcs = [];
        const loreArcs = [];
        const characterCounts = new Map();

        for (const arc of arcs) {
            if (!arc) continue;
            const arcOrd = normalizeOrder(arc.order);
            const scenes = Array.isArray(arc.scenes) ? arc.scenes : [];
            for (const c of [...(arc.characters || []), ...scenes.flatMap((s) => s.characters || [])]) {
                const cn = String(c || '').trim();
                if (cn) characterCounts.set(cn, (characterCounts.get(cn) || 0) + 1);
            }
            const isLore = isLoreWorldbookArc(arc);
            const isFutureArc = M !== null && arcOrd !== null && arcOrd > M;
            const entry = {
                arc_id: String(arc.arc_id || ''),
                arc_key: String(arc.arc_key || ''),
                category: String(arc.category || ''),
                isLore,
                order: arcOrd,
                series: String(arc.series || ''),
                title: String(arc.title || arc.arc_id || ''),
                description: String(arc.description || scenes[0]?.summary || '').trim().slice(0, 140),
                characters: Array.isArray(arc.characters) ? arc.characters : [],
                tone_tags: Array.isArray(arc.tone_tags) ? arc.tone_tags : [],
                key_items: Array.isArray(arc.key_items) ? arc.key_items : [],
                sceneCount: scenes.length,
                isFuture: isFutureArc,
                timelineTag: formatTimelineTag(arcOrd, M, orderLabel),
            };
            if (isLore) loreArcs.push(entry);
            if (isFutureArc) upcomingArcs.push(entry);
            else unlockedArcs.push(entry);
        }

        const characters = [...characterCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 28)
            .map(([n]) => n);

        const contiguousAnchors = (Array.isArray(temporalGate?.lookaheadAnchors) ? [...temporalGate.lookaheadAnchors] : [])
            .sort((a, b) => (Number(a?.order) || 0) - (Number(b?.order) || 0));

        const lines = [
            `《${corpusName}》原著书库章节目录索引（当前故事所处进度：${M !== null ? `${orderLabel} <= ${M}` : '全书开放'}；重要提示：以下仅列出章节标题与简短索引，不含原著正文、台词、具体情节过程或人物真实动机，切勿仅凭标题猜测或依赖记忆发挥。构思与核对前请优先调用 LoreCodex（如 <lore_call> 或原文检索）查阅相关章节原文，可一次发起最多 2 次检索分别核对当前与后续章节）`,
        ];
        if (M === null) {
            lines.push('推进时间前，必须先用 <lore_call> 核对当前节点与目标节点之间的连续章节是否存在中间事件，严禁盲目跳时间漏掉中间大事；若两节点之间确有时间空档，请根据前后文与原作风格自由发挥，写清楚中间可以发生的情节。');
        }
        if (cfg.world_premise || cfg.description) {
            lines.push(`世界观简介：${String(cfg.world_premise || cfg.description).trim().slice(0, 260)}`);
        }
        if (characters.length) {
            lines.push(`全书主要人物：${characters.slice(0, 18).join('、')}`);
        }
        if (M !== null) {
            lines.push(`【紧邻后续连续章节提醒（${orderLabel} ${M + 1}..${M + delta} · 严禁跨章节盲目跳时间）】`);
            lines.push('⚠️ 严禁跨章节盲目跳时间：推进时间前必须先核对紧邻下一幕/下一章是否有原著事件；若两段节点之间存在时间空白，不要一笔带过，由你贴合前后文、人物性格与原作风格自由发挥，把中间可以发生的情节写清楚。');
            if (contiguousAnchors.length) {
                for (const anchor of contiguousAnchors.slice(0, 8)) {
                    const nodeTag = anchor.nodeId || anchor.arcId || '';
                    lines.push(`- ${nodeTag ? `[${nodeTag}] ` : ''}(${orderLabel} ${anchor.order}) ${anchor.title}${anchor.preconditionHint ? `：${anchor.preconditionHint}` : ''}`);
                }
            } else {
                const nearUpcoming = [...upcomingArcs]
                    .sort((a, b) => (Number(a?.order) || 0) - (Number(b?.order) || 0))
                    .slice(0, 4);
                if (nearUpcoming.length) {
                    for (const a of nearUpcoming) {
                        lines.push(`- [${a.arc_id}] (${orderLabel} ${a.order}) ${a.title}（${a.sceneCount}幕）${a.description ? `：${a.description}` : ''}`);
                    }
                } else {
                    lines.push('- （当前进度之后暂未登记紧邻章节，推进时间时请仍结合上下文与原作风格自由发挥，写清楚中间可以发生的情节。）');
                }
            }
        }
        if (unlockedArcs.length) {
            lines.push('【当前及过往已发生卷章（仅标题索引，正文细节请优先通过 LoreCodex 检索查阅）】');
            for (const a of unlockedArcs.slice(0, 25)) {
                lines.push(`- [${a.arc_id}]${a.order !== null ? ` (${orderLabel} ${a.order})` : ''} ${a.title}（${a.sceneCount}幕）${a.description ? `：${a.description}` : ''}`);
            }
        }
        if (upcomingArcs.length) {
            lines.push('【后续原著章节（仅标题索引，完整开放供 LoreCodex 检索核对伏笔细节、人物底牌与因果衔接；仅注意不要把后续事件提前搬到当前章上演）】');
            for (const a of upcomingArcs.slice(0, 25)) {
                lines.push(`- [${a.arc_id}] (${orderLabel} ${a.order}) ${a.title}（${a.sceneCount}幕）${a.description ? `：${a.description}` : ''}`);
            }
        }
        if (authorStyle?.proseDigestText) {
            lines.push(`【原作者写法特点】${authorStyle.proseDigestText}`);
        }

        return {
            ok: true,
            tool: 'lore_get_overview',
            corpusId,
            corpusName,
            worldPremise: String(cfg.world_premise || cfg.description || '').trim(),
            orderLabel,
            effectiveMaxOrder: M,
            lookaheadSteps: delta,
            temporalGate,
            authorStyle,
            unlockedArcs,
            upcomingArcs,
            upcomingLockedArcs: upcomingArcs,
            loreArcs,
            contiguousWindow: {
                currentMaxOrder: M,
                lookaheadMaxOrder: temporalGate?.lookaheadMaxOrder ?? null,
                anchors: contiguousAnchors,
            },
            futureInvariants: temporalGate.futureInvariants,
            characters,
            text: lines.join('\n'),
        };
    }

    // 1b) lore_get_window — exact [fromOrder, toOrder] timeline window (no 25-chapter truncation) with optional directorBrief for future scenes
    if (name === 'lore_get_window') {
        const fromOrd = parseWindowBound(args?.fromOrder);
        const toOrd = parseWindowBound(args?.toOrder);
        const includeLore = Boolean(args?.includeLore);
        const includeScenes = args?.includeScenes !== false;
        const includeFutureExcerpts = Boolean(args?.includeFutureExcerpts);
        const maxExcerptChars = Math.min(1200, Math.max(80, Math.floor(Number(args?.maxExcerptChars) || 360)));

        const inRange = (ord) => {
            if (ord === null) return false;
            if (fromOrd !== null && ord < fromOrd) return false;
            if (toOrd !== null && ord > toOrd) return false;
            return true;
        };

        const windowArcs = [];
        const flatScenes = [];
        const hasBounds = fromOrd !== null || toOrd !== null;

        for (const arc of arcs) {
            if (!arc) continue;
            const isLore = isLoreWorldbookArc(arc);
            if (isLore && !includeLore) continue;

            const arcId = String(arc.arc_id || '');
            const arcKey = String(arc.arc_key || '');
            const series = String(arc.series || '');
            const category = String(arc.category || '');
            const arcOrd = normalizeOrder(arc.order);
            const rawScenes = Array.isArray(arc.scenes) ? arc.scenes : [];
            const arcKeyItems = Array.isArray(arc.key_items) ? arc.key_items : [];
            const arcChars = Array.isArray(arc.characters) ? arc.characters : [];
            const arcTones = Array.isArray(arc.tone_tags) ? arc.tone_tags : [];

            let arcIncluded = false;
            const matchedScenes = [];

            if (isLore) {
                arcIncluded = true;
                if (includeScenes) {
                    for (const sc of rawScenes) {
                        const ord = effectiveSceneOrder(sc, arc);
                        const isFuture = M !== null && ord !== null && ord > M;
                        matchedScenes.push({
                            node_id: String(sc.node_id || ''),
                            arc_id: arcId,
                            arc_key: arcKey,
                            series,
                            order: ord,
                            title: String(sc.title || sc.node_id || ''),
                            summary: String(sc.summary || '').trim(),
                            characters: Array.isArray(sc.characters) ? sc.characters : [],
                            tone_tags: Array.isArray(sc.tone_tags) ? sc.tone_tags : [],
                            key_items: Array.isArray(sc.key_items) ? sc.key_items : [],
                            unlocked: !isFuture,
                            isFuture,
                            timelineTag: formatTimelineTag(ord, M, orderLabel),
                        });
                    }
                }
            } else if (!hasBounds) {
                arcIncluded = true;
            } else if (arcOrd !== null && inRange(arcOrd)) {
                arcIncluded = true;
            } else if (rawScenes.some((sc) => inRange(effectiveSceneOrder(sc, arc)))) {
                arcIncluded = true;
            }

            if (!arcIncluded) continue;

            if (!isLore && includeScenes) {
                for (const sc of rawScenes) {
                    const ord = effectiveSceneOrder(sc, arc);
                    if (hasBounds && ord !== null && !inRange(ord) && !(arcOrd !== null && inRange(arcOrd))) {
                        continue;
                    }
                    const isFuture = M !== null && ord !== null && ord > M;
                    const sceneEntry = {
                        node_id: String(sc.node_id || ''),
                        arc_id: arcId,
                        arc_key: arcKey,
                        series,
                        order: ord,
                        title: String(sc.title || sc.node_id || ''),
                        summary: String(sc.summary || '').trim(),
                        characters: Array.isArray(sc.characters) ? sc.characters : [],
                        tone_tags: Array.isArray(sc.tone_tags) ? sc.tone_tags : [],
                        key_items: Array.isArray(sc.key_items) ? sc.key_items : [],
                        unlocked: !isFuture,
                        isFuture,
                        timelineTag: formatTimelineTag(ord, M, orderLabel),
                    };
                    if (includeFutureExcerpts && isFuture && textsData[sc.node_id] !== undefined) {
                        const brief = buildDirectorBrief(textsData[sc.node_id], maxExcerptChars);
                        if (brief) sceneEntry.directorBrief = brief;
                    }
                    matchedScenes.push(sceneEntry);
                }
            }

            const isFutureArc = M !== null && arcOrd !== null && arcOrd > M;
            const arcSummary = String(arc.description || rawScenes[0]?.summary || '').trim();
            windowArcs.push({
                node_id: String(rawScenes[0]?.node_id || ''),
                arc_id: arcId,
                arc_key: arcKey,
                series,
                category,
                isLore,
                order: arcOrd,
                title: String(arc.title || arcId),
                summary: arcSummary,
                description: arcSummary,
                characters: arcChars,
                tone_tags: arcTones,
                key_items: arcKeyItems,
                sceneCount: includeScenes ? matchedScenes.length : rawScenes.length,
                unlocked: !isFutureArc,
                isFuture: isFutureArc,
                timelineTag: formatTimelineTag(arcOrd, M, orderLabel),
                scenes: includeScenes ? matchedScenes : [],
            });
            if (includeScenes) flatScenes.push(...matchedScenes);
        }

        windowArcs.sort((a, b) => {
            if (a.isLore !== b.isLore) return Number(a.isLore) - Number(b.isLore);
            return (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER);
        });

        const rangeLabel = hasBounds
            ? `${orderLabel} ${fromOrd ?? '起点'}..${toOrd ?? '末尾'}`
            : `全书${includeLore ? '（含设定档案）' : '正文'}`;
        const lines = [
            `《${corpusName}》时间窗视图（${rangeLabel}，当前进度：${M !== null ? `${orderLabel} <= ${M}` : '全书开放'}，共 ${windowArcs.length} 卷章 / ${flatScenes.length} 幕）：`,
            ...windowArcs.map((a) => `- [${a.arc_id}] ${a.timelineTag} ${a.title}（${a.sceneCount}幕）${a.summary ? `：${a.summary.slice(0, 120)}` : ''}`),
        ];

        return {
            ok: true,
            tool: 'lore_get_window',
            corpusId,
            corpusName,
            orderLabel,
            effectiveMaxOrder: M,
            fromOrder: fromOrd,
            toOrder: toOrd,
            includeLore,
            includeScenes,
            includeFutureExcerpts,
            arcs: windowArcs,
            scenes: flatScenes,
            text: lines.join('\n'),
        };
    }

    // 2) lore_get_arc_scenes
    if (name === 'lore_get_arc_scenes') {
        const target = String(args?.arc_id ?? args?.arcId ?? args?.title ?? '').trim();
        if (!target) return { ok: false, tool: 'lore_get_arc_scenes', error: '请提供要查看的章节编号 arc_id 或章节名。' };
        const low = target.toLowerCase();
        const arc = arcs.find((a) => String(a?.arc_id || '').toLowerCase() === low)
            || arcs.find((a) => String(a?.title || '').toLowerCase().includes(low));
        if (!arc) {
            return { ok: false, tool: 'lore_get_arc_scenes', error: `未找到编号或标题匹配「${target}」的章节。` };
        }
        const scenesOut = [];
        for (const sc of Array.isArray(arc.scenes) ? arc.scenes : []) {
            const ord = effectiveSceneOrder(sc, arc);
            const isFuture = M !== null && ord !== null && ord > M;
            const timelineTag = formatTimelineTag(ord, M, orderLabel);
            scenesOut.push({
                node_id: String(sc.node_id || ''),
                order: ord,
                title: String(sc.title || sc.node_id || ''),
                summary: String(sc.summary || '').trim(),
                characters: Array.isArray(sc.characters) ? sc.characters : [],
                tone_tags: Array.isArray(sc.tone_tags) ? sc.tone_tags : [],
                unlocked: !isFuture,
                isFuture,
                timelineTag,
            });
        }
        const text = [
            `章节 [${arc.arc_id}] 《${arc.title || arc.arc_id}》共 ${scenesOut.length} 幕（所有场景均可用 lore_read_scene 阅读完整原文）：`,
            ...scenesOut.map((s) => `- [${s.node_id}] ${s.timelineTag} ${s.title}${s.summary ? `：${s.summary}` : ''}`),
        ].join('\n');
        return {
            ok: true,
            tool: 'lore_get_arc_scenes',
            arc_id: String(arc.arc_id || ''),
            series: String(arc.series || ''),
            tone_tags: Array.isArray(arc.tone_tags) ? arc.tone_tags : [],
            title: String(arc.title || ''),
            scenes: scenesOut,
            text,
        };
    }

    // 3) lore_grep — searches ALL chapters (past, current, and future) verbatim textsData + indexData
    if (name === 'lore_grep') {
        const query = String(args?.query || '').trim();
        const limit = Math.min(20, Math.max(1, Math.floor(Number(args?.limit) || 8)));
        if (!query) return { ok: false, tool: 'lore_grep', error: '请提供搜索关键词 query。' };
        const tokens = extractGrepTokens(query, expandAliases);
        const lowTokens = tokens.map((t) => t.toLowerCase());
        const hits = [];

        for (const arc of arcs) {
            if (!arc) continue;
            for (const sc of Array.isArray(arc.scenes) ? arc.scenes : []) {
                const ord = effectiveSceneOrder(sc, arc);
                const isFuture = M !== null && ord !== null && ord > M;
                const timelineTag = formatTimelineTag(ord, M, orderLabel);

                const metaHay = [
                    arc.title,
                    arc.description,
                    sc.title,
                    sc.summary,
                    ...(Array.isArray(sc.characters) ? sc.characters : []),
                    ...(Array.isArray(arc.characters) ? arc.characters : []),
                    ...(Array.isArray(arc.key_items) ? arc.key_items : []),
                ].filter(Boolean).join(' ');
                const metaLow = metaHay.toLowerCase();

                let score = 0;
                const matched = [];
                for (let i = 0; i < lowTokens.length; i++) {
                    if (metaLow.includes(lowTokens[i])) {
                        score += 2;
                        matched.push(tokens[i]);
                    }
                }

                const rawEntry = textsData[sc.node_id];
                const cleanBody = stripMarkup(typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.text || '')).trim();
                const bodyLow = cleanBody.toLowerCase();
                let firstPos = -1;
                for (let i = 0; i < lowTokens.length; i++) {
                    const pos = bodyLow.indexOf(lowTokens[i]);
                    if (pos >= 0) {
                        score += 3;
                        if (!matched.includes(tokens[i])) matched.push(tokens[i]);
                        if (firstPos < 0 || pos < firstPos) firstPos = pos;
                    }
                }

                let excerpt = '';
                if (score > 0) {
                    const blockedByGate = useStrictGate && isFuture;
                    if (!blockedByGate) {
                        if (cleanBody) {
                            const start = firstPos >= 0 ? Math.max(0, firstPos - 80) : 0;
                            const slice = cleanBody.slice(start, start + 260).replace(/\s+/g, ' ').trim();
                            excerpt = `${start > 0 ? '…' : ''}${slice}${start + 260 < cleanBody.length ? '…' : ''}`;
                        } else {
                            excerpt = String(sc.summary || arc.description || '').trim().slice(0, 180);
                        }
                    }
                    const hit = {
                        node_id: String(sc.node_id || ''),
                        arc_id: String(arc.arc_id || ''),
                        arc_title: String(arc.title || ''),
                        title: String(sc.title || ''),
                        order: ord,
                        unlocked: !isFuture,
                        isFuture,
                        timelineTag,
                        score,
                        matchedTokens: matched.slice(0, 6),
                        excerpt,
                    };
                    if (blockedByGate) hit.blocked = true;
                    hits.push(hit);
                }
            }
        }

        hits.sort((a, b) => (b.score - a.score) || (Number(a.isFuture) - Number(b.isFuture)));
        const top = hits.slice(0, limit);
        const text = top.length
            ? [
                `在《${corpusName}》全本中搜索「${query}」命中 ${top.length} 条：`,
                ...top.map((h) => `- [${h.node_id}] ${h.timelineTag} ${h.arc_title} · ${h.title}${h.blocked ? '（后续章节正文已按严格防剧透隐藏）' : `：${h.excerpt}`}`),
            ].join('\n')
            : `在《${corpusName}》中未找到与「${query}」直接匹配的片段。`;
        return { ok: true, tool: 'lore_grep', query, strictSpoilerGate: useStrictGate, hits: top, text };
    }

    // 4) lore_read_scene — returns verbatim original prose (or blocks future prose when strictSpoilerGate is true)
    if (name === 'lore_read_scene') {
        const nid = String(args?.node_id ?? args?.nodeId ?? '').trim();
        if (!nid) return { ok: false, tool: 'lore_read_scene', error: '请提供要阅读的场景编号 node_id。' };
        let foundArc = null;
        let foundScene = null;
        for (const arc of arcs) {
            const sc = (arc?.scenes || []).find((s) => String(s?.node_id || '') === nid);
            if (sc) {
                foundArc = arc;
                foundScene = sc;
                break;
            }
        }
        if (!foundScene) {
            return { ok: false, tool: 'lore_read_scene', error: `未找到编号为「${nid}」的场景。` };
        }
        const ord = effectiveSceneOrder(foundScene, foundArc);
        const isFuture = M !== null && ord !== null && ord > M;
        const timelineTag = formatTimelineTag(ord, M, orderLabel);
        if (useStrictGate && isFuture) {
            return {
                ok: true,
                tool: 'lore_read_scene',
                blocked: true,
                isFuture: true,
                timelineTag,
                node_id: nid,
                arc_id: String(foundArc?.arc_id || ''),
                arc_title: String(foundArc?.title || ''),
                title: String(foundScene.title || nid),
                order: ord,
                characters: Array.isArray(foundScene.characters) ? foundScene.characters : [],
                text: `【${foundArc?.title || ''} · ${foundScene.title || nid} (${nid})】\n${timelineTag}\n（严格防剧透模式已开启，后续章节正文已拦截，请仅使用窗口摘要或导演简报。）`,
                prose: '',
            };
        }
        const rawEntry = textsData[nid];
        const cleanBody = stripMarkup(typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.text || '')).trim();
        const maxChars = Math.min(12000, Math.max(800, Math.floor(Number(args?.maxChars) || 6000)));
        const body = cleanBody.length > maxChars ? `${cleanBody.slice(0, maxChars)}\n…（后文略）` : cleanBody;
        return {
            ok: true,
            tool: 'lore_read_scene',
            blocked: false,
            isFuture,
            timelineTag,
            node_id: nid,
            arc_id: String(foundArc?.arc_id || ''),
            arc_title: String(foundArc?.title || ''),
            title: String(foundScene.title || nid),
            order: ord,
            characters: Array.isArray(foundScene.characters) ? foundScene.characters : [],
            text: `【${foundArc?.title || ''} · ${foundScene.title || nid} (${nid})】\n${timelineTag}\n${body}`,
            prose: body,
        };
    }

    // 5) lore_get_character — appearances & canon profiles separated cleanly by timeline when strictSpoilerGate is true
    if (name === 'lore_get_character') {
        const charName = String(args?.name ?? args?.character ?? '').trim();
        if (!charName) return { ok: false, tool: 'lore_get_character', error: '请提供人物名称 name。' };
        const aliases = expandAliases(charName);
        const lowAliases = aliases.map((a) => a.toLowerCase());
        const matchesName = (str) => {
            const low = String(str || '').trim().toLowerCase();
            return low && lowAliases.some((a) => low === a || low.includes(a) || a.includes(low));
        };

        const unlockedAppearances = [];
        const futureAppearances = [];
        for (const arc of arcs) {
            if (!arc) continue;
            for (const sc of Array.isArray(arc.scenes) ? arc.scenes : []) {
                const cast = [...(sc.characters || []), ...(arc.characters || [])];
                const inCast = cast.some(matchesName);
                const inText = !inCast && matchesName(`${sc.title || ''} ${sc.summary || ''}`);
                if (!inCast && !inText) continue;
                const ord = effectiveSceneOrder(sc, arc);
                const isFuture = M !== null && ord !== null && ord > M;
                const item = {
                    node_id: String(sc.node_id || ''),
                    arc_id: String(arc.arc_id || ''),
                    arc_title: String(arc.title || ''),
                    title: String(sc.title || ''),
                    order: ord,
                    isFuture,
                    timelineTag: formatTimelineTag(ord, M, orderLabel),
                    summary: String(sc.summary || '').trim().slice(0, 140),
                };
                if (isFuture) futureAppearances.push(item);
                else unlockedAppearances.push(item);
            }
        }

        const canonProfiles = [];
        const hiddenFutureNotes = [];
        for (const prof of Array.isArray(wiki?.canon) ? wiki.canon : []) {
            if (!matchesName(prof?.name)) continue;
            const profilePage = canonPage(prof, { maxOrder: useStrictGate ? M : null });
            if (profilePage?.body) {
                canonProfiles.push({ name: prof.name, body: String(profilePage.body).trim() });
            }
            if (M !== null && Array.isArray(prof.facts)) {
                const futureFacts = prof.facts.filter((f) => {
                    const fOrd = normalizeOrder(f?.order);
                    return fOrd !== null && fOrd > M;
                });
                if (futureFacts.length) {
                    hiddenFutureNotes.push(
                        useStrictGate
                            ? `${prof.name} 在 ${orderLabel} > ${M} 仍有 ${futureFacts.length} 条后续经历（已从角色当前考据档案中剥离，防止角色认知越界）。`
                            : `${prof.name} 在 ${orderLabel} > ${M} 仍有 ${futureFacts.length} 条后续经历（已完整开放给导演核对伏笔与人物底牌，请勿在当前章让角色提前知晓或点破）。`,
                    );
                }
            }
        }

        const wikiPages = [];
        for (const pg of Array.isArray(wiki?.pages) ? wiki.pages : []) {
            if (!matchesName(pg?.title)) continue;
            const isFuture = M !== null && Number.isFinite(Number(pg.order)) && Number(pg.order) > M;
            const blockedByGate = useStrictGate && isFuture;
            wikiPages.push({
                title: pg.title,
                order: pg.order ?? null,
                isFuture,
                ...(blockedByGate ? { blocked: true } : {}),
                body: blockedByGate ? '' : String(pg.body || '').trim().slice(0, 1200),
            });
        }

        if (futureAppearances.length > 0) {
            hiddenFutureNotes.push(`${charName} 在后续原著章节中仍有 ${futureAppearances.length} 幕出场，中间剧情请保持其存活与后续往来可能。`);
        }

        const lines = [`【人物全本资料：${charName}${aliases.length > 1 ? `（别名：${aliases.join(' / ')}）` : ''}】`];
        for (const cp of canonProfiles) {
            lines.push(`- ${useStrictGate ? `原作人物当前已知档案（${orderLabel} <= ${M}，已剥离未来经历）` : '原作人物完整档案（供导演核对性格底色与伏笔）'}：\n${cp.body.slice(0, 1500)}`);
        }
        for (const wp of wikiPages) {
            lines.push(
                wp.blocked
                    ? `- 角色设定页《${wp.title}》（后续阶段设定，严格防剧透模式已隐藏正文）`
                    : `- 角色设定页《${wp.title}》${wp.isFuture ? '（后续阶段设定，暂不提前公开）' : ''}：\n${wp.body}`,
            );
        }
        if (unlockedAppearances.length) {
            lines.push(`- 当前及过往已发生章节出场记录（共 ${unlockedAppearances.length} 幕）：`);
            for (const ap of unlockedAppearances.slice(0, 8)) {
                lines.push(`  · [${ap.node_id}] ${ap.timelineTag} ${ap.arc_title} · ${ap.title}${ap.summary ? `：${ap.summary}` : ''}`);
            }
        }
        if (futureAppearances.length) {
            lines.push(`- 后续原著章节出场记录（共 ${futureAppearances.length} 幕，仅限幕后导演核对伏笔与后续戏份）：`);
            for (const ap of futureAppearances.slice(0, 8)) {
                lines.push(`  · [${ap.node_id}] ${ap.timelineTag} ${ap.arc_title} · ${ap.title}${ap.summary ? `：${ap.summary}` : ''}`);
            }
        }
        if (hiddenFutureNotes.length) {
            lines.push(`- 后续剧情衔接提醒：${hiddenFutureNotes.join(' ')}`);
        }

        return {
            ok: true,
            tool: 'lore_get_character',
            strictSpoilerGate: useStrictGate,
            name: charName,
            aliases,
            unlockedAppearances: unlockedAppearances.slice(0, 16),
            futureAppearances: futureAppearances.slice(0, 16),
            canonProfiles,
            wikiPages,
            hiddenFutureNotes,
            text: lines.join('\n'),
        };
    }

    return {
        ok: false,
        error: `未知的书库查询工具「${toolName}」，可用工具：lore_get_overview、lore_get_window、lore_get_arc_scenes、lore_grep、lore_read_scene、lore_get_character。`,
    };
}

export function createStoryOracleBridge({
    getContext: rawGetContext = null,
    getStContext = null,
    worldInfoMod: rawWorldInfoMod = null,
    getWorldInfoModule = null,
    isCanonActive = null,
} = {}) {
    const getContext = typeof rawGetContext === 'function'
        ? rawGetContext
        : (typeof getStContext === 'function' ? getStContext : () => null);
    const getWorldInfo = () => (typeof getWorldInfoModule === 'function' ? getWorldInfoModule() : rawWorldInfoMod);

    let cachedActivePlotGuide = null;
    let cachedActivePlotGuides = [];
    let cachedActivePlotGuideChatKey = '';
    let cachedOracleProviderBlock = '';

    function getPlotGuideBookName(ctx = getContext()) {
        if (!ctx || ctx.groupId) return '';
        const name = String(ctx.name2 || '').trim();
        return name ? `${name}-剧情指导` : '';
    }

    function resolvePlotHelperApi(ctx = getContext()) {
        const pwin = (typeof window !== 'undefined' && window.parent) ? window.parent : globalThis;
        const candidates = [
            pwin?.TavernHelper_API_ACU,
            globalThis.TavernHelper_API_ACU,
            pwin?.TavernHelper,
            globalThis.TavernHelper,
            ctx,
        ];
        return candidates.find((api) => api && typeof api.getLorebookEntries === 'function') || null;
    }

    function normalizeExternalGuides(rawGuides, bookName) {
        if (!Array.isArray(rawGuides) || !rawGuides.length) return [];
        const out = [];
        for (const item of rawGuides) {
            if (!item) continue;
            if (typeof item === 'string') {
                const parsed = parsePlotGuideContent(item, 'plot_outline', { bookName });
                if (parsed) out.push(parsed);
            } else if (typeof item === 'object') {
                if (item.compactRetrievalHint && item.tagName && item.tier) {
                    out.push(item);
                } else if (typeof item.content === 'string' && item.content.trim()) {
                    const parsed = parsePlotGuideContent(item.content, item.tagName || 'plot_outline', {
                        bookName: item.bookName || bookName,
                        uid: item.uid,
                        comment: item.comment,
                    });
                    if (parsed) out.push(parsed);
                }
            }
        }
        return out;
    }

    function readSyncOutlineApiGuides(ctx = getContext()) {
        const api = globalThis.StoryOracleOutlineAPI;
        if (!api || typeof api.getActivePlotGuides !== 'function') return null;
        try {
            const raw = api.getActivePlotGuides(ctx);
            if (!Array.isArray(raw)) return null;
            const parsed = normalizeExternalGuides(raw, getPlotGuideBookName(ctx));
            return parsed;
        } catch (_) {
            return null;
        }
    }

    function normalizeBookNameKey(rawName) {
        return String(rawName || '')
            .replace(/[《》]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
    }

    function buildPlotGuideBookCandidates(bookName) {
        const raw = String(bookName || '').trim();
        if (!raw) return [];
        const safe = raw.replace(/[《》]/g, '').replace(/\s+/g, ' ').trim();
        return safe && safe !== raw ? [raw, safe] : [raw];
    }

    async function collectKnownWorldbookNames(helper, worldInfoMod) {
        const found = [];
        const addAll = (list) => {
            if (!Array.isArray(list)) return;
            for (const item of list) {
                const name = typeof item === 'string' ? item : String(item?.name || '');
                if (name.trim()) found.push(name.trim());
            }
        };
        addAll(worldInfoMod?.world_names);
        for (const fn of [helper?.getWorldbookNames, helper?.getLorebooks]) {
            if (typeof fn !== 'function') continue;
            const list = await Promise.resolve(fn.call(helper)).catch(() => null);
            addAll(list);
            if (found.length) break;
        }
        return [...new Set(found)];
    }

    async function readEntriesFromPlotBook(helper, worldInfoMod, candidateName) {
        let entries = null;
        if (helper && typeof helper.getLorebookEntries === 'function') {
            entries = await Promise.resolve(helper.getLorebookEntries(candidateName)).catch(() => null);
        }
        if (!Array.isArray(entries) && worldInfoMod && typeof worldInfoMod.loadWorldInfo === 'function') {
            const rawBook = await Promise.resolve(worldInfoMod.loadWorldInfo(candidateName)).catch(() => null);
            if (rawBook?.entries && typeof rawBook.entries === 'object') {
                entries = Object.values(rawBook.entries).map((e) => ({
                    uid: e.uid,
                    comment: e.comment,
                    content: e.content,
                    enabled: !e.disable && e.enabled !== false,
                }));
            }
        }
        return Array.isArray(entries) ? entries : null;
    }

    async function readActivePlotGuide(ctx = getContext()) {
        const bookName = getPlotGuideBookName(ctx);
        const chatKey = `${ctx?.chatId ?? ''}::${bookName}`;
        if (!bookName) {
            cachedActivePlotGuide = null;
            cachedActivePlotGuides = [];
            cachedActivePlotGuideChatKey = '';
            return null;
        }
        try {
            const outlineApi = globalThis.StoryOracleOutlineAPI;
            if (outlineApi && typeof outlineApi.refreshActivePlotGuides === 'function') {
                const refreshedRaw = await Promise.resolve(outlineApi.refreshActivePlotGuides(ctx)).catch(() => null);
                if (Array.isArray(refreshedRaw)) {
                    const parsedList = normalizeExternalGuides(refreshedRaw, bookName);
                    const merged = mergeStackedPlotGuides(parsedList);
                    cachedActivePlotGuides = merged?.activeGuides || parsedList;
                    cachedActivePlotGuide = merged;
                    cachedActivePlotGuideChatKey = chatKey;
                    return merged;
                }
            }

            const worldInfoMod = getWorldInfo();
            const helper = resolvePlotHelperApi(ctx);
            const candidates = buildPlotGuideBookCandidates(bookName);
            let entries = null;
            let resolvedBookName = bookName;
            for (const candidate of candidates) {
                const found = await readEntriesFromPlotBook(helper, worldInfoMod, candidate);
                if (found) {
                    entries = found;
                    resolvedBookName = candidate;
                    break;
                }
            }
            if (!entries) {
                const targetKey = normalizeBookNameKey(bookName);
                const knownNames = await collectKnownWorldbookNames(helper, worldInfoMod);
                const matched = knownNames.find((n) => normalizeBookNameKey(n) === targetKey);
                if (matched && !candidates.includes(matched)) {
                    const found = await readEntriesFromPlotBook(helper, worldInfoMod, matched);
                    if (found) {
                        entries = found;
                        resolvedBookName = matched;
                    }
                }
            }
            const plots = getPlotEntriesSorted(entries).filter((e) => e.enabled === true && String(e.content || '').trim());
            if (!plots.length) {
                cachedActivePlotGuide = null;
                cachedActivePlotGuides = [];
                cachedActivePlotGuideChatKey = chatKey;
                return null;
            }
            const parsedList = plots
                .map((e) => parsePlotGuideContent(e.content, 'plot_outline', {
                    bookName: resolvedBookName,
                    uid: e.uid,
                    comment: e.comment,
                }))
                .filter(Boolean);
            const merged = mergeStackedPlotGuides(parsedList);
            cachedActivePlotGuides = merged?.activeGuides || parsedList;
            cachedActivePlotGuide = merged;
            cachedActivePlotGuideChatKey = chatKey;
            return merged;
        } catch (err) {
            console.warn('[LoreCodex/OracleBridge] readActivePlotGuide failed:', err);
            return cachedActivePlotGuideChatKey === chatKey ? cachedActivePlotGuide : null;
        }
    }

    function getCachedActivePlotGuides(ctx = getContext()) {
        const fromOutlineApi = readSyncOutlineApiGuides(ctx);
        if (Array.isArray(fromOutlineApi) && fromOutlineApi.length) {
            return fromOutlineApi;
        }
        const bookName = getPlotGuideBookName(ctx);
        const chatKey = `${ctx?.chatId ?? ''}::${bookName}`;
        if (!bookName || cachedActivePlotGuideChatKey !== chatKey) return [];
        return cachedActivePlotGuides;
    }

    function getCachedActivePlotGuide(ctx = getContext()) {
        const fromOutlineApi = readSyncOutlineApiGuides(ctx);
        if (Array.isArray(fromOutlineApi) && fromOutlineApi.length) {
            return mergeStackedPlotGuides(fromOutlineApi);
        }
        const bookName = getPlotGuideBookName(ctx);
        const chatKey = `${ctx?.chatId ?? ''}::${bookName}`;
        if (!bookName || cachedActivePlotGuideChatKey !== chatKey) return null;
        return cachedActivePlotGuide;
    }

    function readFateDirectorActiveArc(ctx = getContext()) {
        const fd = ctx?.chatMetadata?.fate_director || ctx?.chat_metadata?.fate_director;
        const arc = fd?.activeArc;
        if (arc && typeof arc === 'object') {
            const curBeat = Array.isArray(arc.beats) ? arc.beats[arc.stageIndex ?? arc.currentBeatIdx ?? 0] : (arc.currentBeat || null);
            return {
                paused: Boolean(arc.paused),
                arcGravity: String(arc.arcGravity || arc.title || '').trim(),
                beatTitle: String(curBeat?.title || arc.currentBeatTitle || '').trim(),
                structuralTask: String(curBeat?.structuralTask || '').trim(),
                onionLockMode: String(curBeat?.onionLockMode || arc.onionLockMode || '').trim(),
            };
        }
        const chuyuePlan = readChuyueDirectorPlan(ctx);
        if (!chuyuePlan) return null;
        const ev = chuyuePlan.activeEvent;
        const anchor = chuyuePlan.subMode === 'sandbox' && chuyuePlan.baselineOrder
            ? `起跑线第 ${chuyuePlan.baselineOrder} 章`
            : (chuyuePlan.cursorOrder ? `第 ${chuyuePlan.cursorOrder} 章` : '');
        const gravityParts = [
            `初月·典籍（${chuyuePlan.subModeLabel || '半还原'}${anchor ? ` · ${anchor}` : ''}）`,
            chuyuePlan.currentArcTitle || '',
        ].filter(Boolean);
        return {
            paused: false,
            arcGravity: gravityParts.join(' · '),
            beatTitle: ev?.title || chuyuePlan.phaseLabel || '',
            structuralTask: ev?.guidance ? String(ev.guidance).trim().slice(0, 180) : '',
            onionLockMode: '',
            source: 'chuyue_lorecodex',
        };
    }

    function updateCachedOracleProviderBlock(planCtx) {
        if (!planCtx || planCtx.enabled === false || (typeof isCanonActive === 'function' && !isCanonActive())) {
            cachedOracleProviderBlock = '';
            return '';
        }
        const ctx = getContext();
        cachedOracleProviderBlock = buildOracleOrchestrationXml(planCtx, {
            fateDirectorArc: readFateDirectorActiveArc(ctx),
        });
        return cachedOracleProviderBlock;
    }

    function registerContextProvider() {
        const list = Array.isArray(globalThis.__ST_CONTEXT_PROVIDERS__)
            ? globalThis.__ST_CONTEXT_PROVIDERS__
            : (globalThis.__ST_CONTEXT_PROVIDERS__ = []);
        const existingIdx = list.findIndex((p) => p?.id === 'lorecodex_oracle_provider');
        const provider = {
            id: 'lorecodex_oracle_provider',
            name: 'LoreCodex 原著进度与作者风格参考',
            getContext: () => (typeof isCanonActive === 'function' && !isCanonActive() ? '' : (cachedOracleProviderBlock || '')),
        };
        if (existingIdx >= 0) list[existingIdx] = provider;
        else list.push(provider);
    }

    function onChatChanged() {
        cachedActivePlotGuide = null;
        cachedActivePlotGuides = [];
        cachedActivePlotGuideChatKey = '';
        cachedOracleProviderBlock = '';
        void readActivePlotGuide(getContext());
    }

    return {
        registerContextProvider,
        readActivePlotGuide,
        getCachedActivePlotGuide,
        getCachedActivePlotGuides,
        readFateDirectorActiveArc,
        updateCachedOracleProviderBlock,
        getCachedOracleProviderBlock: () => (typeof isCanonActive === 'function' && !isCanonActive() ? '' : (cachedOracleProviderBlock || '')),
        onChatChanged,
    };
}

const CHUYUE_SUBMODE_LABELS = Object.freeze({
    canon: '还原原作',
    semi: '半还原',
    sandbox: '沙盒',
});

const CHUYUE_PHASE_LABELS = Object.freeze({
    interlude: '卷间休整',
    foreshadow: '山雨欲来',
    window: '原典窗口',
    aftermath: '余波未平',
    active: '事件进行中',
});

function normalizeChuyueOrder(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.floor(n);
}

function normalizeChuyueEvent(ev) {
    if (!ev || typeof ev !== 'object') return null;
    const turnsRaw = Number(ev.turns);
    const turns = Number.isFinite(turnsRaw) && turnsRaw >= 0 ? Math.floor(turnsRaw) : 0;
    const durationRaw = Number(ev.duration);
    const duration = Number.isFinite(durationRaw) && durationRaw > 0 ? Math.floor(durationRaw) : 0;
    const due = Boolean(ev.due || (duration > 0 && turns >= duration));
    const title = String(ev.title || '').trim();
    const summary = String(ev.summary || '').trim();
    const core = String(ev.core || '').trim();
    const content = String(ev.content || '').trim();
    const development = String(ev.development || '').trim();
    const closing = String(ev.closing || '').trim();
    const guidance = String(
        ev.guidance
        || (due ? (closing || core || summary) : (turns > 0 ? (development || core || summary) : (core || summary || content)))
    ).trim();
    if (!title && !summary && !guidance) return null;
    const stage = String(ev.stage || (turns === 0 ? 'opening' : (due ? 'closing' : 'ongoing'))).trim();
    const nodeIdNum = Number(ev.nodeId ?? ev.canonRef?.nodeId ?? 0);
    const arcId = String(ev.arcId || ev.canonRef?.arcId || '').trim();
    const order = normalizeChuyueOrder(ev.order ?? ev.canonRef?.order);
    return {
        id: String(ev.id || '').trim(),
        title,
        summary,
        core,
        guidance,
        stage,
        turns,
        duration,
        isInterlude: ev.isInterlude !== undefined ? Boolean(ev.isInterlude) : !(nodeIdNum > 0),
        arcId,
        order,
    };
}

function normalizeChuyueArcList(list, includeReason = false) {
    if (!Array.isArray(list)) return [];
    return list
        .filter((item) => item && typeof item === 'object')
        .slice(-8)
        .map((item) => {
            const base = {
                arcId: String(item.arcId || '').trim(),
                order: normalizeChuyueOrder(item.order),
                title: String(item.title || '').trim(),
            };
            if (includeReason) base.reason = String(item.reason || '').trim();
            return base;
        });
}

function normalizeChuyueNotes(notes) {
    if (!Array.isArray(notes)) return [];
    return notes
        .slice(-6)
        .map((n) => (typeof n === 'string' ? n.trim() : String(n?.summary || n?.text || '').trim()))
        .filter(Boolean);
}

function normalizeChuyuePlan(raw, source = 'bridge') {
    if (!raw || typeof raw !== 'object' || raw.active === false) return null;
    const subModeRaw = String(raw.subMode || 'semi').trim();
    const subMode = CHUYUE_SUBMODE_LABELS[subModeRaw] ? subModeRaw : 'semi';
    const phase = String(raw.phase || 'interlude').trim() || 'interlude';
    const baselineOrder = normalizeChuyueOrder(raw.baselineOrder);
    const cursorOrder = normalizeChuyueOrder(raw.cursorOrder) ?? baselineOrder;
    return {
        active: true,
        source,
        chatId: String(raw.chatId || ''),
        owner: String(raw.owner || ''),
        corpusId: String(raw.corpusId || '').trim(),
        corpusName: String(raw.corpusName || '').trim(),
        subMode,
        subModeLabel: String(raw.subModeLabel || CHUYUE_SUBMODE_LABELS[subMode]).trim(),
        phase,
        phaseLabel: String(raw.phaseLabel || CHUYUE_PHASE_LABELS[phase] || phase).trim(),
        cursorOrder,
        baselineOrder,
        orderLabel: String(raw.orderLabel || '章节进度').trim(),
        currentArcTitle: String(raw.currentArcTitle || '').trim(),
        activeEvent: normalizeChuyueEvent(raw.activeEvent),
        divergenceNotes: normalizeChuyueNotes(raw.divergenceNotes),
        completedArcs: normalizeChuyueArcList(raw.completedArcs, false),
        divergedArcs: normalizeChuyueArcList(raw.divergedArcs, true),
    };
}

function findChuyueBridge() {
    const candidates = [];
    try { if (globalThis?.ChuyueLoreCodexBridge) candidates.push(globalThis.ChuyueLoreCodexBridge); } catch (_) {}
    try { if (typeof window !== 'undefined' && window?.ChuyueLoreCodexBridge) candidates.push(window.ChuyueLoreCodexBridge); } catch (_) {}
    try {
        if (typeof window !== 'undefined' && window.parent && window.parent !== window && window.parent?.ChuyueLoreCodexBridge) {
            candidates.push(window.parent.ChuyueLoreCodexBridge);
        }
    } catch (_) {}
    return candidates.find((b) => typeof b?.getActivePlan === 'function') || null;
}

function readChuyuePlanFromMetadata(ctx) {
    const meta = ctx?.chatMetadata || ctx?.chat_metadata;
    const raw = meta?.random_event_director_v1 || meta?.random_event_director;
    if (!raw || typeof raw !== 'object' || !raw.enabled || !raw.lorecodexMode) return null;
    const st = raw.lorecodexState && typeof raw.lorecodexState === 'object' ? raw.lorecodexState : {};
    const nodeEntries = st.nodeStates && typeof st.nodeStates === 'object' ? Object.values(st.nodeStates) : [];
    const completedArcs = nodeEntries.filter((n) => n?.status === 'done');
    const divergedArcs = nodeEntries.filter((n) => n?.status === 'diverged' || n?.status === 'blocked_broken');
    const ep = raw.lorecodexEpisode && typeof raw.lorecodexEpisode === 'object' ? raw.lorecodexEpisode : null;
    const pending = !ep && raw.pendingEvent && typeof raw.pendingEvent === 'object' ? raw.pendingEvent : null;
    let activeEpOrPending = null;
    if (ep) {
        const inner = ep.event && typeof ep.event === 'object' ? ep.event : ep;
        const turns = Math.max(0, Number(ep.turns) || 0);
        const duration = Math.max(1, Number(ep.duration ?? inner.duration) || 1);
        activeEpOrPending = {
            ...inner,
            id: ep.id || inner.id || '',
            turns,
            duration,
            due: turns + 1 >= duration,
        };
    } else if (pending) {
        activeEpOrPending = pending.event && typeof pending.event === 'object' ? pending.event : pending;
    }
    return normalizeChuyuePlan({
        active: true,
        chatId: ctx?.chatId || '',
        owner: raw.owner || '',
        corpusId: st.corpusId || '',
        corpusName: st.corpusName || '',
        subMode: raw.lorecodexSubMode || 'semi',
        phase: st.phase || 'interlude',
        cursorOrder: st.canonCursorOrder,
        baselineOrder: raw.lorecodexBaselineOrder,
        orderLabel: st.orderLabel || '章节进度',
        currentArcTitle: raw.currentArcTitle || st.currentArcTitle || '',
        activeEvent: activeEpOrPending,
        divergenceNotes: st.divergenceNotes,
        completedArcs,
        divergedArcs,
    }, 'metadata');
}

export function readChuyueDirectorPlan(ctx = null) {
    const bridge = findChuyueBridge();
    if (bridge) {
        try {
            const plan = bridge.getActivePlan(ctx || undefined);
            if (plan !== undefined) {
                return plan ? normalizeChuyuePlan(plan, 'bridge') : null;
            }
        } catch (_) {
            // Bridge call failed; fall through to pure chatMetadata read.
        }
    }
    return readChuyuePlanFromMetadata(ctx);
}

