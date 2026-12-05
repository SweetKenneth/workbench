#!/usr/bin/env node
// Auto model choice: deterministic picks for a spread of requests, limits and plans.
//   node scripts/test/unit-auto.mjs   (after building the gateway)
import assert from 'node:assert/strict';
process.env.WORKBENCH_DATA_DIR ||= '/tmp/wbtest/unit-auto';
const { pickModel, assessRequest } = await import('../../gateway/dist/src/auto.js');

const fam = (family, extra = {}) => ({ family, model: family, name: `Claude ${family[0].toUpperCase()}${family.slice(1)} 5.5`, listed: true, needsCredits: false, unavailable: null, limitedUntil: null, limitReason: null, utilization: 10, ...extra });
const ctx = (over = {}) => ({
  style: 'balanced', allowExtraCredits: false, codexFallback: true, preferredAgent: 'claude',
  claude: { signedIn: true, families: { fable: fam('fable'), opus: fam('opus'), sonnet: fam('sonnet'), haiku: fam('haiku'), ...(over.families ?? {}) } },
  codex: { signedIn: true, model: 'gpt-codex', name: 'GPT Codex', efforts: ['low', 'medium', 'high', 'xhigh'], limitedUntil: null },
  ...over, ...(over.families ? { claude: { signedIn: true, families: { fable: fam('fable'), opus: fam('opus'), sonnet: fam('sonnet'), haiku: fam('haiku'), ...over.families } } } : {}),
});
const req = (prompt, over = {}) => ({ mode: 'build', prompt, images: 0, selection: false, kind: 'user', repairAttempt: 0, recentFailures: 0, ...over });
let n = 0;
const check = (name, pick, expect) => {
  for (const [key, value] of Object.entries(expect)) assert.equal(pick[key], value, `${name}: ${key} was ${pick[key]} (${pick.reason}; ${pick.notes.join(' | ')})`);
  n += 1;
  console.log(`PASS ${name} -> ${pick.agent}/${pick.model}/${pick.effort} (${pick.reason}${pick.notes.length ? `; ${pick.notes.join('; ')}` : ''})`);
};

check('typo fix builds on Sonnet', pickModel(req('fix the typo in the footer'), ctx()), { model: 'sonnet', effort: 'medium', tier: 'small' });
check('quick question plans on Sonnet low', pickModel(req('what does useAuth do?', { mode: 'plan' }), ctx()), { model: 'sonnet', effort: 'low', tier: 'question' });
check('quick question on Save usage uses Haiku', pickModel(req('where is the pricing page?', { mode: 'plan' }), ctx({ style: 'save' })), { model: 'haiku', tier: 'question' });
check('feature builds on Opus', pickModel(req('add a dashboard page that lists the orders from supabase with filters by date and status'), ctx()), { model: 'opus', effort: 'medium', tier: 'standard' });
check('big change builds on Opus high', pickModel(req('refactor the whole app auth flow to use supabase row level security, migrate the schema, and add stripe checkout for subscriptions'), ctx()), { model: 'opus', effort: 'high', tier: 'big' });
check('planning a big change reasons with Fable', pickModel(req('plan a rewrite of the database schema and auth, plus payments with stripe and an admin dashboard', { mode: 'plan' }), ctx()), { model: 'fable', effort: 'high', tier: 'big' });
check('Fable not on the plan: Opus high, quietly', pickModel(req('plan a rewrite of the database schema and auth, plus payments with stripe and an admin dashboard', { mode: 'plan' }), ctx({ families: { fable: fam('fable', { listed: false }) } })), { model: 'opus', effort: 'high' });
check('Fable needs credits and credits off: Opus', pickModel(req('plan a rewrite of the database schema and auth, plus payments with stripe and an admin dashboard', { mode: 'plan' }), ctx({ families: { fable: fam('fable', { needsCredits: true }) } })), { model: 'opus' });
check('stuck after two failures goes to Fable', pickModel(req('the login still does not work', { recentFailures: 2 }), ctx()), { model: 'fable', tier: 'stuck' });
check('repair 1 on Sonnet, repair 2 on Opus', pickModel(req('fix type errors', { kind: 'repair', repairAttempt: 1 }), ctx()), { model: 'sonnet', tier: 'repair' });
check('repair 2 on Opus high', pickModel(req('fix type errors', { kind: 'repair', repairAttempt: 2 }), ctx()), { model: 'opus', effort: 'high' });
check('Opus at 93% steps everyday work down to Sonnet', pickModel(req('add a dashboard page that lists the orders from supabase with filters by date and status'), ctx({ families: { opus: fam('opus', { utilization: 93 }) } })), { model: 'sonnet', effort: 'high' });
check('Opus at 93% keeps big work on Opus', pickModel(req('refactor the whole app auth flow to use supabase row level security, migrate the schema, and add stripe checkout for subscriptions'), ctx({ families: { opus: fam('opus', { utilization: 93 }) } })), { model: 'opus' });
check('Opus limited: Sonnet with a note', pickModel(req('add a dashboard page that lists the orders from supabase with filters by date and status'), ctx({ families: { opus: fam('opus', { limitedUntil: new Date(Date.now() + 3600e3).toISOString(), limitReason: 'opus limit reached' }) } })), { model: 'sonnet' });
const allOut = { limitedUntil: new Date(Date.now() + 3600e3).toISOString(), limitReason: 'usage limit reached' };
check('every Claude model limited: Codex takes it', pickModel(req('add a dashboard page'), ctx({ families: { fable: fam('fable', allOut), opus: fam('opus', allOut), sonnet: fam('sonnet', allOut), haiku: fam('haiku', allOut) } })), { agent: 'codex' });
check('project set to Codex stays on Codex', pickModel(req('add a page'), ctx({ preferredAgent: 'codex' })), { agent: 'codex', effort: 'low' });
check('Best quality builds small things on Opus', pickModel(req('change the button color to teal'), ctx({ style: 'best' })), { model: 'opus' });
check('picked element lowers the size', pickModel(req('make this bigger and change its color', { selection: true }), ctx()), { model: 'sonnet' });
const assessed = assessRequest(req('- add login\n- add signup\n- add password reset\n- add profile page'));
assert.ok(assessed.score >= 4, `list of four asks scored ${assessed.score}`); n += 1; console.log(`PASS four listed asks score ${assessed.score} (${assessed.signals.join(', ')})`);
console.log(`\n${n} Auto checks passed`);
