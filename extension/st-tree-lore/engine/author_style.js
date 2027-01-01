import { isOrderAllowed, normalizeOrder, stripMarkup } from './core_utils.js';

const TENSION_TONES = new Set(['战斗/危机', '权谋/悬疑']);
const BREATHING_TONES = new Set(['温情/日常', '心理/独白']);
const DIALOGUE_SPAN_RE = /“[^”\r\n]{1,400}”|「[^」\r\n]{1,400}」|『[^』\r\n]{1,400}』|"[^"\r\n]{1,400}"/g;
const MONOLOGUE_RETORT_RE = /心想|暗忖|说到底|换句话说|倒不如说|不如说|明明|大概|某种意义上|算了|真是的|姑且|毕竟|老实说|所谓的|自嘲|空气|气氛|默契|心照不宣|装作|假装|敷衍|扯开话题|岔开话题/g;
const SUBTEXT_HESITATION_RE = /……|——|\.\.\.|（[^）\r\n]{2,80}）/g;
const HIGH_ACTION_COMBAT_RE = /爆炸|炮火|拔剑|斩击|枪声|厮杀|鲜血|尸骸|狙击|轰鸣|战壕|杀意/g;

const NATURAL_LANGUAGE_RULE = '大纲与正文表述使用贴合故事背景的自然语言，避免出现网络黑话、圈层术语或评论腔套话（除非角色自身设定原本就使用这类词汇）。';

function cleanField(val, maxLen = 600) {
    const s = String(val ?? '').replace(/\r\n/g, '\n').trim();
    return s ? s.slice(0, maxLen) : '';
}

function cleanStringList(raw, maxItems = 12, maxLen = 160) {
    const list = Array.isArray(raw)
        ? raw
        : typeof raw === 'string'
            ? raw.split(/[\r\n;；]+/)
            : [];
    const out = [];
    const seen = new Set();
    for (const item of list) {
        const s = cleanField(item, maxLen).replace(/^[-•*\d.)\s]+/, '').trim();
        if (!s || seen.has(s)) continue;
        seen.add(s);
        out.push(s);
        if (out.length >= maxItems) break;
    }
    return out;
}

export function normalizeAuthorStyleConfig(raw, fallbackWorkTitle = '') {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const couplingObj = (raw.style_plot_coupling && typeof raw.style_plot_coupling === 'object' && !Array.isArray(raw.style_plot_coupling))
        ? raw.style_plot_coupling
        : (raw.stylePlotCoupling && typeof raw.stylePlotCoupling === 'object' && !Array.isArray(raw.stylePlotCoupling)
            ? raw.stylePlotCoupling
            : {});
    const couplingText = typeof raw.style_plot_coupling === 'string'
        ? cleanField(raw.style_plot_coupling, 600)
        : (typeof raw.stylePlotCoupling === 'string' ? cleanField(raw.stylePlotCoupling, 600) : '');

    const profile = {
        work_title: cleanField(raw.work_title ?? raw.workTitle, 120) || cleanField(fallbackWorkTitle, 120),
        author_name: cleanField(raw.author_name ?? raw.authorName, 80),
        genre_and_tone: cleanField(raw.genre_and_tone ?? raw.genreAndTone, 360),
        pacing_and_rhythm: cleanField(raw.pacing_and_rhythm ?? raw.pacingAndRhythm, 420),
        conflict_architecture: cleanField(raw.conflict_architecture ?? raw.conflictArchitecture, 420),
        intermediate_outline_strategy: cleanField(raw.intermediate_outline_strategy ?? raw.intermediateOutlineStrategy, 520),
        dialogue_and_narration_ratio: cleanField(raw.dialogue_and_narration_ratio ?? raw.dialogueAndNarrationRatio, 360),
        chapter_hook_habit: cleanField(raw.chapter_hook_habit ?? raw.chapterHookHabit, 360),
        pov_and_interiority: cleanField(
            raw.pov_and_interiority ?? raw.povAndInteriority ?? couplingObj.pov_and_interiority ?? couplingObj.povAndInteriority,
            420,
        ),
        event_scale_and_carrier: cleanField(
            raw.event_scale_and_carrier ?? raw.eventScaleAndCarrier ?? couplingObj.event_scale_and_carrier ?? couplingObj.eventScaleAndCarrier,
            460,
        ),
        subtext_and_window_paper: cleanField(
            raw.subtext_and_window_paper ?? raw.subtextAndWindowPaper ?? couplingObj.subtext_and_window_paper ?? couplingObj.subtextAndWindowPaper,
            460,
        ),
        monologue_as_plot: cleanField(
            raw.monologue_as_plot ?? raw.monologueAsPlot ?? couplingObj.monologue_as_plot ?? couplingObj.monologueAsPlot ?? couplingText,
            460,
        ),
        anti_ooc_taboos: cleanStringList(raw.anti_ooc_taboos ?? raw.antiOocTaboos ?? raw.character_taboos, 12, 160),
    };
    const hasExplicitContent = Boolean(
        profile.author_name
        || profile.genre_and_tone
        || profile.pacing_and_rhythm
        || profile.conflict_architecture
        || profile.intermediate_outline_strategy
        || profile.dialogue_and_narration_ratio
        || profile.chapter_hook_habit
        || profile.pov_and_interiority
        || profile.event_scale_and_carrier
        || profile.subtext_and_window_paper
        || profile.monologue_as_plot
        || profile.anti_ooc_taboos.length,
    );
    return hasExplicitContent ? profile : null;
}

export function isLoreWorldbookArc(arc) {
    return String(arc?.arc_key || '').startsWith('lore_')
        || /设定|档案|世界书/i.test(String(arc?.category || ''));
}

function effectiveSceneOrder(sc, arc) {
    const sOrd = normalizeOrder(sc?.order);
    if (sOrd !== null) return sOrd;
    return normalizeOrder(arc?.order);
}

function computeUnlockedProseMetrics(unlockedSceneEntries, activeToneTags = []) {
    const toneFilter = new Set((Array.isArray(activeToneTags) ? activeToneTags : []).map(String).filter(Boolean));
    let totalChars = 0;
    let dialogueChars = 0;
    let narrationChars = 0;
    let firstPersonNarrationHits = 0;
    let monologueRetortHits = 0;
    let subtextHesitationHits = 0;
    let highActionCombatHits = 0;
    let paragraphCount = 0;
    let sentenceCount = 0;
    const exemplars = [];

    const maxSample = 16;
    const step = unlockedSceneEntries.length > maxSample
        ? unlockedSceneEntries.length / maxSample
        : 1;
    const sampled = [];
    for (let i = 0; i < Math.min(maxSample, unlockedSceneEntries.length); i++) {
        const idx = Math.min(unlockedSceneEntries.length - 1, Math.floor(i * step));
        sampled.push(unlockedSceneEntries[idx]);
    }

    for (const item of sampled) {
        const clean = stripMarkup(item.text || '').trim();
        if (!clean) continue;
        totalChars += clean.length;
        const matches = clean.match(DIALOGUE_SPAN_RE) || [];
        for (const m of matches) dialogueChars += m.length;

        const narrationOnly = clean.replace(DIALOGUE_SPAN_RE, ' ');
        narrationChars += narrationOnly.replace(/\s+/g, '').length;
        firstPersonNarrationHits += (narrationOnly.match(/我/g) || []).length;
        monologueRetortHits += (clean.match(MONOLOGUE_RETORT_RE) || []).length;
        subtextHesitationHits += (clean.match(SUBTEXT_HESITATION_RE) || []).length;
        highActionCombatHits += (clean.match(HIGH_ACTION_COMBAT_RE) || []).length;

        const paras = clean.split(/\n+/).map((p) => p.trim()).filter(Boolean);
        paragraphCount += Math.max(1, paras.length);
        const sents = clean.split(/[。！？!?…]+/).map((s) => s.trim()).filter(Boolean);
        sentenceCount += Math.max(1, sents.length);
    }

    const prioritized = [
        ...sampled.filter((it) => it.tones.some((t) => toneFilter.has(t))),
        ...sampled.filter((it) => !it.tones.some((t) => toneFilter.has(t))),
    ];
    const usedArcs = new Set();
    for (const item of prioritized) {
        if (exemplars.length >= 2) break;
        if (usedArcs.has(item.arcId) && prioritized.length > 2) continue;
        const clean = stripMarkup(item.text || '').trim();
        if (clean.length < 60) continue;
        const paras = clean.split(/\n+/).map((p) => p.trim()).filter((p) => p.length >= 24);
        const snippetSrc = paras.length >= 2 ? `${paras[0]}\n${paras[1]}` : clean;
        const snippet = snippetSrc.length <= 230 ? snippetSrc : `${snippetSrc.slice(0, 226).trim()}……`;
        exemplars.push({
            nodeId: item.nodeId,
            order: item.order,
            title: item.title,
            toneTags: item.tones,
            excerpt: snippet,
        });
        usedArcs.add(item.arcId);
    }

    const dialogueRatio = totalChars > 0 ? Math.min(0.92, dialogueChars / totalChars) : 0.36;
    const avgParaChars = paragraphCount > 0 ? Math.round(totalChars / paragraphCount) : 95;
    const avgSentChars = sentenceCount > 0 ? Math.round(totalChars / sentenceCount) : 26;
    const firstPersonPerK = narrationChars > 0 ? Number(((firstPersonNarrationHits / narrationChars) * 1000).toFixed(1)) : 0;
    const retortPerK = totalChars > 0 ? Number(((monologueRetortHits / totalChars) * 1000).toFixed(1)) : 0;
    const subtextPerK = totalChars > 0 ? Number(((subtextHesitationHits / totalChars) * 1000).toFixed(1)) : 0;
    const combatPerK = totalChars > 0 ? Number(((highActionCombatHits / totalChars) * 1000).toFixed(1)) : 0;

    const isFirstPersonPov = narrationChars >= 80 && firstPersonPerK >= 11;
    const isSubtextInteriorityCoupled = Boolean(
        (isFirstPersonPov && (retortPerK >= 3.5 || subtextPerK >= 4.0) && combatPerK < 4.0)
        || (retortPerK >= 6.5 && subtextPerK >= 5.0 && combatPerK < 2.5),
    );

    return {
        sampledScenes: sampled.length,
        totalChars,
        dialogueRatio: Number(dialogueRatio.toFixed(2)),
        avgParaChars,
        avgSentChars,
        firstPersonPerK,
        retortPerK,
        subtextPerK,
        combatPerK,
        isFirstPersonPov,
        isSubtextInteriorityCoupled,
        exemplars,
    };
}

/**
 * Derive or format the work/original-author style and event-scale alignment profile.
 * Strictly reads ONLY unlocked (`order <= maxOrder`) scenes from `textsData` — 0 API calls, 0 spoiler leakage.
 */
export function deriveCorpusAuthorStyle({
    corpusConfig = null,
    config = null,
    indexData = {},
    textsData = {},
    maxOrder = null,
    overrideProfile = null,
    overrideStyle = null,
    activeToneTags = [],
} = {}) {
    const cfgObj = corpusConfig || config || {};
    const overrideObj = overrideProfile || overrideStyle || null;
    const workTitle = cleanField(cfgObj?.name || cfgObj?.id || '当前作品', 120) || '当前作品';
    const explicit = normalizeAuthorStyleConfig(overrideObj, workTitle)
        || normalizeAuthorStyleConfig(cfgObj?.author_style, workTitle);
    const limit = normalizeOrder(maxOrder);

    const toneCounts = new Map();
    let tensionCount = 0;
    let breathingCount = 0;
    let narrativeCount = 0;
    const unlockedSceneEntries = [];

    for (const arc of Array.isArray(indexData?.arcs) ? indexData.arcs : []) {
        if (!isOrderAllowed(arc?.order, limit)) continue;
        const isLore = isLoreWorldbookArc(arc);
        const scenes = (arc?.scenes || []).filter((sc) => isOrderAllowed(effectiveSceneOrder(sc, arc), limit));
        if (!scenes.length) continue;

        if (!isLore) {
            for (const t of Array.isArray(arc?.tone_tags) ? arc.tone_tags : []) {
                const tag = String(t || '').trim();
                if (!tag) continue;
                toneCounts.set(tag, (toneCounts.get(tag) || 0) + 1);
                if (TENSION_TONES.has(tag)) tensionCount += 1;
                else if (BREATHING_TONES.has(tag)) breathingCount += 1;
                else narrativeCount += 1;
            }
        }

        for (const sc of scenes) {
            if (isLore) continue;
            const nid = String(sc?.node_id || '').trim();
            if (!nid) continue;
            const ord = effectiveSceneOrder(sc, arc);
            if (!isOrderAllowed(ord, limit)) continue;
            const rawEntry = textsData?.[nid];
            const text = typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.text || '');
            if (!text.trim()) continue;
            const tones = Array.isArray(sc?.tone_tags) && sc.tone_tags.length
                ? sc.tone_tags.map(String)
                : (Array.isArray(arc?.tone_tags) ? arc.tone_tags.map(String) : []);
            unlockedSceneEntries.push({
                nodeId: nid,
                arcId: String(arc?.arc_id || ''),
                order: ord,
                title: String(sc?.title || arc?.title || nid).trim(),
                tones,
                text,
            });
        }
    }

    const metrics = computeUnlockedProseMetrics(unlockedSceneEntries, activeToneTags);
    const topTones = [...toneCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([tag, count]) => ({ tag, count }));
    const totalToneWeight = Math.max(1, tensionCount + breathingCount + narrativeCount);
    const tensionPct = Math.round((tensionCount / totalToneWeight) * 100);
    const breathingPct = Math.round((breathingCount / totalToneWeight) * 100);

    const premiseHint = cleanField(cfgObj?.tone_routing_hints || cfgObj?.description || cfgObj?.world_premise, 240);
    const hintSuggestsSubtextSlice = /青春|社团|日常|心理|独白|自嘲|春物|言外之意|潜台词|校园|恋爱喜剧/i.test(
        `${workTitle} ${premiseHint} ${explicit?.genre_and_tone || ''}`,
    );
    const isMicroSubtextMode = Boolean(
        metrics.isSubtextInteriorityCoupled
        || (hintSuggestsSubtextSlice && metrics.combatPerK < 2.5 && breathingCount >= tensionCount),
    );

    const dlgPct = Math.round(metrics.dialogueRatio * 100);
    const derivedDialogueDesc = dlgPct >= 48
        ? `以人物对话交锋为主（台词约占 ${dlgPct}%），依靠语气分寸、言外之意与当场反应推进场面，避免大段空洞的旁白说教`
        : dlgPct <= 22
            ? `偏重内心感受与环境铺陈（对话约占 ${dlgPct}%），台词简练克制，多用细节、神态与动作留白传达情绪`
            : `对话与叙述自然穿插（台词约占 ${dlgPct}%，平均段长约 ${metrics.avgParaChars} 字、句均 ${metrics.avgSentChars} 字），通过具体动作、身边物件细节与有分寸的交谈稳步推进`;

    const derivedPacingDesc = breathingCount >= tensionCount && breathingCount > 0
        ? `节奏舒缓、重视日常与心理描写（紧张冲突约 ${tensionPct}%，日常相处与内心活动约 ${breathingPct}%）：主线推进之间要留出充足的日常互动与自然过渡，不要每场戏都硬塞剧烈的外部危机`
        : tensionCount > breathingCount * 1.5
            ? `冲突紧凑但留有缓和余地（危机悬疑约 ${tensionPct}%，日常缓冲约 ${breathingPct}%）：行动段落干净利落，两场冲突之间用简短休整、核对线索或人物私下交流做过渡，避免毫无铺垫地连续爆发大冲突`
            : `推进稳健、松紧适度（冲突段落约 ${tensionPct}%，日常过渡约 ${breathingPct}%）：日常相处与事件推进自然穿插，逐步展开矛盾并在章末妥善收尾`;

    const derivedPovInteriority = metrics.isFirstPersonPov
        ? `第一人称主观叙述视角（旁白“我”出现频率约 ${metrics.firstPersonPerK}‰）：外界发生的事要通过叙述者自身的观察角度、内心自我调侃与心理顾虑表现出来，不要写成冷冰冰的旁观流水账`
        : '第三人称克制叙述视角：通过具体动作、视线交流、场面细节与环境衬托展现人物心情，旁白不要直接替所有角色把心底话说尽';

    const derivedEventScale = isMicroSubtextMode
        ? '贴合日常生活的事件规模（不要凭空编造脱离原作氛围的极端灾祸或生硬夸张的冲突）：在这类作品里，一次普通的日常委托、顺手买一罐饮料、消息迟迟未回、泡茶时的片刻停顿、座位远近的变化或一句顺势岔开话题的借口，本身就是推动人物关系变化的重要情节。大纲里的切入点、线索和推进事件都应落在这些贴近日常的具体小事与身边物件上'
        : (tensionCount > breathingCount
            ? '贴合现实处境的具体行动规模：情节节点应落在具体的现场行动、物品线索、空间变化与各方利益摩擦上，避免脱离现场环境的纯口头空谈'
            : '贴合日常秩序的渐进事件规模：把矛盾拆解为符合故事背景的具体事务、物品交接与日常往来，不要毫无征兆地天降横祸');

    const derivedSubtextRule = isMicroSubtextMode
        ? '察言观色、说话留有余地、不轻易捅破窗户纸：人物习惯把真实在意藏在玩笑、自嘲、客套礼貌或言不由衷的借口背后，彼此心照不宣地维持表面平静正是故事最有味道的地方。在真正到达原著感情或矛盾彻底爆发的节点之前，大纲与正文都不要强行安排把未说破的心思直接挑明、当面逼问或突然表白'
        : '说话留有分寸与余地：人物各自怀有立场与顾虑，不想深谈时可以沉默、敷衍、岔开话题或只做不说，不要写成句句争辩、把所有底牌都摆上台面的吵架场面';

    const derivedMonologueAsPlot = isMicroSubtextMode
        ? '内心活动与日常拌嘴本身就是情节核心：叙述者兜圈子的自我调侃、替自己找台阶下的心理活动、看似闲聊的拌嘴试探，本身就承担着推进人物关系的作用，并非多余废话。大纲要为这类内心拉锯和现场微妙气氛留出空间；润色重写时只删改生硬套话，不要把原作特有的心理活动和含蓄停顿删成干巴巴的简略白描'
        : '原作笔触与细节习惯值得保留：贴合原作者习惯的环境描写、人物习惯性小动作与对话节奏本身就在塑造人物，润色重写时只修正套话与失真之处，不要把原作者鲜明的写法抹平';

    const toneSummary = topTones.length
        ? `常见氛围类型：${topTones.map((x) => x.tag).join('、')}`
        : '贴合原著世界观与叙述风格';

    const resolved = {
        work_title: explicit?.work_title || workTitle,
        author_name: explicit?.author_name || '',
        genre_and_tone: explicit?.genre_and_tone || [toneSummary, premiseHint].filter(Boolean).join('；'),
        pacing_and_rhythm: explicit?.pacing_and_rhythm || derivedPacingDesc,
        conflict_architecture: explicit?.conflict_architecture
            || (isMicroSubtextMode
                ? '矛盾主要藏在日常相处的微妙分寸、人际距离以及“一旦把话说透就会打破现状”的顾虑里，避免强加生硬夸张的外部大危机或激烈争吵'
                : '顺应原著人物处境、既有关系与各方立场自然展开矛盾，避免生硬夸张的无端争执、人物失去应有判断力的低级误会或没完没了的口头争辩'),
        intermediate_outline_strategy: explicit?.intermediate_outline_strategy
            || (isMicroSubtextMode
                ? '在两场重要情节之间安排过渡章节时，用符合人物日常习惯的小事（顺路同行、处理琐碎事务、半真半假的拌嘴试探、一次欲言又止的停顿）慢慢推进关系，不要越过日常尺度硬塞剧烈冲突，也不要过早挑明未说破的心思'
                : '在两场原著重要事件之间补充过渡章节时，围绕角色眼下关心的具体事务、生活起居、线索摸排与渐进的心理变化来衔接，不要提前写出原著后期才会出现的重要场面，也不要凭空开启与当前主线无关的新支线'),
        dialogue_and_narration_ratio: explicit?.dialogue_and_narration_ratio || derivedDialogueDesc,
        chapter_hook_habit: explicit?.chapter_hook_habit
            || (isMicroSubtextMode
                ? '章末常停在一句没接下去的半截话、一个细小的日常物件细节，或叙述者一句看似自嘲实则留有余味的心里话上，不直接点破言外之意'
                : '章末自然停在当前场景尚未做完的动作、细微的反常迹象或人物未说出口的余味上，不要提前泄底后续结局，也不要在结尾强行抒情升华'),
        pov_and_interiority: explicit?.pov_and_interiority || derivedPovInteriority,
        event_scale_and_carrier: explicit?.event_scale_and_carrier || derivedEventScale,
        subtext_and_window_paper: explicit?.subtext_and_window_paper || derivedSubtextRule,
        monologue_as_plot: explicit?.monologue_as_plot || derivedMonologueAsPlot,
        anti_ooc_taboos: explicit?.anti_ooc_taboos?.length
            ? explicit.anti_ooc_taboos
            : [
                '不要把在场人物写成单一刻板的性格符号，或写成单纯为了配合推进情节而失去自身立场的人物',
                '不要借人物对话生硬背诵背景设定，也不要写成句句顶嘴的辩论场面',
                '不要无根据地刻意讨好玩家角色，也不要靠贬低其他角色的过往经历来衬托主角',
                ...(isMicroSubtextMode ? ['不要违背察言观色、说话留有余地的相处基调，避免强行把未说破的心思直接挑明或制造生硬夸张的大事故'] : []),
            ],
    };

    const source = explicit ? 'explicit' : 'derived';
    const authorLabel = resolved.author_name ? `（原作者：${resolved.author_name}）` : '';
    const couplingMode = isMicroSubtextMode ? 'micro_subtext_interiority' : 'grounded_narrative';
    const exemplarLines = metrics.exemplars.length
        ? `\n- 已发生章节的原文写法参考（仅参考句式长短、心理描写方式与说话语气，不要重复照搬其中的旧事件）：\n`
            + metrics.exemplars.map((ex, idx) => `  [参考片段${idx + 1} · ${ex.title}${ex.order ? ` (第${ex.order}阶段)` : ''}]: 「${ex.excerpt.replace(/\n+/g, ' / ')}」`).join('\n')
        : '';

    const stylePlotCoupling = {
        couplingMode,
        povAndInteriority: resolved.pov_and_interiority,
        eventScaleAndCarrier: resolved.event_scale_and_carrier,
        subtextAndWindowPaper: resolved.subtext_and_window_paper,
        monologueAsPlot: resolved.monologue_as_plot,
    };

    const stylePlotCouplingText = [
        `【写作风格与事件安排保持一致的具体要求】`,
        `1) 叙述视角与心理描写：${resolved.pov_and_interiority}`,
        `2) 事件规模与具体线索载体：${resolved.event_scale_and_carrier}`,
        `3) 言外之意与相处分寸：${resolved.subtext_and_window_paper}`,
        `4) 原作笔触与心理活动保留：${resolved.monologue_as_plot}`,
        `5) 语言表述要求：${NATURAL_LANGUAGE_RULE}`,
    ].join('\n');

    const outlineMandateText = [
        `【《${resolved.work_title}》${authorLabel}原作写作风格与事件安排说明（来源：${source === 'explicit' ? '书库配置' : '已解锁原文特征提取'}）】`,
        `- 风格优先原则：当通用提示词里的激烈冲突公式（例如硬性要求凑满多组死敌冲突或挑选极端灾难方向）与《${resolved.work_title}》原本的氛围、人物温度和事件规模不一致时，一律以本作品原本的写作风格和事件规模为准。`,
        `- 题材与整体基调：${resolved.genre_and_tone}`,
        `- 叙述视角与心理活动：${resolved.pov_and_interiority}`,
        `- 适合安排的事件规模与线索形式：${resolved.event_scale_and_carrier}`,
        `- 言外之意与相处分寸：${resolved.subtext_and_window_paper}`,
        `- 心理描写与对话细节的作用：${resolved.monologue_as_plot}`,
        `- 叙事快慢与日常过渡：${resolved.pacing_and_rhythm}`,
        `- 矛盾展开方式：${resolved.conflict_architecture}`,
        `- 过渡章节安排方式：${resolved.intermediate_outline_strategy}`,
        `- 对话与旁白比重：${resolved.dialogue_and_narration_ratio}`,
        `- 章末收尾习惯：${resolved.chapter_hook_habit}`,
        `- 避免人物言行失真的注意事项：${resolved.anti_ooc_taboos.join('；')}`,
        `- 自然语言表述：${NATURAL_LANGUAGE_RULE}${exemplarLines}`,
    ].join('\n');

    const proseDigestText = [
        `《${resolved.work_title}》${authorLabel}原作写法与事件安排参考：${resolved.genre_and_tone}。`,
        `视角与笔触：${resolved.pov_and_interiority}；${resolved.dialogue_and_narration_ratio}。`,
        `事件规模与相处分寸：${resolved.event_scale_and_carrier}；${resolved.subtext_and_window_paper}。`,
        `细节保留：${resolved.monologue_as_plot}。`,
    ].join(' ').slice(0, 620);

    return {
        source,
        workTitle: resolved.work_title,
        ...(resolved.author_name ? { authorName: resolved.author_name } : {}),
        couplingMode,
        stylePlotCoupling,
        profile: resolved,
        metrics: {
            dialogueRatio: metrics.dialogueRatio,
            avgParaChars: metrics.avgParaChars,
            avgSentChars: metrics.avgSentChars,
            firstPersonPerK: metrics.firstPersonPerK,
            retortPerK: metrics.retortPerK,
            subtextPerK: metrics.subtextPerK,
            combatPerK: metrics.combatPerK,
            isFirstPersonPov: metrics.isFirstPersonPov,
            isSubtextInteriorityCoupled: isMicroSubtextMode,
            tensionPct,
            breathingPct,
            topTones: topTones.map((t) => t.tag),
        },
        exemplars: metrics.exemplars,
        stylePlotCouplingText,
        outlineMandateText,
        proseDigestText,
    };
}

/**
 * Current-progress vs Upcoming-reference extractor.
 *
 * - Current unlocked plot (`order === null || order <= M`): already happened or currently active.
 * - Upcoming plot reference (`M < order <= M + lookaheadSteps`): read ONLY from `indexData` catalog summaries
 *   (NEVER receives or reads `textsData` raw prose!), used strictly so intermediate chapters stay consistent
 *   without letting future events happen early.
 */
export function extractLookaheadHorizon({
    corpusConfig = null,
    config = null,
    indexData = {},
    maxOrder = null,
    detectedOrder = null,
    detectedFrontierOrder = null,
    lookaheadSteps = 2,
    unlockedStageSummary = '',
    canonProfiles = [],
    fateDirectorArc = null,
} = {}) {
    const cfgObj = corpusConfig || config || {};
    const orderLabel = cleanField(cfgObj?.spoiler_gate?.order_label, 40) || '章节进度';
    const explicitCeiling = normalizeOrder(maxOrder);
    const autoCeiling = explicitCeiling === null ? normalizeOrder(detectedOrder ?? detectedFrontierOrder) : null;
    const effectiveCeiling = explicitCeiling !== null ? explicitCeiling : autoCeiling;
    const frontierSource = explicitCeiling !== null
        ? 'explicit'
        : (autoCeiling !== null ? 'auto_detected' : 'unbounded');
    const delta = Math.min(8, Math.max(1, Math.floor(Number(lookaheadSteps) || 2)));
    const lookaheadMaxOrder = effectiveCeiling !== null ? effectiveCeiling + delta : null;

    const lookaheadAnchors = [];
    const futureCharacters = new Set();
    const futureKeyItems = new Set();
    const unlockedCharacters = new Set();
    let maxCorpusOrder = 0;

    for (const arc of Array.isArray(indexData?.arcs) ? indexData.arcs : []) {
        if (!arc || isLoreWorldbookArc(arc)) continue;
        const arcOrd = normalizeOrder(arc.order);
        if (arcOrd !== null && arcOrd > maxCorpusOrder) maxCorpusOrder = arcOrd;
        const scenes = Array.isArray(arc.scenes) ? arc.scenes : [];

        for (const sc of scenes) {
            const scOrd = effectiveSceneOrder(sc, arc);
            if (scOrd !== null && scOrd > maxCorpusOrder) maxCorpusOrder = scOrd;
            if (effectiveCeiling !== null && scOrd !== null && scOrd <= effectiveCeiling) {
                for (const c of [...(arc.characters || []), ...(sc.characters || [])]) {
                    const name = String(c || '').trim();
                    if (name) unlockedCharacters.add(name);
                }
            }
        }

        if (effectiveCeiling === null) continue;
        const upper = effectiveCeiling + delta;

        // Collect upcoming plot references strictly from `indexData` metadata (zero `textsData` access!).
        const upcomingScenes = scenes.filter((sc) => {
            const ord = effectiveSceneOrder(sc, arc);
            return ord !== null && ord > effectiveCeiling && ord <= upper;
        });

        if (upcomingScenes.length > 0) {
            for (const c of arc.characters || []) {
                const name = String(c || '').trim();
                if (name) futureCharacters.add(name);
            }
            for (const item of arc.key_items || []) {
                const k = String(item || '').trim();
                if (k && k !== arc.title) futureKeyItems.add(k);
            }
            for (const sc of upcomingScenes) {
                const ord = effectiveSceneOrder(sc, arc);
                for (const c of sc.characters || []) {
                    const name = String(c || '').trim();
                    if (name) futureCharacters.add(name);
                }
                if (lookaheadAnchors.length < 8) {
                    const rawHint = cleanField(sc.summary || arc.description || sc.title || arc.title, 180);
                    const castTag = Array.isArray(sc.characters) && sc.characters.length
                        ? `（相关人物：${sc.characters.slice(0, 4).join('、')}）`
                        : (Array.isArray(arc.characters) && arc.characters.length ? `（相关人物：${arc.characters.slice(0, 4).join('、')}）` : '');
                    const displayTitle = cleanField(sc.title && sc.title !== arc.title ? `${arc.title} · ${sc.title}` : (arc.title || sc.title), 90);
                    lookaheadAnchors.push({
                        order: ord,
                        arcId: String(arc.arc_id || ''),
                        nodeId: String(sc.node_id || ''),
                        title: displayTitle,
                        arc_title: cleanField(arc.title || displayTitle, 90),
                        preconditionHint: `${rawHint}${castTag}`.trim(),
                    });
                }
            }
        } else if (arcOrd !== null && arcOrd > effectiveCeiling && arcOrd <= upper) {
            for (const c of arc.characters || []) {
                const name = String(c || '').trim();
                if (name) futureCharacters.add(name);
            }
            if (lookaheadAnchors.length < 8) {
                const displayTitle = cleanField(arc.title, 90);
                lookaheadAnchors.push({
                    order: arcOrd,
                    arcId: String(arc.arc_id || ''),
                    nodeId: '',
                    title: displayTitle,
                    arc_title: displayTitle,
                    preconditionHint: cleanField(arc.description || arc.title, 180),
                });
            }
        }

        if (arcOrd !== null && arcOrd > upper) {
            for (const c of arc.characters || []) {
                const name = String(c || '').trim();
                if (name && unlockedCharacters.has(name)) futureCharacters.add(name);
            }
        }
    }

    lookaheadAnchors.sort((a, b) => a.order - b.order);

    const futureInvariants = [];
    if (effectiveCeiling !== null) {
        futureInvariants.push(
            `人物当前所知范围：目前剧情仅推进到${orderLabel} <= ${effectiveCeiling}，所有在场角色对${orderLabel} > ${effectiveCeiling}尚未发生的事情、隐秘真相和后续转折均一无所知，不要出现未卜先知的言行或提前透露后续内情。`,
        );
    }

    const continuingCast = [...futureCharacters].filter((c) => unlockedCharacters.has(c) || unlockedCharacters.size === 0).slice(0, 10);
    if (continuingCast.length) {
        futureInvariants.push(
            `后续出场人物状态保护：${continuingCast.join('、')} 在后续章节中仍有重要情节，当前过渡剧情中不要安排他们提前死亡、永久离开、重伤致残或彻底断绝后续往来。`,
        );
    }

    const newFutureCast = [...futureCharacters].filter((c) => unlockedCharacters.size > 0 && !unlockedCharacters.has(c)).slice(0, 6);
    if (newFutureCast.length) {
        futureInvariants.push(
            `尚未正式登场的人物：${newFutureCast.join('、')} 要到后续阶段才会正式介入，目前除侧面提及风声外，不要让他们提前登场推动后期主线。`,
        );
    }

    if (futureKeyItems.size > 0) {
        futureInvariants.push(
            `重要物品与线索保留：${[...futureKeyItems].slice(0, 6).join('、')} 与后续情节密切相关，当前阶段不要将其彻底毁掉或提前揭开最终谜底。`,
        );
    }

    if (effectiveCeiling !== null && Array.isArray(canonProfiles)) {
        const gatedProfileNotes = [];
        for (const prof of canonProfiles) {
            const pName = cleanField(prof?.name, 48);
            if (!pName || !Array.isArray(prof?.facts)) continue;
            const futureFacts = prof.facts.filter((f) => {
                const fOrd = normalizeOrder(f?.order);
                return fOrd !== null && fOrd > effectiveCeiling;
            });
            if (!futureFacts.length) continue;
            const sections = [...new Set(futureFacts.map((f) => cleanField(f?.section, 24)).filter(Boolean))].slice(0, 3);
            gatedProfileNotes.push(`${pName}（有 ${futureFacts.length} 条后期经历暂未揭晓${sections.length ? `，涉及${sections.join('/')}` : ''}）`);
        }
        if (gatedProfileNotes.length) {
            futureInvariants.push(
                `人物后期经历暂不揭晓：${gatedProfileNotes.slice(0, 6).join('、')} 在${orderLabel} > ${effectiveCeiling}还有尚未公开的身世或经历转折，当前不要提前点破，也不要写出与这些后续设定相矛盾的定论。`,
            );
        }
    }

    futureInvariants.push(
        '原著多视角情节与连锁变化：凡是玩家角色并未真正改变前提条件的原著事件（尤其是玩家不在场的其他视角或场外进展），应按原著人物原本的性格与选择自然发生，不要无故删改或强行让所有事都围着玩家打转；只有当玩家的行动确实改变了原有前提时，才顺着人物性格推演合理的新变化。',
    );

    const fdOnion = String(fateDirectorArc?.onionLockMode || fateDirectorArc?.suspenseLock || '').trim().toLowerCase();
    let onionLockMode = 'half';
    if (fdOnion === 'full' || fdOnion === 'half' || fdOnion === 'off') {
        onionLockMode = fdOnion;
    } else if (lookaheadAnchors.length > 0) {
        onionLockMode = 'full';
    } else if (effectiveCeiling !== null && maxCorpusOrder > 0 && effectiveCeiling >= maxCorpusOrder) {
        onionLockMode = 'off';
    }

    const onionLockDescriptions = {
        full: '悬念保留阶段（过渡铺垫期）：核心谜底、未说破的窗户纸以及原作后期才会出现的重要情节，都不要在本章提前揭开或提前上演。本章只需推进前置条件、露出表面端倪，让日常相处与事件推进自然穿插，避免从头到尾堆砌超出作品尺度的激烈危机。',
        half: '当前矛盾展开阶段：可以正面展开当前已发生进度范围内的矛盾冲突，但后续长远影响与下一阶段的连锁反应请留给后续章节逐步呈现。',
        off: '阶段收尾余韵期：自然收拢当前事件的余波，延续人物的日常互动与生活细节，不要在章末凭空另起无关的新风波或新支线。',
    };

    const baseMicroSubtractions = [
        '旁白不要充当全知心理说明书去直白点破言外之意',
        '不要借角色台词生硬背诵世界观设定',
        '不要写成辩论赛式的句句顶嘴，也不要强行挑明尚未到火候的心思',
        '不要为了凑高潮而提前搬用原作后期才会出现的重要场面',
        '结尾不要强行拔高价值或做空洞的抒情总结',
    ];
    const extraSubs = cleanStringList(fateDirectorArc?.microSubtractions, 6, 120);
    const microSubtractions = [...new Set([...baseMicroSubtractions, ...extraSubs])];

    return {
        maxOrder: effectiveCeiling,
        currentMaxOrder: effectiveCeiling,
        lookaheadMaxOrder,
        explicitMaxOrder: explicitCeiling,
        frontierSource,
        lookaheadSteps: delta,
        maxCorpusOrder: maxCorpusOrder || null,
        orderLabel,
        unlockedStageSummary: cleanField(
            unlockedStageSummary
                || (effectiveCeiling !== null
                    ? `当前原著进度为${orderLabel} <= ${effectiveCeiling}（后续 ${effectiveCeiling + 1}..${effectiveCeiling + delta} 仅作铺垫参考，本章不要提前写出）`
                    : '当前全书进度开放（请依据对话实际所处的时间点稳步推进，避免把后续重要情节提前写出）'),
            500,
        ),
        lookaheadAnchors: lookaheadAnchors.map(({ order, title, arc_title, preconditionHint }) => ({
            order,
            title,
            arc_title,
            preconditionHint,
        })),
        futureInvariants,
        onionLockMode,
        suspenseLock: onionLockMode,
        onionLockRule: onionLockDescriptions[onionLockMode],
        microSubtractions,
    };
}
