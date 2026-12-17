/**
 * LoreCodex ↔ Story Oracle (`namelessone88/story-oracle`) + Story Oracle Outline (`JulyXP3/story-oracle-outline`)
 * + `Fate-Director` + `SillyTavern-Auto-Rewrite` Runtime Bridge.
 */

import {
    ADAPTED_DIRECTOR_ARCHITECT_COT_PROMPT,
    ADAPTED_DIRECTOR_ARCHITECT_MAIN_PROMPT,
    BUILTIN_DIRECTOR_PRESET_NAME,
    BUILTIN_OUTLINE_TEMPLATES,
    SANDBOX_DIRECTOR_TEMPLATE_ID,
    SO_OUTLINE_SELECTED_KEY,
    SO_OUTLINE_STORAGE_KEY,
    seedBuiltinOutlineTemplatesAndPresets,
} from './builtin_outline_templates.js';

const PLOT_ENTRY_RE = /^剧情指导(?:\d+)?$/;
const NATURAL_LANGUAGE_RULE = '大纲与正文表述使用贴合故事背景的自然语言，避免出现网络黑话、圈层术语或评论腔套话（除非角色自身设定原本就使用这类词汇）。';

export const FALLBACK_OUTLINE_SYSTEM_PROMPT = `你是「故事神谕」的大纲编写助手，专门负责整理和编写剧情大纲。基本原则：**人物性格与处境决定剧情走向，原作写作风格决定事件规模**。避免刻板单一的描写与生硬套路。${NATURAL_LANGUAGE_RULE}
## 最高原则一：仅输出模板内容
- 你的唯一输出是用户提供的大纲模板的填充后版本。
## 最高原则二：模板标签完整性
- 必须原样保留用户模板的首尾标签。`;

export const FALLBACK_OUTLINE_TEMPLATE = `<plot_outline>

[执行说明：按顺序推进以下主要情节节点]

## 📍 当前章节

章节名: \${章节标题}

时间跨度: \${起始时间} - \${结束时间}

核心区域: \${主要活动地点}

## 🎯 必须触发事件（MUST）

按相对时间排序，在故事中自然呈现以下节点：

| 序号 | 触发条件 | 事件描述 | 检定要求 | 分支标记 |
|------|----------|----------|----------|----------|
| M1 | \${相对时间或前置事件} | \${15字内核心描述} | \${检定类型或"无"} | \${成功/失败导向} |
| M2 | ... | ... | ... | ... |

（控制在5-8条以内）

## 📌 建议触发事件（SHOULD）

丰富日常与剧情层次，可结合现场节奏自然取舍：

• \${事件A}: \${触发条件} → \${10字描述}
• \${事件B}: ...

（控制在3-5条以内）

## 👁️ 主视角可观察现象

主角能通过感官留意的细节，用于侧面反映场外动向：

• \${现象1}: \${观察方式} → \${现象描述}
• \${现象2}: ...

## 🔒 GM专用（禁止在主视角叙事中透露）

场外动向的来龙去脉，仅供把握其他角色的行动缘由：

> \${简要背景说明，50字以内}

## ❓ 悬念与后续线索

本章收尾时留下的待解疑问：

• \${悬念1}
• \${悬念2}
</plot_outline>`;

export function normalizeWarmupTurns(val, fallback = 3) {
    if (val === '' || val === null || val === undefined) return fallback;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) return fallback;
    return Math.min(20, Math.floor(n));
}

export function normalizeIntervalTurns(val, fallback = 6) {
    if (val === '' || val === null || val === undefined) return fallback;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 1) return fallback;
    return Math.min(50, Math.floor(n));
}

export function normalizeLookaheadSteps(val, fallback = 2) {
    if (val === '' || val === null || val === undefined) return fallback;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 1) return fallback;
    return Math.min(8, Math.floor(n));
}

function extractRunResultText(res) {
    if (typeof res === 'string') return res;
    if (res && typeof res === 'object') {
        return String(res.content ?? res.text ?? res.reply ?? '');
    }
    return '';
}

/**
 * Tag scanner matching `story-oracle-outline/src/tags.js` (`scanTags` + `lastCompleteBlock`).
 */
export function scanOutlineTags(text) {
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

/**
 * Strip EVERY ASCII `<` and `>` from inside `<pre>...</pre>` so regex / tag scanners never see nested tags.
 */
export function stripAngleBracketsInsidePreBody(preInner) {
    return String(preInner ?? '')
        .replace(/<\/?([a-zA-Z_][a-zA-Z0-9_-]*)(?:\s[^<>]*)?>/g, '$1')
        .replace(/</g, '‹')
        .replace(/>/g, '›');
}

/**
 * Sanitize two-stage `<pre>...</pre>\n<tagName>...</tagName>` output:
 *  1. Guarantees 0 `<` or `>` characters inside `<pre>...</pre>`.
 *  2. Repairs missing `</pre>` before `<tagName>`.
 *  3. Repairs `story-oracle-outline/src/tags.js` Edge Case A (missing opening `<tagName>` after `</pre>`)
 *     and Edge Case B (truncated `<tagName\n` after `</pre>`), plus missing closing `</tagName>`.
 */
export function sanitizePreAndOutlineOutput(rawText, tagName = 'plot_outline') {
    const safeTag = String(tagName || 'plot_outline').replace(/[^a-zA-Z0-9_-]/g, '') || 'plot_outline';
    let text = String(rawText ?? '').replace(/\r\n/g, '\n');
    if (!text.trim()) return text;

    text = text.replace(/^\s*<think(?:\s[^>]*)?>[\s\S]*?<\/think\s*>\s*/i, '');

    const preOpenMatch = text.match(/<pre(?:\s[^>]*)?>/i);
    if (!preOpenMatch) {
        const escapedTag = safeTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        text = text.replace(new RegExp(`^(\\s*<${escapedTag})(?=[ \\t]*\\n)`, 'i'), `$1>`);
        const tags = scanOutlineTags(text).filter((t) => t.name.toLowerCase() === safeTag.toLowerCase());
        const hasOpen = tags.some((t) => !t.closing && t.complete);
        const hasClose = tags.some((t) => t.closing && t.complete);
        if (hasOpen && !hasClose) {
            text = text.replace(new RegExp(`<\\/${escapedTag}\\s*$`, 'i'), `</${safeTag}>`);
            if (!scanOutlineTags(text).some((t) => t.name.toLowerCase() === safeTag.toLowerCase() && t.closing && t.complete)) {
                text = `${text.trimEnd()}\n\n</${safeTag}>`;
            }
        }
        return text;
    }

    const preStart = preOpenMatch.index;
    const preBodyStart = preStart + preOpenMatch[0].length;
    const prefixBeforePre = text.slice(0, preStart);
    const afterPreOpen = text.slice(preBodyStart);

    const closePreRe = /<\/pre\s*>/i;
    const closePreMatch = closePreRe.exec(afterPreOpen);
    const escapedTag = safeTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const outlineOpenRe = new RegExp(`<${escapedTag}(?:[\\s>]|$)`, 'i');

    let rawPreBody = '';
    let tailAfterPre = '';

    if (closePreMatch) {
        rawPreBody = afterPreOpen.slice(0, closePreMatch.index);
        tailAfterPre = afterPreOpen.slice(closePreMatch.index + closePreMatch[0].length);
    } else {
        const outlineOpenInPre = outlineOpenRe.exec(afterPreOpen);
        if (outlineOpenInPre) {
            rawPreBody = afterPreOpen.slice(0, outlineOpenInPre.index);
            tailAfterPre = afterPreOpen.slice(outlineOpenInPre.index);
        } else {
            rawPreBody = afterPreOpen;
            tailAfterPre = '';
        }
    }

    const cleanPreBody = stripAngleBracketsInsidePreBody(rawPreBody).trim();
    let tail = tailAfterPre.trim();

    if (tail) {
        tail = tail.replace(new RegExp(`^<${escapedTag}(?=[ \\t]*(?:\\n|$))`, 'i'), `<${safeTag}>`);
        tail = tail.replace(new RegExp(`<\\/${escapedTag}[ \\t]*$`, 'i'), `</${safeTag}>`);

        const tailTags = scanOutlineTags(tail).filter((t) => t.name.toLowerCase() === safeTag.toLowerCase());
        const openings = tailTags.filter((t) => !t.closing && t.complete);
        const closings = tailTags.filter((t) => t.closing && t.complete);

        if (openings.length === 0 && closings.length <= 1) {
            tail = `<${safeTag}>\n\n${tail}`;
        }
        const rechecked = scanOutlineTags(tail).filter((t) => t.name.toLowerCase() === safeTag.toLowerCase());
        const hasOpen = rechecked.some((t) => !t.closing && t.complete);
        const hasClose = rechecked.some((t) => t.closing && t.complete);
        if (hasOpen && !hasClose) {
            tail = `${tail.trimEnd()}\n\n</${safeTag}>`;
        }
    }

    const preBlock = `<pre>\n${cleanPreBody}\n</pre>`;
    return [prefixBeforePre.trim(), preBlock, tail].filter(Boolean).join('\n\n');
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

export const FIVE_POINT_PRE_SELF_AUDIT_CHECKLIST = `### 【五项大纲合理性与人物贴合度复核要求（必须在 <pre>...</pre> 内逐项完成，内部严禁使用任何 < 或 > 符号）】
1. **核对在场人物眼下处境、原有性格与玩家能力保护**：
   - 逐一检查本章涉及的每位重要人物（不限于 {{user}}）此刻具体在经历什么、最关心什么现实事务、受哪些原著性格与角色卡设定约束。检查是否把角色写成了单一刻板的性格符号，或写成了单纯为了配合推进情节而失去自身立场的人物；确保每一步行动都从角色眼下处境与当前已知信息（不得超前知晓后续尚未发生的内情）自然推出。
   - **玩家角色能力保护核查**：检查是否存在把玩家角色自身的能力、魔法、天赋或正面特质写成“失控、泄漏、被污染、遭受反噬”来制造危机的设计——玩家能力只能作为解决问题的手段，阻力必须来自外部局势与其他人物的真实诉求分歧。
2. **核对事件规模是否符合原作风格、相处分寸是否自然**：
   - 把拟定的每一处情节、切入方式与线索放回本作品原作者的一贯写法里核对轻重分寸。特别是对于第一人称内心活动丰富、注重日常群像、察言观色与言外之意的作品（例如《我的青春恋爱喜剧果然有问题》这类日常细腻作品），一次普通的社团委托、顺手买一罐饮料、消息迟迟未回、泡茶时的片刻沉默、一句顺势岔开话题的自嘲，本身就是推动关系的核心情节——不要脱离作品原本尺度硬塞生硬夸张的大事故，也不要在时机未成熟前强行把未说破的心思直接挑明，更不要写成辩论赛那样句句顶嘴。
   - 检查是否存在借角色台词生硬背诵世界观设定，或三言两语就轻易化解长久隔阂的不合理桥段；人物不想深谈时完全可以敷衍、沉默、开句玩笑带过或只做不说。
3. **剔除空泛情绪字眼与无根据刻意讨好 {{user}} 的套路**：
   检查是否存在“莫名心动、从来没人对我这么好、你和别人完全不同”这类凭空编造角色过往人生凄惨、靠贬低原著同伴或既有关系来抬高 {{user}} 普通言行的套话，或只贴空洞形容词却没有具体想法支撑。尊重所有角色在认识 {{user}} 之前完整独立的生活、交际圈与自尊分寸。
4. **检查是否把后续章节的重要场面提前写出，以及多视角原貌是否保留**：
   - 对照下方提供的当前已发生原著进度与后续章节参考摘要，严格检查初稿是否为了凑高潮而把后续尚未到达章节的重要场面、核心秘密揭晓或后期决战提前塞进了本章节点（如 MUST / SHOULD / 世界自转推进表 T1..T5 / 分卷前段）。过渡章节应保留悬念、分阶段逐步展开，踏实写好前置铺垫。
   - 核对本章涉及的原著情节（尤其是 {{user}} 不在场的其他视角或场外动向）：若 {{user}} 此前并未真正改变其前提条件，应忠实保留原著人物原本的选择与事件走向，不要无故删改或强行让所有事围着 {{user}} 打转；只有当 {{user}} 已确实改变前提条件时，才顺着人物性格推演合理的新走向。
5. **检查前文自然衔接、心理与日常留白及自然语言表述**：
   核对本章开头是否自然接续上一轮对话刚结束时的现场气氛、人物位置、身边物件去向与身心状态；保留承载人物关系的心理活动与日常相处空间，删去为了凑事件数量而凭空另开的无关新支线。同时确认全文使用贴合故事背景的自然语言，没有任何网络黑话、圈层术语或评论腔套话。最后用一两句话说明本次定稿修改要点（不在 pre 内默写完整模板表格），随即闭合 pre 并输出完整大纲模板。`;

export function patchOutlineDirectiveForPreAudit(systemText, tagName = 'plot_outline') {
    const safeTag = String(tagName || 'plot_outline').replace(/[^a-zA-Z0-9_-]/g, '') || 'plot_outline';
    const twoStagePrinciple = [
        `## 最高原则一：先在 <pre> 内完成五项大纲复核，再完整输出大纲模板`,
        `1. 正式输出大纲模板前，你**必须**先用 \`<pre>...</pre>\` 标签包裹一段 800～1200 字的**五项大纲合理性、人物性格贴合度与原作风格复核说明**。`,
        `2. **标签提取与显示注意事项（务必遵守）**：在 \`<pre>\` 与 \`</pre>\` 内部，**绝对不要出现任何尖括号 \`<\` 或 \`>\`**！提到任何标签或章节名时一律只写纯字母或中文名称（例如直接写 \`${safeTag}\`、\`MUST\`、\`T1\`、\`GM专用\`，不要带尖括号）。`,
        `3. \`</pre>\` 闭合后换一行，紧接着从模板开头标签 \`<${safeTag}>\` 开始输出填写完整的正式大纲模板，到结尾标签 \`</${safeTag}>\` 结束；结尾标签之后不要输出任何多余文字。`,
        `4. ${NATURAL_LANGUAGE_RULE}`,
        '',
        FIVE_POINT_PRE_SELF_AUDIT_CHECKLIST,
        '',
    ].join('\n');

    const raw = String(systemText ?? '');
    const principleOneRe = /##\s*最高原则一：仅输出模板内容[\s\S]*?(?=##\s*最高原则二)/;
    if (principleOneRe.test(raw)) {
        return raw.replace(principleOneRe, `${twoStagePrinciple}\n`);
    }
    return `${twoStagePrinciple}\n\n${raw}`;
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

export function buildIndependentAuditorPayload({
    draftOutline = '',
    tagName = 'plot_outline',
    templateContent = FALLBACK_OUTLINE_TEMPLATE,
    isSandboxTemplate = false,
    planCtx = null,
    cardSection = '',
    canonCharacterDigest = '',
    mvuStatSection = '',
    worldInfoSection = '',
    priorGuideSection = '',
    transcriptSection = '',
    userRequest = '',
    fateDirectorArc = null,
} = {}) {
    const safeTag = String(tagName || 'plot_outline').replace(/[^a-zA-Z0-9_-]/g, '') || 'plot_outline';
    const orchestrationXml = buildOracleOrchestrationXml(planCtx, { fateDirectorArc });
    const sandboxDoctrineExtra = isSandboxTemplate
        ? `\n\n## 沙盒导演十二步构思补充核对\n${ADAPTED_DIRECTOR_ARCHITECT_COT_PROMPT}`
        : '';

    const system = [
        `你是「故事神谕 × LoreCodex」独立大纲复核编辑，负责核对人物性格连贯性、原著进度边界与作品写作风格。`,
        `上一位作者刚写好了一份初版大纲草稿。你的任务是：**对照原著人物档案、角色卡设定、最近对话实况、当前原著进度边界以及本作品原本的写作风格与事件规模，对初版大纲做一次独立、细致的五项复核，并输出修订后的正式定稿大纲。**`,
        '',
        `## 输出格式要求（请严格按前后两段输出）`,
        `1. 第一段：使用 \`<pre>...</pre>\` 包裹 **800～1200 字** 的五项复核意见与修改说明。`,
        `   - **尖括号禁用说明**：在 \`<pre>\` 与 \`</pre>\` 内部，**绝对不要出现任何尖括号 \`<\` 或 \`>\`**！提到任何标签、字段或编号时只写纯字母或中文名称（如直接写 \`${safeTag}\`、\`MUST\`、\`T1\`、\`C1\`、\`GM专用\`，不要带尖括号）。`,
        `   - 在 \`<pre>\` 内具体指出初版草稿需要调整的地方（例如：哪一处人物言行不符合原有性格或失去了自身立场、哪一处把玩家自身能力写成了惹祸根源、哪一处事件规模脱离了原作风格——比如在注重日常相处与言外之意的作品里写出了生硬夸张的大事故或强行挑明了未到火候的心思、哪一处无根据地刻意讨好玩家角色、哪一处把后续尚未到达章节的重要场面提前搬到了本章或违背了原著其他视角事件的因果、哪一处凭空另开了无关新支线），并写明你的具体修改方案（不要在 pre 内默写完整的模板表格）。`,
        `2. 第二段：\`</pre>\` 闭合后换一行，立即从 \`<${safeTag}>\` 开始输出经过你全面修订后的完整大纲模板，到 \`</${safeTag}>\` 结束（必须完整保留用户大纲模板的章节结构、表格列定义与首尾标签）。结尾标签之后不要附带任何多余文字。`,
        `3. ${NATURAL_LANGUAGE_RULE}`,
        '',
        FIVE_POINT_PRE_SELF_AUDIT_CHECKLIST,
        sandboxDoctrineExtra,
        '',
        `## 目标大纲模板格式（第二段定稿必须遵循此模板结构与首尾标签 \`<${safeTag}>\`）`,
        String(templateContent || FALLBACK_OUTLINE_TEMPLATE).trim(),
        ...(orchestrationXml ? ['', orchestrationXml] : []),
    ].filter(Boolean).join('\n');

    const contextBlocks = [];
    if (cardSection) contextBlocks.push(`=== 当前角色卡设定 ===\n${cardSection}`);
    if (canonCharacterDigest) contextBlocks.push(`=== LoreCodex 原著人物性格与当前阶段已知经历参考 ===\n${canonCharacterDigest}`);
    if (mvuStatSection) contextBlocks.push(`=== 当前实时状态数据（MVU stat_data）===\n${mvuStatSection}`);
    if (priorGuideSection) contextBlocks.push(`=== 当前已启用的各级剧情指导（用于前后衔接参考）===\n${priorGuideSection}`);
    if (worldInfoSection) contextBlocks.push(`=== 世界书背景设定摘要 ===\n${String(worldInfoSection).slice(0, 12000)}`);
    if (transcriptSection) contextBlocks.push(`=== 最近正式对话记录（用于核对开场衔接，最新的在最后）===\n${transcriptSection}`);

    const userPrompt = [
        contextBlocks.join('\n\n'),
        `=== 本次大纲编写要求 ===\n${String(userRequest || '顺着当前对话结束时的现场气氛、人物真实处境与原作风格事件规模，安排下一阶段自然踏实的大纲。').trim()}`,
        `=== 待你独立复核与修订的【初版大纲草稿】===\n${String(draftOutline || '').trim()}`,
        `请开始执行独立复核与修订：先输出内部不含任何 \`<\` 或 \`>\` 字符的 \`<pre>...</pre>\` 复核说明，换行后输出修订定稿的完整 \`<${safeTag}>...</${safeTag}>\`。`,
    ].filter(Boolean).join('\n\n');

    return {
        system,
        messages: [{ role: 'user', content: userPrompt }],
    };
}

/**
 * Count real completed (User -> Assistant) exchanges after floor 0, ignoring opening greetings,
 * system messages, and synthetic Auto-Rewrite / ACU placeholder messages.
 */
export function countCompletedRealExchanges(chat, isIgnoredSyntheticMessage = () => false) {
    if (!Array.isArray(chat) || !chat.length) return 0;
    const effective = chat.filter((m) => m && !m.is_system && !isIgnoredSyntheticMessage(m));
    let exchanges = 0;
    let pendingUserTurn = false;
    for (let i = 0; i < effective.length; i++) {
        const m = effective[i];
        const text = String(m.mes ?? '').trim();
        if (!text) continue;
        if (m.is_user) {
            pendingUserTurn = true;
        } else if (pendingUserTurn) {
            exchanges += 1;
            pendingUserTurn = false;
        }
    }
    return exchanges;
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

function makePlotEntry(content, comment) {
    return {
        comment,
        content,
        keys: [],
        enabled: true,
        type: 'constant',
        position: 'at_depth_as_system',
        order: 9999,
        depth: 4,
        prevent_recursion: true,
    };
}

export function createStoryOracleBridge({
    getSettings,
    saveSettingsDebounced,
    extensionSettings = null,
    getRequestHeaders = null,
    getContext: rawGetContext = null,
    getStContext = null,
    worldInfoMod: rawWorldInfoMod = null,
    getWorldInfoModule = null,
    isIgnoredSyntheticMessage = () => false,
    prepareOraclePlanning,
    onSettingsChanged = null,
    onPlotGuideChanged = null,
}) {
    const getContext = typeof rawGetContext === 'function'
        ? rawGetContext
        : (typeof getStContext === 'function' ? getStContext : () => null);
    const getWorldInfo = () => (typeof getWorldInfoModule === 'function' ? getWorldInfoModule() : rawWorldInfoMod);

    let soApi = null;
    const menuRemovers = [];
    let cachedActivePlotGuide = null;
    let cachedActivePlotGuides = [];
    let cachedActivePlotGuideChatKey = '';
    let cachedOracleProviderBlock = '';
    let autoOutlineRunning = false;
    let pendingAutoRewriteUnsub = null;
    let clickGuardInstalled = false;
    let builtinSeedPromise = null;
    const pendingBooks = new Set();
    const fallbackChatStates = new Map();

    function notifyToast(level, msg) {
        if (typeof globalThis.toastr !== 'undefined' && typeof globalThis.toastr?.[level] === 'function') {
            globalThis.toastr[level](msg);
        }
    }

    function syncBuiltinTemplates({ forceReset = false, allowServerUpload = true, toast = undefined, silentToast = true } = {}) {
        const shouldToast = toast !== undefined ? Boolean(toast) : !silentToast;
        const job = seedBuiltinOutlineTemplatesAndPresets({
            extensionSettings,
            storyOracleApi: soApi || globalThis.StoryOracleAPI || null,
            getRequestHeaders,
            saveSettingsDebounced,
            forceReset,
            allowServerUpload,
        }).then((res) => {
            ensureBuiltinOptionsInOutlineSelect();
            if (shouldToast) {
                notifyToast('success', `已同步 3 套内置大纲模板与「${BUILTIN_DIRECTOR_PRESET_NAME}」预设`);
            }
            return res;
        }).catch((err) => {
            console.warn('[LoreCodex/OracleBridge] seedBuiltinOutlineTemplatesAndPresets failed:', err);
            return { ok: false, error: err?.message || String(err) };
        });
        if (!forceReset) builtinSeedPromise = job;
        return job;
    }

    function ensureBuiltinOptionsInOutlineSelect() {
        if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
        const sel = document.getElementById('so-outline-template-select');
        if (!sel || !sel.options) return;
        const existingValues = new Set(Array.from(sel.options).map((o) => o.value));
        for (const tpl of BUILTIN_OUTLINE_TEMPLATES) {
            if (!existingValues.has(tpl.id) && typeof document.createElement === 'function') {
                const opt = document.createElement('option');
                opt.value = tpl.id;
                opt.textContent = tpl.name;
                sel.appendChild(opt);
            }
        }
    }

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
        const writable = candidates.filter((api) =>
            api
            && typeof api.getLorebookEntries === 'function'
            && (
                typeof api.updateLorebookEntriesWith === 'function'
                || (typeof api.createLorebookEntries === 'function' && typeof api.setLorebookEntries === 'function')
            ),
        );
        return writable.find((api) =>
            (typeof api.getCharWorldbookNames === 'function' && typeof api.rebindCharWorldbooks === 'function')
            || (typeof api.getCharLorebooks === 'function' && typeof api.setCurrentCharLorebooks === 'function'),
        ) || writable[0] || candidates.find((api) => api && typeof api.getLorebookEntries === 'function') || null;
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
            const fallbackTag = getSelectedTemplateInfo().tagName;
            const parsedList = plots
                .map((e) => parsePlotGuideContent(e.content, fallbackTag, {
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

    function getCachedActivePlotGuide(ctx = getContext()) {
        const bookName = getPlotGuideBookName(ctx);
        const chatKey = `${ctx?.chatId ?? ''}::${bookName}`;
        if (!bookName || cachedActivePlotGuideChatKey !== chatKey) return null;
        return cachedActivePlotGuide;
    }

    function getCachedActivePlotGuides(ctx = getContext()) {
        const bookName = getPlotGuideBookName(ctx);
        const chatKey = `${ctx?.chatId ?? ''}::${bookName}`;
        if (!bookName || cachedActivePlotGuideChatKey !== chatKey) return [];
        return cachedActivePlotGuides;
    }

    function findChapterLevelGuide(stackedGuide, targetTagName = 'plot_outline') {
        if (!stackedGuide) return null;
        const list = Array.isArray(stackedGuide.activeGuides) ? stackedGuide.activeGuides : [stackedGuide];
        const targetTier = outlineTierPriority(targetTagName);
        const sameTier = list.filter((g) => g.tier === targetTier);
        return sameTier.at(-1) || (targetTier === 3 ? null : stackedGuide);
    }

    async function writeRotatedPlotGuide(ctx, extractedTagContent, { tagName = '' } = {}) {
        const bookName = getPlotGuideBookName(ctx);
        if (!bookName) throw new Error('未找到当前单人角色，无法写入剧情指导世界书');
        if (pendingBooks.has(bookName)) throw new Error(`世界书「${bookName}」正在写入中，请稍候`);
        pendingBooks.add(bookName);

        const targetTag = extractTagNameFromTemplate(extractedTagContent) || tagName || 'plot_outline';
        const targetTier = outlineTierPriority(targetTag);
        const shouldDisableOldEntry = (oldEntry) => {
            if (!oldEntry || oldEntry.enabled !== true) return false;
            const oldTag = extractTagNameFromTemplate(String(oldEntry.content || '')) || 'plot_outline';
            return outlineTierPriority(oldTag) === targetTier;
        };

        const targetChatId = ctx?.chatId ?? '';
        const targetCharName = ctx?.name2 ?? '';
        const assertSameTarget = () => {
            const cur = getContext();
            if ((cur?.chatId ?? '') !== targetChatId || (cur?.name2 ?? '') !== targetCharName) {
                throw new Error('角色或聊天在生成期间已切换，已取消写入原角色世界书');
            }
        };

        try {
            const worldInfoMod = getWorldInfo();
            const helper = resolvePlotHelperApi(ctx);
            if (helper && typeof helper.getLorebookEntries === 'function' && (
                typeof helper.updateLorebookEntriesWith === 'function'
                || (typeof helper.createLorebookEntries === 'function' && typeof helper.setLorebookEntries === 'function')
            )) {
                let entries;
                try {
                    entries = await helper.getLorebookEntries(bookName);
                } catch (err) {
                    if (typeof helper.createLorebook === 'function') {
                        const createdOk = await helper.createLorebook(bookName);
                        if (createdOk !== true) throw new Error(`创建世界书「${bookName}」失败`);
                        entries = await helper.getLorebookEntries(bookName);
                    } else {
                        throw err;
                    }
                }
                if (!Array.isArray(entries)) entries = [];
                assertSameTarget();

                const plots = getPlotEntriesSorted(entries);
                const nextNum = plots.reduce((mx, e) => Math.max(mx, entryNumber(e)), 0) + 1;
                const comment = plots.length ? `剧情指导${nextNum}` : '剧情指导';
                const newEntry = makePlotEntry(extractedTagContent, comment);
                const enabledOldSameTierUids = new Set(plots.filter(shouldDisableOldEntry).map((e) => e.uid));

                if (typeof helper.updateLorebookEntriesWith === 'function') {
                    await helper.updateLorebookEntriesWith(bookName, (curEntries) => {
                        assertSameTarget();
                        const list = Array.isArray(curEntries) ? curEntries : [];
                        return list
                            .map((e) => (enabledOldSameTierUids.has(e.uid) ? { ...e, enabled: false } : e))
                            .concat(newEntry);
                    });
                } else {
                    await helper.createLorebookEntries(bookName, [newEntry]);
                    if (enabledOldSameTierUids.size > 0) {
                        await helper.setLorebookEntries(
                            bookName,
                            [...enabledOldSameTierUids].map((uid) => ({ uid, enabled: false })),
                        );
                    }
                }

                if (typeof helper.getCharWorldbookNames === 'function' && typeof helper.rebindCharWorldbooks === 'function') {
                    const bindings = helper.getCharWorldbookNames('current');
                    if (bindings && Array.isArray(bindings.additional) && bindings.primary !== bookName && !bindings.additional.includes(bookName)) {
                        await helper.rebindCharWorldbooks('current', {
                            primary: bindings.primary,
                            additional: [...bindings.additional, bookName],
                        });
                    }
                } else if (typeof helper.getCharLorebooks === 'function' && typeof helper.setCurrentCharLorebooks === 'function') {
                    const bindings = helper.getCharLorebooks();
                    if (bindings && Array.isArray(bindings.additional) && bindings.primary !== bookName && !bindings.additional.includes(bookName)) {
                        await helper.setCurrentCharLorebooks({
                            ...bindings,
                            additional: [...bindings.additional, bookName],
                        });
                    }
                }

                const refreshed = await readActivePlotGuide(getContext());
                onPlotGuideChanged?.(refreshed);
                return { ok: true, bookName, comment, tagName: targetTag, guide: refreshed };
            }

            if (worldInfoMod && typeof worldInfoMod.loadWorldInfo === 'function' && typeof worldInfoMod.saveWorldInfo === 'function') {
                let data = await worldInfoMod.loadWorldInfo(bookName).catch(() => null);
                if (!data || typeof data !== 'object') data = { entries: {} };
                if (!data.entries || typeof data.entries !== 'object') data.entries = {};
                const allEntries = Object.values(data.entries);
                const plots = allEntries
                    .filter((e) => typeof e?.comment === 'string' && PLOT_ENTRY_RE.test(e.comment))
                    .sort((a, b) => entryNumber(a) - entryNumber(b));
                for (const old of plots) {
                    const oldTag = extractTagNameFromTemplate(String(old?.content || '')) || 'plot_outline';
                    if (!old.disable && outlineTierPriority(oldTag) === targetTier) {
                        old.disable = true;
                    }
                }
                const nextNum = plots.reduce((mx, e) => Math.max(mx, entryNumber(e)), 0) + 1;
                const comment = plots.length ? `剧情指导${nextNum}` : '剧情指导';
                const nextUid = allEntries.reduce((mx, e) => Math.max(mx, Number(e?.uid) || 0), -1) + 1;
                const created = typeof worldInfoMod.createWorldInfoEntry === 'function'
                    ? worldInfoMod.createWorldInfoEntry(bookName, data)
                    : (data.entries[nextUid] = { uid: nextUid });
                Object.assign(created, {
                    comment,
                    content: extractedTagContent,
                    key: [],
                    constant: true,
                    disable: false,
                    position: 4,
                    depth: 4,
                    order: 9999,
                    role: 0,
                    preventRecursion: true,
                });
                await worldInfoMod.saveWorldInfo(bookName, data, true);
                const avatar = ctx?.characters?.[ctx?.characterId]?.avatar;
                if (avatar && typeof worldInfoMod.charUpdateAddAuxWorld === 'function') {
                    await worldInfoMod.charUpdateAddAuxWorld(avatar, bookName).catch(() => {});
                }
                const refreshed = await readActivePlotGuide(getContext());
                onPlotGuideChanged?.(refreshed);
                return { ok: true, bookName, comment, tagName: targetTag, guide: refreshed };
            }

            throw new Error('未检测到可用的世界书写入接口（需要酒馆助手 TavernHelper 或 ST world-info 模块）');
        } finally {
            pendingBooks.delete(bookName);
        }
    }

    function getSelectedTemplateInfo() {
        let selectedId = '';
        let templates = null;
        try {
            if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
                const domVal = document.getElementById('so-outline-template-select')?.value;
                if (domVal) selectedId = String(domVal).trim();
            }
        } catch (_) {}
        try {
            if (typeof localStorage !== 'undefined') {
                if (!selectedId) selectedId = localStorage.getItem(SO_OUTLINE_SELECTED_KEY) || 'default';
                const rawList = localStorage.getItem(SO_OUTLINE_STORAGE_KEY);
                if (rawList) templates = JSON.parse(rawList);
            }
        } catch (_) {}
        if (!selectedId) selectedId = 'default';

        if (Array.isArray(templates) && templates.length) {
            const matched = templates.find((t) => t && t.id === selectedId);
            if (matched?.content) {
                const tagName = extractTagNameFromTemplate(matched.content) || 'plot_outline';
                return {
                    id: matched.id,
                    name: matched.name || matched.id,
                    content: matched.content,
                    tagName,
                    isSandboxTemplate: matched.id === SANDBOX_DIRECTOR_TEMPLATE_ID || /世界运行基本原则|SANDBOX DOCTRINE|世界自转推进表/i.test(matched.content),
                };
            }
        }
        const builtin = BUILTIN_OUTLINE_TEMPLATES.find((t) => t.id === selectedId);
        if (builtin) {
            return {
                id: builtin.id,
                name: builtin.name,
                content: builtin.content,
                tagName: builtin.tagName,
                isSandboxTemplate: builtin.id === SANDBOX_DIRECTOR_TEMPLATE_ID,
            };
        }
        if (Array.isArray(templates) && templates[0]?.content) {
            const first = templates[0];
            return {
                id: first.id || 'default',
                name: first.name || '默认模板',
                content: first.content,
                tagName: extractTagNameFromTemplate(first.content) || 'plot_outline',
                isSandboxTemplate: /世界运行基本原则|SANDBOX DOCTRINE|世界自转推进表/i.test(first.content),
            };
        }
        return {
            id: 'default',
            name: '默认模板',
            content: FALLBACK_OUTLINE_TEMPLATE,
            tagName: 'plot_outline',
            isSandboxTemplate: false,
        };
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

    async function loadMvuStatText() {
        try {
            const pwin = (typeof window !== 'undefined' && window.parent) ? window.parent : globalThis;
            const Mvu = pwin?.Mvu || globalThis.Mvu;
            if (!Mvu || typeof Mvu.getMvuData !== 'function') return '';
            const data = Mvu.getMvuData({ type: 'message', message_id: 'latest' });
            const stat = (data && data.stat_data) ? data.stat_data : (data ?? null);
            return stat ? JSON.stringify(stat, null, 2).slice(0, 6000) : '';
        } catch (_) {
            return '';
        }
    }

    function recordOutlineToStoryOracleHistory(userPromptLabel, finalOutputText) {
        const ctx = getContext();
        const md = ctx?.chatMetadata || ctx?.chat_metadata;
        let appendedViaUi = false;
        if (soApi && typeof soApi.unsafe?.eval === 'function') {
            try {
                const activeRoom = soApi.unsafe.eval('typeof convoStreamKey === "string" ? convoStreamKey : ""');
                if (activeRoom === 'outline' && typeof soApi.appendReply === 'function') {
                    soApi.unsafe.eval(
                        `if (Array.isArray(convo)) { const uEntry = { id: ++cidSeq, role: 'user', content: ${JSON.stringify(userPromptLabel)} }; if (typeof addMessage === 'function') { uEntry._el = addMessage('user', uEntry.content, uEntry); } convo.push(uEntry); }`,
                    );
                    soApi.appendReply(finalOutputText, { render: 'markdown' });
                    appendedViaUi = true;
                }
            } catch (_) {}
        }
        if (!appendedViaUi && md && typeof md === 'object') {
            let roomKey = 'storyOracle_convo_outline';
            if (soApi && typeof soApi.unsafe?.eval === 'function') {
                try {
                    const resolvedKey = soApi.unsafe.eval(
                        'typeof ENABLE_CHAT_FILES !== "undefined" && ENABLE_CHAT_FILES && typeof soRoomKeyFor === "function" ? soRoomKeyFor("outline") : "storyOracle_convo_outline"',
                    );
                    if (typeof resolvedKey === 'string' && resolvedKey) roomKey = resolvedKey;
                } catch (_) {}
            }
            const list = Array.isArray(md[roomKey]) ? [...md[roomKey]] : [];
            const baseId = list.reduce((mx, item) => Math.max(mx, Number(item?.id) || 0), 0) + 1;
            list.push(
                { id: baseId, role: 'user', content: userPromptLabel },
                { id: baseId + 1, role: 'assistant', content: finalOutputText },
            );
            md[roomKey] = list;
            saveChatMetaSafe(ctx);
        }
    }

    function ensureAutoOutlineChatState(ctx = getContext()) {
        const md = ctx?.chatMetadata || ctx?.chat_metadata;
        if (!md || typeof md !== 'object') {
            const key = `${ctx?.chatId ?? ''}::${ctx?.name2 ?? ''}`;
            if (!fallbackChatStates.has(key)) {
                fallbackChatStates.set(key, {
                    version: 1,
                    activeGuideComment: '',
                    anchorExchangeCount: null,
                    lastTriggeredAtExchange: -1,
                    totalAutoChapters: 0,
                });
            }
            return fallbackChatStates.get(key);
        }
        if (!md.lorecodex_auto_outline || typeof md.lorecodex_auto_outline !== 'object') {
            md.lorecodex_auto_outline = {
                version: 1,
                activeGuideComment: '',
                anchorExchangeCount: null,
                lastTriggeredAtExchange: -1,
                totalAutoChapters: 0,
            };
        }
        return md.lorecodex_auto_outline;
    }

    function saveChatMetaSafe(ctx = getContext()) {
        try {
            if (typeof ctx?.saveMetadataDebounced === 'function') ctx.saveMetadataDebounced();
            else if (typeof ctx?.saveMetadata === 'function') Promise.resolve(ctx.saveMetadata()).catch(() => {});
        } catch (_) {}
    }

    function checkStoryOracleSequenceCompleted(ctx, latestAiMsg) {
        const md = ctx?.chatMetadata || ctx?.chat_metadata;
        const seq = md?.storyOracle_seq;
        if (!seq || typeof seq !== 'object' || !Array.isArray(seq.beats) || !seq.beats.length) return false;
        if (seq.completed === true) return true;
        const rawMes = String(latestAiMsg?.mes || '');
        const totalBeats = seq.beats.length;
        const pulseRe = /<so_seq\b[^>\r\n]*>\s*拍\s*=\s*(\d+)\s+码\s*=\s*[A-Z0-9]{4}\s+状态\s*=\s*已达成/g;
        let m;
        while ((m = pulseRe.exec(rawMes))) {
            if (Number(m[1]) >= totalBeats) return true;
        }
        return false;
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

    function injectOrchestrationIntoOutlineResult(origOut, orchestrationXml, {
        patchSingleCallPre = false,
        tagName = 'plot_outline',
        isSandboxTemplate = false,
    } = {}) {
        const base = (typeof origOut === 'string')
            ? { system: origOut, messages: [] }
            : {
                system: String(origOut?.system || ''),
                messages: Array.isArray(origOut?.messages) ? origOut.messages.map((m) => ({ ...m })) : [],
            };

        const alreadyHasSandboxCot = base.system.includes('十二步构思与人物连贯性核查准则')
            || base.messages.some((m) => String(m?.content || '').includes('十二步构思与人物连贯性核查准则'));

        const transformDirective = (txt) => {
            let next = String(txt || '');
            if (patchSingleCallPre) {
                next = patchOutlineDirectiveForPreAudit(next, tagName);
            }
            if (isSandboxTemplate && !alreadyHasSandboxCot) {
                next = `${ADAPTED_DIRECTOR_ARCHITECT_MAIN_PROMPT}\n\n${next}\n\n${ADAPTED_DIRECTOR_ARCHITECT_COT_PROMPT}`;
            }
            if (orchestrationXml && !next.includes('<lorecodex_oracle_orchestration')) {
                next = `${next}\n\n${orchestrationXml}`;
            }
            return next;
        };

        if (base.system.trim()) {
            base.system = transformDirective(base.system);
            return base;
        }
        const sysIdx = base.messages.findIndex((m) =>
            m?.role === 'system' && (/最高原则|大纲模板|<plot_outline>|<volume_outline>|<arc_outline>/i.test(String(m.content || ''))),
        );
        if (sysIdx >= 0) {
            base.messages[sysIdx] = {
                ...base.messages[sysIdx],
                content: transformDirective(base.messages[sysIdx].content),
            };
        } else if (orchestrationXml || isSandboxTemplate || patchSingleCallPre) {
            base.messages.unshift({ role: 'system', content: transformDirective('') });
        }
        return base;
    }

    function flattenOnSendToMessages(payload, fallbackUserText = '') {
        const out = [];
        if (payload?.system && String(payload.system).trim()) {
            out.push({ role: 'system', content: String(payload.system) });
        }
        if (Array.isArray(payload?.messages) && payload.messages.length) {
            for (const m of payload.messages) {
                if (m && typeof m.content === 'string' && m.content.trim()) {
                    out.push({ role: m.role || 'user', content: m.content });
                }
            }
        } else if (fallbackUserText) {
            out.push({ role: 'user', content: fallbackUserText });
        }
        return out;
    }

    async function collectAuditorContextSections(ctx, api) {
        const bookName = getPlotGuideBookName(ctx);
        const settings = api?.context?.getSettings?.() || {};
        let cardSection = '';
        let worldInfoSection = '';
        let transcriptSection = '';
        try {
            if (!settings || settings.includeCard !== false) {
                cardSection = api?.context?.buildCardSection?.(ctx) || '';
            }
        } catch (_) {}
        try {
            worldInfoSection = await Promise.resolve(
                api?.context?.buildWorldInfo?.({ excludeBooks: bookName ? [bookName] : [] }),
            ).catch(() => '') || '';
        } catch (_) {}
        try {
            transcriptSection = api?.context?.buildTranscript?.(ctx) || '';
        } catch (_) {}
        const mvuStatSection = (!settings || settings.chatIncludeStat !== false)
            ? await loadMvuStatText()
            : '';
        const priorGuide = await readActivePlotGuide(ctx);
        const priorGuides = getCachedActivePlotGuides(ctx);
        const priorGuideSection = priorGuides.length > 1
            ? priorGuides.map((g) => `--- ${g.comment} (${g.tagName}) ---\n${g.content}`).join('\n\n')
            : (priorGuide?.content || '');
        return {
            cardSection,
            worldInfoSection,
            transcriptSection,
            mvuStatSection,
            priorGuide,
            priorGuides,
            priorGuideSection,
        };
    }

    function wrapOutlineOnSend(origOnSend) {
        if (origOnSend?.__loreCodexWrapped) return origOnSend;
        const wrapped = async function loreCodexWrappedOutlineOnSend(userText, ctx, api) {
            const activeApi = api || soApi || globalThis.StoryOracleAPI;
            const liveCtx = ctx || activeApi?.context?.getContext?.() || getContext();
            const cfg = getSettings();
            const tpl = getSelectedTemplateInfo();

            let planCtx = null;
            if (cfg.enabled && typeof prepareOraclePlanning === 'function') {
                planCtx = await prepareOraclePlanning({
                    mode: 'outline',
                    userText: String(userText || ''),
                    ctx: liveCtx,
                }).catch((e) => {
                    console.warn('[LoreCodex/OracleBridge] prepareOraclePlanning(outline) failed:', e);
                    return null;
                });
                updateCachedOracleProviderBlock(planCtx);
            }

            const origOut = await origOnSend(userText, liveCtx, activeApi);
            const origTextSample = typeof origOut === 'string'
                ? origOut
                : [origOut?.system || '', ...(origOut?.messages || []).map((m) => m?.content || '')].join('\n');
            const detectedTagFromOrig = extractTagNameFromTemplate(origTextSample);
            const tagName = detectedTagFromOrig || tpl.tagName || 'plot_outline';
            const isSandboxTemplate = tpl.isSandboxTemplate || /世界运行基本原则|SANDBOX DOCTRINE|世界自转推进表/i.test(origTextSample);

            const fateDirectorArc = readFateDirectorActiveArc(liveCtx);
            const orchestrationXml = planCtx && planCtx.enabled !== false
                ? buildOracleOrchestrationXml(planCtx, { fateDirectorArc })
                : '';

            const useTwoCallAudit = cfg.independentOutlineAudit !== false && typeof activeApi?.run === 'function';
            if (!useTwoCallAudit) {
                return injectOrchestrationIntoOutlineResult(origOut, orchestrationXml, {
                    patchSingleCallPre: true,
                    tagName,
                    isSandboxTemplate,
                });
            }

            // Two-Call Independent Pipeline:
            // Call 1: Draft Planner
            renderOutlineBarStatus('第 1/2 步：正在结合原著当前进度与原作风格起草初版大纲…');
            const plannerPayload = injectOrchestrationIntoOutlineResult(origOut, orchestrationXml, {
                patchSingleCallPre: false,
                tagName,
                isSandboxTemplate,
            });
            const plannerMessages = flattenOnSendToMessages(plannerPayload, String(userText || ''));
            let draftOutline = '';
            try {
                const draftRes = await activeApi.run(plannerMessages);
                draftOutline = extractRunResultText(draftRes);
            } catch (err) {
                console.warn('[LoreCodex/OracleBridge] Call 1 draft planner failed, falling back to single-call:', err);
                renderOutlineBarStatus();
                return injectOrchestrationIntoOutlineResult(origOut, orchestrationXml, {
                    patchSingleCallPre: true,
                    tagName,
                    isSandboxTemplate,
                });
            }

            // Call 2: Independent Review & Revision
            renderOutlineBarStatus('第 2/2 步：正在独立复核人物性格连贯性、事件规模与原著进度边界…');
            const sections = await collectAuditorContextSections(liveCtx, activeApi);
            return buildIndependentAuditorPayload({
                draftOutline,
                tagName,
                templateContent: tpl.content,
                isSandboxTemplate,
                planCtx,
                cardSection: sections.cardSection,
                canonCharacterDigest: planCtx?.canonCharacterDigest || '',
                mvuStatSection: sections.mvuStatSection,
                worldInfoSection: sections.worldInfoSection,
                priorGuideSection: sections.priorGuideSection,
                transcriptSection: sections.transcriptSection,
                userRequest: userText,
                fateDirectorArc,
            });
        };
        wrapped.__loreCodexWrapped = true;
        return wrapped;
    }

    async function runAutoOutlineNow({
        userText = '',
        reason = 'manual_button',
        completedExchanges = null,
        templateId = '',
        signal = null,
    } = {}) {
        if (autoOutlineRunning) {
            return { ok: false, skipped: true, reason: 'already_running' };
        }
        const activeApi = soApi || globalThis.StoryOracleAPI;
        if (!activeApi || typeof activeApi.run !== 'function') {
            notifyToast('warning', '未检测到已就绪的「故事神谕 (Story Oracle)」扩展，无法生成大纲');
            return { ok: false, skipped: true, reason: 'story_oracle_unavailable' };
        }
        const ctx = activeApi.context?.getContext?.() || getContext();
        if (!ctx || ctx.groupId || !String(ctx.name2 || '').trim()) {
            return { ok: false, skipped: true, reason: 'no_single_character_chat' };
        }

        const chatIdAtStart = ctx.chatId ?? '';
        const charNameAtStart = ctx.name2;
        autoOutlineRunning = true;
        renderOutlineBarStatus('正在生成大纲：第 1/2 步 查阅原著并起草初稿…');

        try {
            if (builtinSeedPromise) await builtinSeedPromise.catch(() => {});
            const cfg = getSettings();
            const explicitBuiltin = templateId ? BUILTIN_OUTLINE_TEMPLATES.find((t) => t.id === templateId) : null;
            const tpl = explicitBuiltin
                ? {
                    id: explicitBuiltin.id,
                    name: explicitBuiltin.name,
                    content: explicitBuiltin.content,
                    tagName: explicitBuiltin.tagName,
                    isSandboxTemplate: explicitBuiltin.id === SANDBOX_DIRECTOR_TEMPLATE_ID,
                }
                : getSelectedTemplateInfo();
            const tagName = tpl.tagName || 'plot_outline';
            const sections = await collectAuditorContextSections(ctx, activeApi);
            const chapterGuide = findChapterLevelGuide(sections.priorGuide, tagName);
            const defaultDirectivePrompt = chapterGuide
                ? `上一阶段（${chapterGuide.comment}）已完成推进。请自然接续最近对话结束时的现场气氛、人物眼下关心的事与原作风格事件规模，编写下一阶段大纲。`
                : `请根据最近几轮正式对话已经建立的现场处境、人物相处分寸与原作风格事件规模，编写当前阶段大纲。`;
            const effectiveRequest = String(userText || defaultDirectivePrompt).trim();

            let planCtx = null;
            if (cfg.enabled && typeof prepareOraclePlanning === 'function') {
                planCtx = await prepareOraclePlanning({
                    mode: 'outline',
                    userText: effectiveRequest,
                    ctx,
                    signal,
                }).catch((e) => {
                    console.warn('[LoreCodex/OracleBridge] auto-outline prepareOraclePlanning failed:', e);
                    return null;
                });
                updateCachedOracleProviderBlock(planCtx);
            }

            const fateDirectorArc = readFateDirectorActiveArc(ctx);
            const orchestrationXml = planCtx && planCtx.enabled !== false
                ? buildOracleOrchestrationXml(planCtx, { fateDirectorArc })
                : '';

            const soSettings = activeApi.context?.getSettings?.() || {};
            const baseOutlineSys = (typeof soSettings.outlineSystemPrompt === 'string' && soSettings.outlineSystemPrompt.trim())
                ? soSettings.outlineSystemPrompt.trim()
                : FALLBACK_OUTLINE_SYSTEM_PROMPT;

            const useTwoCallAudit = cfg.independentOutlineAudit !== false;
            const sandboxBlocks = tpl.isSandboxTemplate
                ? [ADAPTED_DIRECTOR_ARCHITECT_MAIN_PROMPT, ADAPTED_DIRECTOR_ARCHITECT_COT_PROMPT]
                : [];
            const plannerDirective = useTwoCallAudit
                ? [sandboxBlocks[0], baseOutlineSys, tpl.content, sandboxBlocks[1], orchestrationXml].filter(Boolean).join('\n\n')
                : [sandboxBlocks[0], patchOutlineDirectiveForPreAudit(`${baseOutlineSys}\n\n${tpl.content}`, tagName), sandboxBlocks[1], orchestrationXml].filter(Boolean).join('\n\n');

            const plannerContextParts = [plannerDirective];
            if (sections.cardSection) plannerContextParts.push(sections.cardSection);
            if (sections.mvuStatSection) plannerContextParts.push(`=== 当前状态数据（stat_data）===\n${sections.mvuStatSection}`);
            if (sections.worldInfoSection) plannerContextParts.push(`=== 世界书 / 背景设定 ===\n${sections.worldInfoSection}`);
            if (sections.priorGuideSection) plannerContextParts.push(`=== 已启用剧情指导（仅供前后衔接参考，请勿重复已发生节点）===\n${sections.priorGuideSection}`);
            if (sections.transcriptSection) plannerContextParts.push(`=== 故事对话记录（最新的在最后）===\n${sections.transcriptSection}`);

            let plannerSystem = plannerContextParts.filter(Boolean).join('\n\n');
            if (typeof ctx.substituteParams === 'function') {
                try { plannerSystem = ctx.substituteParams(plannerSystem); } catch (_) {}
            }

            const plannerMessages = [
                { role: 'system', content: plannerSystem },
                { role: 'user', content: effectiveRequest },
            ];

            // Call 1: Draft Planner
            const draftRes = await activeApi.run(plannerMessages, signal ? { signal } : {});
            const draftRaw = extractRunResultText(draftRes);
            if ((getContext()?.chatId ?? '') !== chatIdAtStart || (getContext()?.name2 ?? '') !== charNameAtStart) {
                return { ok: false, skipped: true, reason: 'chat_changed_mid_flight' };
            }

            let rawFinal = draftRaw;
            if (useTwoCallAudit) {
                // Call 2: Independent Review & Revision
                renderOutlineBarStatus('正在生成大纲：第 2/2 步 独立复核人物性格、事件规模与原著进度…');
                const auditor = buildIndependentAuditorPayload({
                    draftOutline: draftRaw,
                    tagName,
                    templateContent: tpl.content,
                    isSandboxTemplate: tpl.isSandboxTemplate,
                    planCtx,
                    cardSection: sections.cardSection,
                    canonCharacterDigest: planCtx?.canonCharacterDigest || '',
                    mvuStatSection: sections.mvuStatSection,
                    worldInfoSection: sections.worldInfoSection,
                    priorGuideSection: sections.priorGuideSection,
                    transcriptSection: sections.transcriptSection,
                    userRequest: effectiveRequest,
                    fateDirectorArc,
                });
                let auditorSystem = auditor.system;
                if (typeof ctx.substituteParams === 'function') {
                    try { auditorSystem = ctx.substituteParams(auditorSystem); } catch (_) {}
                }
                const auditRes = await activeApi.run(
                    [{ role: 'system', content: auditorSystem }, ...auditor.messages],
                    signal ? { signal } : {},
                );
                rawFinal = extractRunResultText(auditRes);
                if ((getContext()?.chatId ?? '') !== chatIdAtStart || (getContext()?.name2 ?? '') !== charNameAtStart) {
                    return { ok: false, skipped: true, reason: 'chat_changed_mid_flight' };
                }
            }

            const sanitizedFull = sanitizePreAndOutlineOutput(rawFinal, tagName);
            const extractedOutline = extractTagContentFromEnd(sanitizedFull, tagName);
            if (!extractedOutline) {
                throw new Error(`生成结果未包含完整的 <${tagName}>...</${tagName}> 大纲标签`);
            }

            const writeRes = await writeRotatedPlotGuide(getContext(), extractedOutline, { tagName });
            const exchangesNow = completedExchanges ?? countCompletedRealExchanges(getContext()?.chat, isIgnoredSyntheticMessage);
            const state = ensureAutoOutlineChatState(getContext());
            if (outlineTierPriority(tagName) === 3) {
                state.activeGuideComment = writeRes.comment;
                state.anchorExchangeCount = exchangesNow;
                state.lastTriggeredAtExchange = exchangesNow;
            }
            state.totalAutoChapters = (Number(state.totalAutoChapters) || 0) + 1;
            saveChatMetaSafe(getContext());

            const autoLabel = `[LoreCodex ${reason === 'manual_button' || reason === 'drawer_manual' ? '手动生成大纲' : '自动更新大纲'}${useTwoCallAudit ? ' · 含独立复核' : ''} -> ${writeRes.comment} (${tagName})] ${effectiveRequest}`;
            recordOutlineToStoryOracleHistory(autoLabel, sanitizedFull);

            notifyToast('success', `LoreCodex 已${useTwoCallAudit ? '完成独立复核并' : ''}写入「${writeRes.comment}」`);
            return {
                ok: true,
                reason,
                twoCallAudited: useTwoCallAudit,
                bookName: writeRes.bookName,
                comment: writeRes.comment,
                tagName,
                fullOutput: sanitizedFull,
                extractedOutline,
                guide: writeRes.guide,
            };
        } catch (err) {
            console.warn('[LoreCodex/OracleBridge] runAutoOutlineNow failed:', err);
            notifyToast('warning', `LoreCodex 大纲生成失败：${err?.message || err}`);
            return { ok: false, error: err?.message || String(err) };
        } finally {
            autoOutlineRunning = false;
            renderOutlineBarStatus();
        }
    }

    async function evaluateAutoOutlineAfterTurn(messageIndex, triggerSource = 'message_received') {
        const cfg = getSettings();
        if (!cfg.autoOutlineTakeover) return { triggered: false, reason: 'takeover_disabled' };
        if (autoOutlineRunning) return { triggered: false, reason: 'already_running' };

        const ctx = getContext();
        if (!ctx || ctx.groupId || !String(ctx.name2 || '').trim() || !Array.isArray(ctx.chat)) {
            return { triggered: false, reason: 'invalid_context' };
        }
        if (!Number.isInteger(messageIndex) || messageIndex <= 0) {
            return { triggered: false, reason: 'opening_greeting_protected' };
        }
        const targetMsg = ctx.chat[messageIndex];
        if (!targetMsg || targetMsg.is_user || targetMsg.is_system || isIgnoredSyntheticMessage(targetMsg) || !String(targetMsg.mes || '').trim()) {
            return { triggered: false, reason: 'non_assistant_message' };
        }

        const completedExchanges = countCompletedRealExchanges(ctx.chat, isIgnoredSyntheticMessage);
        if (completedExchanges <= 0) {
            return { triggered: false, reason: 'no_completed_exchanges' };
        }

        const state = ensureAutoOutlineChatState(ctx);
        const stackedGuide = await readActivePlotGuide(ctx);
        const selectedTpl = getSelectedTemplateInfo();
        const activeChapterGuide = findChapterLevelGuide(stackedGuide, selectedTpl.tagName);

        // Opening Delay Guard:
        // When NO active chapter-tier `剧情指导*` exists yet, NEVER auto-generate before `autoOutlineWarmupTurns`!
        if (!activeChapterGuide) {
            const warmup = normalizeWarmupTurns(cfg.autoOutlineWarmupTurns, 3);
            if (warmup === 0) {
                renderOutlineBarStatus();
                return { triggered: false, reason: 'warmup_zero_manual_first_chapter_only', completedExchanges };
            }
            if (completedExchanges < warmup) {
                renderOutlineBarStatus();
                return { triggered: false, reason: 'opening_warmup_grace', completedExchanges, warmup };
            }
            if (state.lastTriggeredAtExchange === completedExchanges) {
                return { triggered: false, reason: 'already_triggered_this_exchange', completedExchanges };
            }
            const res = await runAutoOutlineNow({
                reason: `warmup_reached_${triggerSource}`,
                completedExchanges,
            });
            return { triggered: Boolean(res?.ok), reason: 'warmup_bootstrap', result: res };
        }

        if (state.lastTriggeredAtExchange === completedExchanges) {
            renderOutlineBarStatus();
            return { triggered: false, reason: 'already_triggered_this_exchange', completedExchanges };
        }

        const guideChanged = Boolean(state.activeGuideComment && state.activeGuideComment !== activeChapterGuide.comment);
        if (!state.activeGuideComment || guideChanged || typeof state.anchorExchangeCount !== 'number') {
            state.activeGuideComment = activeChapterGuide.comment;
            // Anchor to current completedExchanges when first discovering an existing guide mid-session
            // OR when user manually wrote a new guide, so existing chats count interval from now cleanly.
            state.anchorExchangeCount = completedExchanges;
            saveChatMetaSafe(ctx);
            if (guideChanged) {
                renderOutlineBarStatus();
                return { triggered: false, reason: 'reanchored_to_new_manual_guide', completedExchanges };
            }
        }

        const interval = normalizeIntervalTurns(cfg.autoOutlineIntervalTurns, 6);
        const turnsInChapter = Math.max(0, completedExchanges - (state.anchorExchangeCount || 0));
        const seqCompleted = checkStoryOracleSequenceCompleted(ctx, targetMsg);

        if (turnsInChapter < interval && !seqCompleted) {
            renderOutlineBarStatus();
            return { triggered: false, reason: 'chapter_in_progress', turnsInChapter, interval };
        }

        const res = await runAutoOutlineNow({
            reason: seqCompleted ? 'sequence_completed' : 'interval_reached',
            completedExchanges,
        });
        return { triggered: Boolean(res?.ok), reason: seqCompleted ? 'sequence_completed' : 'interval_reached', result: res };
    }

    async function onMainMessageReceived(messageId, type) {
        const cfg = getSettings();
        if (!cfg.autoOutlineTakeover) return { triggered: false, reason: 'takeover_disabled' };

        if (type === 'first_message' || type === 'quiet' || type === 'impersonate') {
            return { triggered: false, reason: `ignored_type_${type}` };
        }
        const idx = Number(messageId);
        if (!Number.isInteger(idx) || idx <= 0) {
            return { triggered: false, reason: 'floor_zero_protected' };
        }

        const ar = globalThis.AutoRewriteAPI;
        if ((type === 'normal' || !type) && ar && (
            ar.shouldDeferPostReply?.(idx)
            || ar.isPendingForMessage?.(idx)
            || ar.isRewriting?.(idx)
        )) {
            if (pendingAutoRewriteUnsub) {
                try { pendingAutoRewriteUnsub(); } catch (_) {}
                pendingAutoRewriteUnsub = null;
            }
            const chatIdAtDefer = getContext()?.chatId ?? '';
            if (typeof ar.subscribe === 'function') {
                pendingAutoRewriteUnsub = ar.subscribe((st) => {
                    if (st && (st.pending || st.running)) return;
                    if (ar.shouldDeferPostReply?.(idx) || ar.isRewriting?.(idx)) return;
                    const unsub = pendingAutoRewriteUnsub;
                    pendingAutoRewriteUnsub = null;
                    try { unsub?.(); } catch (_) {}
                    if ((getContext()?.chatId ?? '') !== chatIdAtDefer) return;
                    void evaluateAutoOutlineAfterTurn(idx, 'auto_rewrite_settled');
                });
            }
            return { triggered: false, deferredToAutoRewrite: true };
        }

        if (pendingAutoRewriteUnsub) {
            try { pendingAutoRewriteUnsub(); } catch (_) {}
            pendingAutoRewriteUnsub = null;
        }
        return await evaluateAutoOutlineAfterTurn(idx, type || 'normal');
    }

    function onChatChanged() {
        if (pendingAutoRewriteUnsub) {
            try { pendingAutoRewriteUnsub(); } catch (_) {}
            pendingAutoRewriteUnsub = null;
        }
        cachedActivePlotGuide = null;
        cachedActivePlotGuides = [];
        cachedActivePlotGuideChatKey = '';
        cachedOracleProviderBlock = '';
        void readActivePlotGuide(getContext()).then(() => renderOutlineBarStatus());
    }

    function setAutoOutlineTakeover(nextEnabled, { silent = false, silentToast = false } = {}) {
        const cfg = getSettings();
        cfg.autoOutlineTakeover = Boolean(nextEnabled);
        saveSettingsDebounced?.();
        syncTakeoverControlsInDom();
        onSettingsChanged?.(cfg);
        if (!silent && !silentToast) {
            const warmup = normalizeWarmupTurns(cfg.autoOutlineWarmupTurns, 3);
            const interval = normalizeIntervalTurns(cfg.autoOutlineIntervalTurns, 6);
            notifyToast(
                'info',
                cfg.autoOutlineTakeover
                    ? `已开启自动更新大纲（开局延后 ${warmup} 轮，每章间隔 ${interval} 轮；点击开关本身不会立即生成，如需马上生成请点「立即生成大纲」）`
                    : '已关闭自动更新大纲',
            );
        }
        return cfg.autoOutlineTakeover;
    }

    function setIndependentOutlineAudit(nextEnabled, { silent = false, silentToast = false } = {}) {
        const cfg = getSettings();
        cfg.independentOutlineAudit = Boolean(nextEnabled);
        saveSettingsDebounced?.();
        syncTakeoverControlsInDom();
        onSettingsChanged?.(cfg);
        if (!silent && !silentToast) {
            notifyToast(
                'info',
                cfg.independentOutlineAudit
                    ? '已开启生成后独立复核大纲（起草初稿后自动再复核一次人物性格、原著进度与写作风格）'
                    : '已切换为单次生成（大纲开头附带自查说明）',
            );
        }
        return cfg.independentOutlineAudit;
    }

    function injectBridgeStyles() {
        if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
        if (document.getElementById?.('lorecodex-so-bridge-style')) return;
        const head = document.head || document.documentElement;
        if (!head || typeof head.appendChild !== 'function') return;
        const style = document.createElement('style');
        style.id = 'lorecodex-so-bridge-style';
        style.textContent = `
            #so-window .so-content pre {
                white-space: pre-wrap !important;
                word-break: break-word !important;
                overflow-wrap: anywhere !important;
                max-height: 260px;
                overflow-y: auto;
                padding: 10px 12px;
                border-radius: 8px;
                background: rgba(0, 0, 0, 0.26);
                border: 1px solid rgba(148, 163, 184, 0.25);
                font-size: 0.88em;
                line-height: 1.55;
                margin-bottom: 10px;
            }
            .so-lc-takeover-panel {
                margin-top: 8px;
                padding: 8px 10px;
                border-radius: 8px;
                background: rgba(15, 23, 42, 0.35);
                border: 1px solid rgba(74, 222, 128, 0.28);
                display: flex;
                flex-direction: column;
                gap: 6px;
            }
            .so-lc-takeover-btns {
                display: flex;
                flex-wrap: wrap;
                gap: 6px;
                align-items: center;
            }
            .so-lc-btn {
                cursor: pointer;
                padding: 4px 9px;
                border-radius: 6px;
                border: 1px solid rgba(148, 163, 184, 0.35);
                background: rgba(30, 41, 59, 0.7);
                color: inherit;
                font-size: 12px;
                line-height: 1.35;
                transition: all 0.15s ease;
            }
            .so-lc-btn.is-on {
                border-color: rgba(74, 222, 128, 0.8);
                background: rgba(22, 101, 52, 0.55);
                color: #bbf7d0;
                font-weight: 600;
            }
            .so-lc-btn.is-action {
                border-color: rgba(96, 165, 250, 0.7);
                background: rgba(30, 64, 175, 0.45);
            }
            .so-lc-takeover-nums {
                display: flex;
                flex-wrap: wrap;
                gap: 10px;
                align-items: center;
                font-size: 11.5px;
                opacity: 0.92;
            }
            .so-lc-takeover-nums input[type="number"] {
                width: 48px;
                padding: 2px 4px;
                border-radius: 4px;
                border: 1px solid rgba(148, 163, 184, 0.35);
                background: rgba(15, 23, 42, 0.6);
                color: inherit;
                font-size: 11.5px;
            }
            .so-lc-takeover-status {
                font-size: 11.5px;
                opacity: 0.85;
                line-height: 1.4;
            }
        `;
        head.appendChild(style);
    }

    function computeStatusSummaryText(overrideText = '') {
        if (overrideText) return overrideText;
        const cfg = getSettings();
        const ctx = getContext();
        const completed = countCompletedRealExchanges(ctx?.chat, isIgnoredSyntheticMessage);
        const warmup = normalizeWarmupTurns(cfg.autoOutlineWarmupTurns, 3);
        const interval = normalizeIntervalTurns(cfg.autoOutlineIntervalTurns, 6);
        const lookahead = normalizeLookaheadSteps(cfg.lookaheadSteps, 2);
        const stacked = getCachedActivePlotGuide(ctx);
        const chapterGuide = findChapterLevelGuide(stacked, getSelectedTemplateInfo().tagName);
        const gateBadge = cfg.maxOrder > 0 ? `进度≤${cfg.maxOrder} · 后续参考+${lookahead}` : `自动识别进度 · 后续参考+${lookahead}`;

        if (!cfg.autoOutlineTakeover) {
            return `LoreCodex 原著联动就绪（${gateBadge}${stacked ? ` · 当前：${stacked.comment}` : ''}）· 自动更新大纲已关闭`;
        }
        if (!chapterGuide) {
            if (warmup === 0) {
                return `已开启自动更新大纲（首章设为仅手动生成，已有首章后每 ${interval} 轮自动续写下一章 · ${gateBadge}）`;
            }
            return `已开启自动更新大纲 · 开局延后计数 ${Math.min(completed, warmup)}/${warmup} 轮（满轮数后自动生成首章 · ${gateBadge}）`;
        }
        const state = ctx?.chatMetadata?.lorecodex_auto_outline || ctx?.chat_metadata?.lorecodex_auto_outline;
        const anchor = typeof state?.anchorExchangeCount === 'number' ? state.anchorExchangeCount : completed;
        const turnsInChap = Math.max(0, completed - anchor);
        return `已开启自动更新大纲 · 当前「${chapterGuide.comment}」已进行 ${turnsInChap}/${interval} 轮（${gateBadge}）`;
    }

    function renderOutlineBarStatus(overrideText = '') {
        if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
        const statusEl = document.getElementById('so-lc-auto-status');
        if (statusEl) statusEl.textContent = computeStatusSummaryText(overrideText);
    }

    function syncTakeoverControlsInDom() {
        if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
        ensureBuiltinOptionsInOutlineSelect();
        const cfg = getSettings();
        const autoBtn = document.getElementById('so-lc-auto-toggle');
        if (autoBtn) {
            const on = Boolean(cfg.autoOutlineTakeover);
            autoBtn.textContent = on ? '自动更新大纲：已开启' : '自动更新大纲：已关闭';
            autoBtn.classList?.toggle?.('is-on', on);
            autoBtn.setAttribute?.('aria-pressed', String(on));
        }
        const auditBtn = document.getElementById('so-lc-audit-toggle');
        if (auditBtn) {
            const on = cfg.independentOutlineAudit !== false;
            auditBtn.textContent = on ? '生成后独立复核：开' : '生成后独立复核：关';
            auditBtn.classList?.toggle?.('is-on', on);
            auditBtn.setAttribute?.('aria-pressed', String(on));
        }
        const warmupInput = document.getElementById('so-lc-warmup-turns');
        if (warmupInput) warmupInput.value = String(normalizeWarmupTurns(cfg.autoOutlineWarmupTurns, 3));
        const intervalInput = document.getElementById('so-lc-interval-turns');
        if (intervalInput) intervalInput.value = String(normalizeIntervalTurns(cfg.autoOutlineIntervalTurns, 6));
        const lookaheadInput = document.getElementById('so-lc-lookahead-steps');
        if (lookaheadInput) lookaheadInput.value = String(normalizeLookaheadSteps(cfg.lookaheadSteps, 2));
        renderOutlineBarStatus();
    }

    function mountOutlineBarControls(barEl) {
        if (!barEl || typeof barEl.querySelector !== 'function' || typeof document === 'undefined') return;
        ensureBuiltinOptionsInOutlineSelect();
        if (barEl.querySelector('#so-lc-takeover-panel')) {
            syncTakeoverControlsInDom();
            return;
        }
        injectBridgeStyles();
        const cfg = getSettings();
        const panel = document.createElement('div');
        panel.id = 'so-lc-takeover-panel';
        panel.className = 'so-lc-takeover-panel';
        panel.innerHTML =
            '<div class="so-lc-takeover-btns">' +
            `<button type="button" id="so-lc-auto-toggle" class="so-lc-btn${cfg.autoOutlineTakeover ? ' is-on' : ''}" aria-pressed="${Boolean(cfg.autoOutlineTakeover)}" title="开启后在正式对话达到设定轮数时自动生成并更新剧情指导世界书（刚进聊天、开场白或点击开关时不会立即触发）">${cfg.autoOutlineTakeover ? '自动更新大纲：已开启' : '自动更新大纲：已关闭'}</button>` +
            `<button type="button" id="so-lc-audit-toggle" class="so-lc-btn${cfg.independentOutlineAudit !== false ? ' is-on' : ''}" aria-pressed="${cfg.independentOutlineAudit !== false}" title="开启后每次生成大纲都会额外执行一次独立复核，检查人物言行是否符合原有性格、事件规模是否贴合原作写法、以及是否误把后续情节提前写出">${cfg.independentOutlineAudit !== false ? '生成后独立复核：开' : '生成后独立复核：关'}</button>` +
            '<button type="button" id="so-lc-run-now" class="so-lc-btn is-action" title="手动立即生成一次：结合当前对话与原著进度生成本章大纲并写入剧情指导世界书">立即生成大纲</button>' +
            '<button type="button" id="so-lc-sync-templates" class="so-lc-btn" title="同步内置的3套大纲模板（沙盒导演/分卷/分篇）与导演模式预设">同步内置大纲模板</button>' +
            '</div>' +
            '<div class="so-lc-takeover-nums">' +
            `<label title="尚未生成本章剧情指导时，至少完成多少轮正式对话后才自动生成首章（0 = 首章仅手动生成，避免刚开局调设置时误触发）">开局延后轮数 <input type="number" id="so-lc-warmup-turns" min="0" max="20" step="1" value="${normalizeWarmupTurns(cfg.autoOutlineWarmupTurns, 3)}" /></label>` +
            `<label title="已有当前章剧情指导后，每经过多少轮正式对话自动生成下一章">每章间隔轮数 <input type="number" id="so-lc-interval-turns" min="1" max="50" step="1" value="${normalizeIntervalTurns(cfg.autoOutlineIntervalTurns, 6)}" /></label>` +
            `<label title="向后参考多少个章节序的目录摘要以避免前后矛盾（只读目录摘要，绝不读取后续原文）">后续剧情参考范围 <input type="number" id="so-lc-lookahead-steps" min="1" max="8" step="1" value="${normalizeLookaheadSteps(cfg.lookaheadSteps, 2)}" /></label>` +
            '</div>' +
            '<div id="so-lc-auto-status" class="so-lc-takeover-status"></div>';

        barEl.appendChild(panel);

        panel.querySelector('#so-lc-auto-toggle')?.addEventListener('click', () => {
            setAutoOutlineTakeover(!getSettings().autoOutlineTakeover);
        });
        panel.querySelector('#so-lc-audit-toggle')?.addEventListener('click', () => {
            setIndependentOutlineAudit(getSettings().independentOutlineAudit === false);
        });
        panel.querySelector('#so-lc-run-now')?.addEventListener('click', () => {
            void runAutoOutlineNow({ reason: 'manual_button' });
        });
        panel.querySelector('#so-lc-sync-templates')?.addEventListener('click', () => {
            void syncBuiltinTemplates({ forceReset: true, toast: true });
        });
        panel.querySelector('#so-lc-warmup-turns')?.addEventListener('change', (ev) => {
            const c = getSettings();
            c.autoOutlineWarmupTurns = normalizeWarmupTurns(ev.target.value, 3);
            ev.target.value = String(c.autoOutlineWarmupTurns);
            saveSettingsDebounced?.();
            onSettingsChanged?.(c);
            renderOutlineBarStatus();
        });
        panel.querySelector('#so-lc-interval-turns')?.addEventListener('change', (ev) => {
            const c = getSettings();
            c.autoOutlineIntervalTurns = normalizeIntervalTurns(ev.target.value, 6);
            ev.target.value = String(c.autoOutlineIntervalTurns);
            saveSettingsDebounced?.();
            onSettingsChanged?.(c);
            renderOutlineBarStatus();
        });
        panel.querySelector('#so-lc-lookahead-steps')?.addEventListener('change', (ev) => {
            const c = getSettings();
            c.lookaheadSteps = normalizeLookaheadSteps(ev.target.value, 2);
            ev.target.value = String(c.lookaheadSteps);
            saveSettingsDebounced?.();
            onSettingsChanged?.(c);
            renderOutlineBarStatus();
        });
        renderOutlineBarStatus();
    }

    function installFixTagsCaptureGuard(api) {
        if (clickGuardInstalled || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
        clickGuardInstalled = true;
        document.addEventListener('click', (ev) => {
            const btn = ev?.target?.closest?.('#so-outline-fix-tags');
            if (!btn) return;
            const activeApi = api || soApi || globalThis.StoryOracleAPI;
            if (!activeApi || typeof activeApi.updateReply !== 'function' || typeof document.querySelectorAll !== 'function') return;
            const msgs = Array.from(document.querySelectorAll('#so-window .so-msg.so-assistant'));
            const latest = msgs.at(-1);
            const contentEl = latest?.querySelector?.('.so-content');
            if (!latest || !contentEl) return;
            const raw = contentEl.dataset?.soRaw ?? contentEl.textContent ?? '';
            if (!raw.trim()) return;
            const tagName = getSelectedTemplateInfo().tagName || 'plot_outline';
            const sanitized = sanitizePreAndOutlineOutput(raw, tagName);
            if (sanitized !== raw) {
                activeApi.updateReply(latest, sanitized, { persist: true, render: 'markdown' });
            }
        }, true);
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

    function patchOutlineSpec(spec, api) {
        if (!spec || spec.id !== 'outline') return spec;
        if (typeof spec.onSend === 'function' && !spec.onSend.__loreCodexWrapped) {
            spec.onSend = wrapOutlineOnSend(spec.onSend);
        }
        if (typeof spec.buildBar === 'function' && !spec.buildBar.__loreCodexWrapped) {
            const origBuildBar = spec.buildBar;
            const wrappedBuildBar = function loreCodexWrappedOutlineBuildBar(barEl, barApi) {
                const out = origBuildBar(barEl, barApi || api);
                mountOutlineBarControls(barEl);
                return out;
            };
            wrappedBuildBar.__loreCodexWrapped = true;
            spec.buildBar = wrappedBuildBar;
        }
        return spec;
    }

    function installStoryOracleEvalHooks(api) {
        if (!api?.unsafe || typeof api.unsafe.eval !== 'function') return;
        try {
            api.unsafe.eval(`
                if (typeof registeredModes !== 'undefined' && registeredModes instanceof Map && registeredModes.has('outline')) {
                    const spec = registeredModes.get('outline');
                    if (spec && globalThis.__loreCodexPatchOutlineSpec) {
                        globalThis.__loreCodexPatchOutlineSpec(spec);
                    }
                }
                if (typeof generateReply === 'function' && !generateReply.__loreCodexPatched) {
                    const origGenerateReply = generateReply;
                    generateReply = async function(...args) {
                        try {
                            if (!isGenerating && !activeRegisteredModeId && !diagnoseMode && !lorebookMode && !fixMode) {
                                const lastU = Array.isArray(convo) ? [...convo].reverse().find(m => m && m.role === 'user')?.content || '' : '';
                                if (globalThis.LoreCodexAPI?.prepareOraclePlanning) {
                                    await globalThis.LoreCodexAPI.prepareOraclePlanning({
                                        mode: (typeof advisorMode !== 'undefined' && advisorMode) ? 'advisor' : 'chat',
                                        userText: lastU,
                                    });
                                }
                            }
                        } catch (e) { console.warn('[LoreCodex/OracleBridge] generateReply pre-hook error:', e); }
                        return await origGenerateReply.apply(this, args);
                    };
                    generateReply.__loreCodexPatched = true;
                }
                if (typeof callCompiler === 'function' && !callCompiler.__loreCodexPatched) {
                    const origCallCompiler = callCompiler;
                    callCompiler = async function(arc, waypoint, opts) {
                        try {
                            if (globalThis.LoreCodexAPI?.prepareOraclePlanning) {
                                await globalThis.LoreCodexAPI.prepareOraclePlanning({ mode: 'arc', arc, waypoint });
                            }
                        } catch (e) { console.warn('[LoreCodex/OracleBridge] callCompiler pre-hook error:', e); }
                        return await origCallCompiler.apply(this, arguments);
                    };
                    callCompiler.__loreCodexPatched = true;
                }
                if (typeof buildCompilerMessages === 'function' && !buildCompilerMessages.__loreCodexPatched) {
                    const origBuildCompilerMessages = buildCompilerMessages;
                    buildCompilerMessages = function(arc, waypoint, opts, statStr, wiStr) {
                        const extra = globalThis.LoreCodexAPI?.getOracleProviderBlock?.() || '';
                        const mergedWi = extra ? [wiStr || '', extra].filter(Boolean).join('\\n\\n') : wiStr;
                        return origBuildCompilerMessages.call(this, arc, waypoint, opts, statStr, mergedWi);
                    };
                    buildCompilerMessages.__loreCodexPatched = true;
                }
                if (typeof maybePostReply === 'function' && !maybePostReply.__loreCodexPatched) {
                    const origMaybePostReply = maybePostReply;
                    maybePostReply = async function(messageId, type) {
                        if ((type === 'normal' || !type) && globalThis.AutoRewriteAPI?.shouldDeferPostReply?.(Number(messageId))) {
                            return;
                        }
                        return await origMaybePostReply.apply(this, arguments);
                    };
                    maybePostReply.__loreCodexPatched = true;
                }
                if (typeof nbeatOnMessageReceived === 'function' && !nbeatOnMessageReceived.__loreCodexPatched) {
                    const origNbeatOnMessageReceived = nbeatOnMessageReceived;
                    nbeatOnMessageReceived = async function(id, type) {
                        if ((type === 'normal' || !type) && globalThis.AutoRewriteAPI?.shouldDeferPostReply?.(Number(id))) {
                            return;
                        }
                        return await origNbeatOnMessageReceived.apply(this, arguments);
                    };
                    nbeatOnMessageReceived.__loreCodexPatched = true;
                }
            `);
        } catch (err) {
            console.warn('[LoreCodex/OracleBridge] unsafe.eval hook installation skipped:', err);
        }
    }

    function attachStoryOracleBridge(api = globalThis.StoryOracleAPI) {
        registerContextProvider();
        injectBridgeStyles();
        void syncBuiltinTemplates({ forceReset: false, silentToast: true });

        if (!api || typeof api !== 'object') return false;
        soApi = api;
        if (api.__loreCodexBridged) {
            syncTakeoverControlsInDom();
            return true;
        }
        api.__loreCodexBridged = true;

        globalThis.__loreCodexPatchOutlineSpec = (spec) => patchOutlineSpec(spec, api);

        if (typeof api.registerMode === 'function' && !api.registerMode.__loreCodexWrapped) {
            const origRegisterMode = api.registerMode.bind(api);
            const wrappedRegister = function loreCodexRegisterMode(spec) {
                patchOutlineSpec(spec, api);
                const ok = origRegisterMode(spec);
                if (ok && spec?.id === 'outline' && typeof document !== 'undefined') {
                    const existingBar = document.getElementById?.('so-outline-bar')
                        || document.querySelector?.('#so-window [data-mode-bar="outline"]');
                    if (existingBar) mountOutlineBarControls(existingBar);
                }
                return ok;
            };
            wrappedRegister.__loreCodexWrapped = true;
            api.registerMode = wrappedRegister;
        }

        installStoryOracleEvalHooks(api);

        if (typeof document !== 'undefined') {
            const existingBar = document.getElementById?.('so-outline-bar')
                || document.querySelector?.('#so-window .so-outline-template-selector')?.parentElement;
            if (existingBar) mountOutlineBarControls(existingBar);
        }

        if (typeof api.ui?.addMenuItem === 'function' && !menuRemovers.length) {
            const rm1 = api.ui.addMenuItem({
                id: 'lorecodex-auto-outline-toggle',
                where: 'tools',
                icon: 'fa-solid fa-rotate',
                label: '自动更新大纲 (LoreCodex)',
                title: '开启或关闭自动更新大纲（含开局延后保护，点击开关不会立即写大纲）',
                onClick: () => setAutoOutlineTakeover(!getSettings().autoOutlineTakeover),
            });
            const rm2 = api.ui.addMenuItem({
                id: 'lorecodex-auto-outline-run-now',
                where: 'tools',
                icon: 'fa-solid fa-pen-nib',
                label: '立即生成大纲 (LoreCodex)',
                title: '立即结合当前对话与原著进度生成一次本章大纲并写入剧情指导世界书',
                onClick: () => { void runAutoOutlineNow({ reason: 'manual_button' }); },
            });
            if (typeof rm1 === 'function') menuRemovers.push(rm1);
            if (typeof rm2 === 'function') menuRemovers.push(rm2);
        }

        if (typeof api.events?.on === 'function') {
            api.events.on('reply-done', (payload) => {
                renderOutlineBarStatus();
                if (!payload || payload.mode !== 'outline' || payload.stopped) return;
                if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
                const id = String(payload.id ?? '');
                const msgs = Array.from(document.querySelectorAll('#so-window .so-msg.so-assistant'));
                const target = (id && msgs.find((el) => el?.dataset?.cid === id)) || msgs.at(-1);
                const contentEl = target?.querySelector?.('.so-content');
                if (!target || !contentEl) return;
                const raw = contentEl.dataset?.soRaw ?? contentEl.textContent ?? '';
                if (!raw.trim()) return;
                const tagName = getSelectedTemplateInfo().tagName || 'plot_outline';
                const sanitized = sanitizePreAndOutlineOutput(raw, tagName);
                if (sanitized !== raw && typeof api.updateReply === 'function') {
                    api.updateReply(target, sanitized, { persist: true, render: 'markdown' });
                }
            });
            api.events.on('chat-change', () => onChatChanged());
            api.events.on('mode-change', ({ to } = {}) => {
                if (to === 'outline' && typeof document !== 'undefined') {
                    const bar = document.getElementById?.('so-outline-bar')
                        || document.querySelector?.('#so-window .so-outline-template-selector')?.parentElement;
                    if (bar) mountOutlineBarControls(bar);
                }
            });
        }

        installFixTagsCaptureGuard(api);
        return true;
    }

    return {
        attachStoryOracleBridge,
        syncBuiltinTemplates,
        readActivePlotGuide,
        getCachedActivePlotGuide,
        getCachedActivePlotGuides,
        writeRotatedPlotGuide,
        readFateDirectorActiveArc,
        updateCachedOracleProviderBlock,
        getCachedOracleProviderBlock: () => cachedOracleProviderBlock || '',
        onMainMessageReceived,
        onChatChanged,
        runAutoOutlineNow,
        setAutoOutlineTakeover,
        setIndependentOutlineAudit,
        syncTakeoverControlsInDom,
        syncAllControlUis: syncTakeoverControlsInDom,
        mountOutlineBarControls,
        isAutoOutlineRunning: () => autoOutlineRunning,
    };
}
