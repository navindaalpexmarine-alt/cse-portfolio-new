/**
 * Several portfolios per account (Premium): e.g. "My shares", "Wife", "Company".
 *
 * The open portfolio keeps living in state.holdings / divEvents / transactions /
 * valueSnaps, so every existing view works unchanged. The others are stored in
 * state.portfolios[].data; switching swaps the two. Settings, watchlist and
 * price alerts are shared by all portfolios.
 */
import { commit, portfolioPart, state } from './store.js';

export const MAX_PORTFOLIOS = 10;
const newId = () => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** The list always includes the open portfolio (a single implicit one for most users). */
export function listPortfolios() {
  if (!state.portfolios.length) return [{ id: state.activePortfolio || 'main', name: 'My portfolio', active: true, count: state.holdings.length }];
  return state.portfolios.map((p) => ({
    id: p.id, name: p.name, active: p.id === state.activePortfolio,
    count: p.id === state.activePortfolio ? state.holdings.length : (p.data?.holdings?.length || 0),
  }));
}

export const activeName = () => listPortfolios().find((p) => p.active)?.name || 'My portfolio';
export const isFirstPortfolio = (id) => (state.portfolios[0]?.id || 'main') === id;

/** Makes sure the open portfolio has an entry in the list. */
function ensureList() {
  if (state.portfolios.length) return;
  state.portfolios = [{ id: state.activePortfolio || 'main', name: 'My portfolio', data: null }];
  state.activePortfolio = state.portfolios[0].id;
}

/** Opens portfolio `id`: stores the current lists away and loads the chosen one. */
export function switchPortfolio(id) {
  ensureList();
  if (id === state.activePortfolio) return false;
  const target = state.portfolios.find((p) => p.id === id);
  const current = state.portfolios.find((p) => p.id === state.activePortfolio);
  if (!target) return false;
  if (current) current.data = portfolioPart(state);
  const next = portfolioPart(target.data || {});
  target.data = null;
  state.holdings = next.holdings;
  state.divEvents = next.divEvents;
  state.transactions = next.transactions;
  state.valueSnaps = next.valueSnaps;
  state.activePortfolio = id;
  commit('all');
  return true;
}

export function createPortfolio(name) {
  ensureList();
  if (state.portfolios.length >= MAX_PORTFOLIOS) throw new Error(`You can have up to ${MAX_PORTFOLIOS} portfolios.`);
  const p = { id: newId(), name: cleanName(name) || `Portfolio ${state.portfolios.length + 1}`, data: portfolioPart({}) };
  state.portfolios.push(p);
  switchPortfolio(p.id);
  return p;
}

const cleanName = (v) => String(v || '').replace(/[<>]/g, '').trim().slice(0, 40);

export function renamePortfolio(id, name) {
  ensureList();
  const p = state.portfolios.find((x) => x.id === id);
  if (!p || !cleanName(name)) return;
  p.name = cleanName(name);
  commit('portfolios');
}

/** Deletes a portfolio that is not open. The first (main) one cannot be deleted. */
export function deletePortfolio(id) {
  if (id === state.activePortfolio) throw new Error('Open another portfolio first, then delete this one.');
  if (isFirstPortfolio(id)) throw new Error('The first portfolio cannot be deleted.');
  state.portfolios = state.portfolios.filter((p) => p.id !== id);
  commit('portfolios');
}

/** Every portfolio's lists (open one included), for reports and Excel export. */
export function allPortfolioData() {
  if (!state.portfolios.length) return [{ id: state.activePortfolio, name: 'My portfolio', ...portfolioPart(state) }];
  return state.portfolios.map((p) => ({
    id: p.id, name: p.name,
    ...(p.id === state.activePortfolio ? portfolioPart(state) : portfolioPart(p.data || {})),
  }));
}
