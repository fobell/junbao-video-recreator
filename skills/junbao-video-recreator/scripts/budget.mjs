const providerSources = ['libtv-mcp', 'libtv-canvas'];
const snapshotLifetimeMs = 10 * 60 * 1000;

export function credits(value) {
  if (typeof value === 'string' && !/^\d+(?:\.\d{1,6})?$/.test(value)) throw new Error('Expected nonnegative credits.');
  const n = Number(value);
  if ((typeof value !== 'number' && typeof value !== 'string') || !Number.isFinite(n) || n < 0 || n > 1e9 ||
    n !== Number(n.toFixed(6))) throw new Error('Expected nonnegative credits with at most six decimal places.');
  return n;
}

export const sumCredits = values => Number(values.reduce((a, b) => a + b, 0).toFixed(6));
export const difference = (amount, base) => Number((amount - base).toFixed(6));

function requiredText(value, label, max = 300) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\r\n\0]/.test(value)) {
    throw new Error('Provide a concise ' + label + '.');
  }
  return value.trim();
}

function sourceEvidence(value) {
  if (!providerSources.includes(value?.source)) throw new Error('Cite actual LibTV MCP or canvas evidence.');
  return { source: value.source, reference: requiredText(value.reference, 'LibTV evidence reference', 240) };
}

const utcDate = (value, label) => {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new Error('Invalid ' + label + '.');
  return new Date(value).toISOString();
};

export function quoteData(quote) {
  if (quote == null) return null;
  const { source, reference } = sourceEvidence(quote);
  return { credits: credits(quote.credits), unit: 'libtv_credits', source, reference,
    ...(quote.expiresAt ? { expiresAt: utcDate(quote.expiresAt, 'quote expiry') } : {}) };
}

export const quoteIsCurrent = quote => quote && (!quote.expiresAt || Date.parse(quote.expiresAt) > Date.now());

export function budgetData(value, stage, ids) {
  if (!['chat', 'canvas'].includes(value?.approval)) throw new Error('Choose chat or canvas for budget.approval.');
  let balance = null;
  if (value.balance != null) {
    const observedAt = utcDate(value.balance.observedAt, 'balance observation time');
    const latest = Date.parse(observedAt) + snapshotLifetimeMs;
    const expiry = value.balance.expiresAt ? Date.parse(utcDate(value.balance.expiresAt, 'balance expiry')) : latest;
    if (Date.parse(observedAt) > Date.now() + 5000) throw new Error('The balance observation is in the future.');
    balance = { ...sourceEvidence(value.balance), credits: credits(value.balance.credits), observedAt,
      expiresAt: new Date(Math.min(expiry, latest)).toISOString() };
  }
  const result = { approval: value.approval, balance };
  if (value.experiment != null) {
    const selected = value.experiment.ids;
    if (stage !== 'images' || !Array.isArray(selected) || new Set(selected).size !== ids.length ||
        selected.length !== ids.length || !ids.every(id => selected.includes(id))) {
      throw new Error('The selected experiment image IDs must exactly match the staged nodes.');
    }
    result.experiment = { ids: [...ids], count: ids.length };
  }
  return result;
}

const reason = value => ({ zh: requiredText(value?.zh, 'Chinese model rationale'),
  en: requiredText(value?.en, 'English model rationale') });

export function requiredCapabilities(stage, references) {
  const kinds = new Set(references.map(reference => reference.kind ?? 'asset-image'));
  const needed = [];
  if (stage === 'images' || [...kinds].some(kind => ['asset-image', 'storyboard', 'keyframe', 'start-frame', 'subject'].includes(kind))) {
    needed.push('reference-image');
  }
  if ([...kinds].some(kind => ['depth-video', 'performance-video', 'sync-video'].includes(kind))) needed.push('reference-video');
  if ([...kinds].some(kind => ['timing-audio', 'dialogue-audio', 'sync-audio'].includes(kind))) needed.push('reference-audio');
  if (stage === 'lipsync') needed.push('mouth-sync');
  return needed;
}

const modelPriorities = {
  character: { priority: 'subject-consistency', reason: {
    zh: '按当前契约优先比较主体参考、多参考和编辑锁定能力。角色风格由参考图与提示词提供。',
    en: 'Compare subject references, multiple references, and edit consistency. Reference images and prompts establish the character style.'
  } },
  location: { priority: 'layout-and-lighting', reason: {
    zh: '优先比较场景布局、画幅和光影质感是否能由参考图约束。',
    en: 'Compare supported aspect ratios and how faithfully image references constrain layout and light.'
  } },
  prop: { priority: 'geometry-and-detail', reason: {
    zh: '优先比较近景道具结构、材质和构图的参考控制能力。',
    en: 'Compare reference control for close-up prop geometry, materials, and framing.'
  } },
  performance: { priority: 'dialogue-and-consistency', reason: {
    zh: '先验证音频确实驱动指定人物口型，再比较主体一致性与参考数量。音画同出本身不足以作为输入能力凭据。',
    en: 'Verify that supplied audio actually drives the intended speaker; then compare subject consistency and input limits.'
  } },
  video: { priority: 'motion-and-consistency', reason: {
    zh: '按主体一致性、动作参考、首帧、镜头时长及画幅选型。',
    en: 'Compare subject consistency, motion and opening-frame references, duration, and aspect ratio.'
  } },
  music: { priority: 'instrumental-audio', reason: {
    zh: '核对可生成无歌词音乐、所需持续时长及价格。',
    en: 'Verify instrumental output, required duration, and price.'
  } }
};

export function modelNeeds(stage, type, references, hasDialog = false) {
  const required = requiredCapabilities(stage, references);
  const task = stage === 'lipsync' || hasDialog || required.includes('reference-audio')
    ? 'performance' : stage === 'images' ? type : stage === 'music' ? 'music' : 'video';
  return { ...modelPriorities[task], required };
}

function capabilities(value, optional = false) {
  if (value === undefined && optional) return [];
  if (!Array.isArray(value) || value.length > 24 || value.some(tag => typeof tag !== 'string' || !/^[a-z][a-z0-9-]{1,39}$/.test(tag))) {
    throw new Error('List verified model capability tags.');
  }
  return [...new Set(value)].sort();
}

export function modelSelectionData(value, selected, required, validateModelId) {
  const selectedCapabilities = capabilities(value?.capabilities);
  if (required.some(capability => !selectedCapabilities.includes(capability))) {
    throw new Error('The selected model lacks verified capabilities required by the bound inputs.');
  }
  const alternatives = value?.alternatives ?? [];
  if (!Array.isArray(alternatives) || alternatives.length > 12) throw new Error('List at most twelve comparable models.');
  const seen = new Set([selected]);
  return { reason: reason(value?.reason), contractRef: requiredText(value?.contractRef, 'current model contract reference'),
    capabilities: selectedCapabilities, alternatives: alternatives.map(option => {
      const model = validateModelId(option?.model);
      if (seen.has(model)) throw new Error('Model choices must be distinct.');
      seen.add(model);
      return { model, reason: reason(option.reason), capabilities: capabilities(option.capabilities, true),
        quote: quoteData(option.quote),
        ...(option.contractRef ? { contractRef: requiredText(option.contractRef, 'current model contract reference') } : {}) };
    }) };
}

export function remainingBudget(budget, items, commitments = 0) {
  const pricesKnown = items.every(item => quoteIsCurrent(item.quote));
  const requiredCredits = pricesKnown ? sumCredits(items.map(item => item.quote.credits)) : null;
  const balance = budget?.balance ?? null;
  const balanceCurrent = balance !== null && Date.parse(balance.expiresAt) > Date.now();
  const availableCredits = balanceCurrent && commitments !== null ? Math.max(0, difference(balance.credits, commitments)) : null;
  let status;
  if (!pricesKnown || availableCredits === null) status = 'unknown';
  else status = availableCredits < requiredCredits ? 'insufficient' : 'sufficient';
  return { status, requiredCredits, availableCredits, commitments, balance, pricesKnown, balanceCurrent };
}

export function requireChatBudget(budget, items, commitments) {
  if (budget.approval !== 'chat') throw new Error('This plan is canvas-only. Adopt a task the user already started.');
  const result = remainingBudget(budget, items, commitments);
  if (result.status === 'unknown') {
    throw new Error('A current verified LibTV quote and account balance are both required before chat submission. Refresh evidence or use the canvas.');
  }
  if (result.status === 'insufficient') {
    throw new Error('Insufficient LibTV credits for this batch. Reprice fewer items before approval.');
  }
  return result;
}

export function settlementData(value) {
  const chargedCredits = credits(value.chargedCredits);
  const refundCredits = value.refundCredits === undefined ? null : credits(value.refundCredits);
  if (refundCredits !== null && refundCredits > chargedCredits) throw new Error('A refund cannot exceed the verified charge.');
  if (value.outcome !== undefined && !['completed', 'failed', 'review-blocked', 'pending'].includes(value.outcome)) {
    throw new Error('Invalid LibTV billing outcome.');
  }
  return { ...sourceEvidence(value), chargedCredits, refundCredits,
    netCredits: refundCredits === null ? null : difference(chargedCredits, refundCredits),
    outcome: value.outcome ?? null };
}
