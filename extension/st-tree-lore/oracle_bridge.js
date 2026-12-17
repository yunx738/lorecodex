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

const PLOT_ENTRY_RE = /^剧情指导(?:\d+)?$/;
const NATURAL_LANGUAGE_RULE = '大纲与正文表述使用贴合故事背景的自然语言，避免出现网络黑话、圈层术语或评论腔套话（除非角色自身设定原本就使用这类词汇）。';

export function normalizeLookaheadSteps(val, fallback = 2) {
    if (val === '' || val === null || val === undefined) return fallback;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 1) return fallback;
    return Math.min(8, Math.floor(n));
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
    if (planCtx.unlockedEvidenceDigest) {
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
    const fdLine = fateDirectorArc && !fateDirectorArc.paused && (fateDirectorArc.arcGravity || fateDirectorArc.beatTitle)
        ? `- 当前并行剧情方向参考（Fate & Weave）：主线方向「${fateDirectorArc.arcGravity || ''}」${fateDirectorArc.beatTitle ? ` · 当前阶段「${fateDirectorArc.beatTitle}」` : ''}${fateDirectorArc.structuralTask ? `（${fateDirectorArc.structuralTask}）` : ''}，请保持方向协调一致。`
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
        `- 过渡铺垫做法：可围绕上述后续情节所需的准备工作（地点移动、日常事务接洽、细微端倪初露、人物相处气氛积累）安排自然踏实的过渡情节，只做铺垫，不在本章提前引爆。`,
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

export function createStoryOracleBridge({
    getContext: rawGetContext = null,
    getStContext = null,
    worldInfoMod: rawWorldInfoMod = null,
    getWorldInfoModule = null,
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
            let entries = null;
            if (helper && typeof helper.getLorebookEntries === 'function') {
                entries = await Promise.resolve(helper.getLorebookEntries(bookName)).catch(() => null);
            }
            if (!Array.isArray(entries) && worldInfoMod && typeof worldInfoMod.loadWorldInfo === 'function') {
                const rawBook = await Promise.resolve(worldInfoMod.loadWorldInfo(bookName)).catch(() => null);
                if (rawBook?.entries && typeof rawBook.entries === 'object') {
                    entries = Object.values(rawBook.entries).map((e) => ({
                        uid: e.uid,
                        comment: e.comment,
                        content: e.content,
                        enabled: !e.disable && e.enabled !== false,
                    }));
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
                    bookName,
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
        if (!arc || typeof arc !== 'object') return null;
        const curBeat = Array.isArray(arc.beats) ? arc.beats[arc.stageIndex ?? arc.currentBeatIdx ?? 0] : (arc.currentBeat || null);
        return {
            paused: Boolean(arc.paused),
            arcGravity: String(arc.arcGravity || arc.title || '').trim(),
            beatTitle: String(curBeat?.title || arc.currentBeatTitle || '').trim(),
            structuralTask: String(curBeat?.structuralTask || '').trim(),
            onionLockMode: String(curBeat?.onionLockMode || arc.onionLockMode || '').trim(),
        };
    }

    function updateCachedOracleProviderBlock(planCtx) {
        if (!planCtx || planCtx.enabled === false) {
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
            getContext: () => cachedOracleProviderBlock || '',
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
        getCachedOracleProviderBlock: () => cachedOracleProviderBlock || '',
        onChatChanged,
    };
}
