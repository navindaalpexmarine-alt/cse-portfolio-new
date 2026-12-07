/**
 * Vercel Serverless Function: /api/premium?action=status|request|list|grant
 * Premium payment notices and activation (owner).
 * Thin adapter – logic lives in lib/premium.js.
 */
import { handlePremium } from '../lib/premium.js';
import { nodeRequest, privateJson, sendNode } from '../lib/http.js';

export default async function handler(req, res) {
  let request;
  try { request = await nodeRequest(req); } catch (err) {
    return sendNode(res, privateJson(err.status || 400, { error: 'bad_request', message: err.message }));
  }
  sendNode(res, await handlePremium(request));
}
