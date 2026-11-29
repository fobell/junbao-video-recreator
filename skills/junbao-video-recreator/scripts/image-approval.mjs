import { createHash } from 'node:crypto';
import { credits } from './budget.mjs';
import { readJson } from './core.mjs';
import { requestHash } from './jobs.mjs';

export function imageApprovalProfile(profile) {
  return createHash('sha256').update(JSON.stringify(profile)).digest('hex');
}

// Key/MCP providers outside the LibTV canvas flow only have a submission path when an
// authorized host supplies evidence for the exact request and an explicit approval.
export function authorizeImage({ run, asset, provider, model, profile, file }) {
  return async previous => {
    if (!file) throw new Error('A fresh generation needs the user-approved provider quote. Use --approval FILE.');
    if (provider === 'libtv-api') throw new Error('Use the LibTV MCP or canvas to quote and confirm exact model inputs.');
    const data = await readJson(file);
    if (data.assetId !== asset.id || data.requestHash !== requestHash(run, asset) || data.provider !== provider ||
        typeof data.model !== 'string' || !data.model.trim() || (model && data.model !== model) ||
        (profile && data.profileHash !== imageApprovalProfile(profile))) {
      throw new Error('The quote or model does not match the current image request.');
    }
    const { quote, confirmedAt } = data;
    const confirmed = Date.parse(confirmedAt);
    const expires = Date.parse(quote?.expiresAt);
    if (!(confirmed <= Date.now() && expires > Date.now()) || data.confirmed !== true ||
        (previous && confirmed <= Date.parse(previous.updatedAt)) ||
        typeof quote?.unit !== 'string' || !/^[a-zA-Z0-9_ -]{1,40}$/.test(quote.unit) ||
        typeof quote.reference !== 'string' || !quote.reference.trim() ||
        typeof data.modelReason !== 'string' || !data.modelReason.trim()) {
      throw new Error('Use an unexpired provider quote with a model reason and a new explicit user confirmation.');
    }
    const cost = credits(quote.amount);
    const balance = credits(quote.balance);
    if (balance < cost) throw new Error('The provider balance is below the approved amount.');
    return { approval: 'confirmed_external_quote', model: data.model, confirmedAt,
      externalQuote: { cost, balance, unit: quote.unit, reference: quote.reference, expiresAt: quote.expiresAt } };
  };
}
