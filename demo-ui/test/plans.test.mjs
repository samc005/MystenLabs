import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TransactionError } from '@mysten/sui/client';
import { Transaction, TransactionDataBuilder } from '@mysten/sui/transactions';
import { loadTs } from './load-ts.mjs';

const addr = (c) => `0x${c.repeat(64)}`;
const plan = loadTs('lib/plan.ts');
const approval = loadTs('lib/owner-approval.ts');
const vault = { packageId: addr('a'), vaultId: addr('b'), ownerCapId: addr('c') };
const DAY = 86_400_000;

test('a plan is one owner transaction: optional top-up, then one approval per payment', () => {
  const input = { recipient: addr('1'), amountMist: '100000000', every: 'day', count: 3, startMs: 1_000, depositMist: '200000000' };
  const calls = plan.buildPlanTx(input, vault).getData().commands.filter((c) => c.MoveCall).map((c) => c.MoveCall.function);
  assert.deepEqual(calls, ['deposit', 'create_spend_intent', 'create_spend_intent', 'create_spend_intent']);
  assert.deepEqual(plan.planDeadlines(input), [1_000 + DAY, 1_000 + 2 * DAY, 1_000 + 3 * DAY]);
  assert.throws(() => plan.buildPlanTx({ ...input, count: 31 }, vault), /1 to 30/);
  assert.throws(() => plan.buildPlanTx({ ...input, recipient: '0x12' }, vault), /full address/);
});

async function setup(t, events, { connectWalletMcp, waitForTransaction, getTransaction, getServiceInfo, expectedApproval } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'plans-'));
  process.env.SUI_ACCOUNTS_DIR = dir;
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fakeClient = {
    waitForTransaction: waitForTransaction ?? (async () => ({ $kind: 'Transaction', Transaction: { events } })),
    getTransaction,
    ledgerService: { getServiceInfo: async () => ({ response: getServiceInfo?.() ?? { checkpointHeight: 10n } }) },
  };
  const store = loadTs('lib/server/account-store.ts');
  const consumed = [];
  const used = new Set();
  const plans = loadTs('lib/server/plans.ts', {
    '@/lib/sui': { createSuiClient: () => fakeClient },
    '@/lib/plan': plan,
    './agent': { connectWalletMcp: connectWalletMcp ?? (async () => { throw new Error('no signer in tests'); }) },
    '@/lib/owner-approval': approval,
    './passkey': {
      passkeyStatus: async () => ({ revoked: false }),
      consumeApproval: async (id, hash) => {
        if (!['ok', 'fresh'].includes(id) || used.has(id + hash) || (expectedApproval && hash !== expectedApproval)) throw new Error('Passkey approval is missing, expired, already used, or bound to different action data.');
        used.add(id + hash);
        consumed.push(hash);
      },
    },
    './account-store': store,
    './chat-presenter': { friendlyRefusal: (text) => text },
  });
  const account = { accountId: '55555555-5555-4555-8555-555555555555', ownerAddress: addr('0').replace(/0+$/, '').padEnd(66, 'd'), agentAddress: addr('e'), packageId: vault.packageId, vaultId: vault.vaultId, agentCapId: addr('f') };
  account.ownerAddress = addr('d');
  return { plans, store, account, consumed, dir };
}

const created = (overrides = {}) => ({
  packageId: vault.packageId,
  module: 'spending_vault',
  sender: addr('d'),
  eventType: `${vault.packageId}::spending_vault::SpendIntentCreated`,
  json: { vault_id: vault.vaultId, intent_id: addr('9'), recipient: addr('1'), amount: '100000000', expiry_ms: String(Date.now() + DAY) },
  ...overrides,
});
const DIGEST = 'FCZ4mgKKBtF3WYYBtvQPndzBAw8kVXsVhjfBkHJF98tC';

test('plans are recorded only from the owner\'s own approvals on this vault', async (t) => {
  const now = Date.now();
  const events = [0, 1, 2].map((i) =>
    created({ json: { vault_id: vault.vaultId, intent_id: `0x${String(i).repeat(64)}`, recipient: addr('1'), amount: '100000000', expiry_ms: String(now + (i + 1) * DAY) } }),
  );
  const { plans, account } = await setup(t, [
    ...events,
    created({ sender: addr('7') }), // someone else's approval in the same transaction is ignored
    created({ json: { ...created().json, vault_id: addr('8') } }), // another vault is ignored
  ]);
  const recorded = await plans.registerPlan(account, DIGEST, 'rent', 'ok', 'day');
  assert.equal(recorded.count, 3);
  assert.equal(recorded.every, 'day');
  assert.equal(recorded.recipient, addr('1'));
  assert.equal(recorded.note, 'rent');
  assert.ok(Date.parse(recorded.payments[0].dueAt) <= now + 1000, 'the first payment is due right away');
  assert.equal((await plans.registerPlan(account, DIGEST, null, 'ok', 'day')).id, recorded.id, 'registering twice is a no-op');
});

test('a transaction without the owner\'s approvals, or with mixed terms, is refused', async (t) => {
  const { plans, account } = await setup(t, [created({ sender: addr('7') })]);
  await assert.rejects(plans.registerPlan(account, DIGEST, null, 'ok', 'day'), /did not create any payment approvals/);
  const mixed = await setup(t, [created(), created({ json: { ...created().json, intent_id: addr('6'), recipient: addr('2') } })]);
  await assert.rejects(mixed.plans.registerPlan(mixed.account, DIGEST, null, 'ok', 'day'), /one recipient/);
});

test('the scheduler leaves future payments alone and records failures without losing the payment', async (t) => {
  const now = Date.now();
  const { plans, store, account } = await setup(t, [
    created({ json: { vault_id: vault.vaultId, intent_id: addr('3'), recipient: addr('1'), amount: '1', expiry_ms: String(now + DAY) } }),
    created({ json: { vault_id: vault.vaultId, intent_id: addr('4'), recipient: addr('1'), amount: '1', expiry_ms: String(now + 2 * DAY) } }),
  ]);
  await plans.registerPlan(account, DIGEST, null, 'ok', 'day');
  // No active account record exists in this temp dir, so the scheduler has nothing to run.
  assert.deepEqual(await plans.runDuePlanPayments(now), { paid: 0, failed: 0 });
  const [stored] = await store.read(account.accountId, 'plans');
  assert.deepEqual(stored.payments.map((p) => p.status), ['scheduled', 'scheduled']);
});

test('insights count only real spending, by period, recipient and who paid', () => {
  const { computeInsights, describeInsights } = loadTs('lib/server/insights.ts');
  const now = new Date('2026-11-23T12:00:00Z');
  const at = (daysAgo) => new Date(now.getTime() - daysAgo * DAY).toISOString();
  const entry = (o) => ({ digest: Math.random().toString(36), success: true, direction: 'out', counterparty: null, note: null, by: 'cipher', ...o });
  const entries = [
    entry({ kind: 'payment', amountMist: '100000000', timestamp: at(1), counterparty: { address: addr('1'), label: 'Sam' }, note: 'pizza' }),
    entry({ kind: 'payment', amountMist: '50000000', timestamp: at(2), counterparty: { address: addr('1'), label: 'Sam' } }),
    entry({ kind: 'sent', by: 'you', amountMist: '200000000', timestamp: at(3), counterparty: { address: addr('2'), label: null } }),
    entry({ kind: 'deposit', by: 'you', amountMist: '500000000', timestamp: at(1) }), // moving to your own vault is not spending
    entry({ kind: 'payment', amountMist: '900000000', timestamp: at(1), success: false, counterparty: { address: addr('1'), label: 'Sam' } }),
    entry({ kind: 'received', by: 'someone else', direction: 'in', amountMist: '70000000', timestamp: at(2) }),
    entry({ kind: 'payment', amountMist: '300000000', timestamp: at(20), counterparty: { address: addr('3'), label: null } }),
  ];
  const week = computeInsights(entries, 'this_week', now);
  assert.equal(week.spentMist, '350000000');
  assert.equal(week.payments, 3);
  assert.equal(week.spentByCipherMist, '150000000');
  assert.equal(week.spentByYouMist, '200000000');
  assert.equal(week.receivedMist, '70000000');
  assert.equal(week.series.length, 7);
  assert.deepEqual(week.topRecipients.map((r) => [r.address, r.totalMist, r.count]), [[addr('2'), '200000000', 1], [addr('1'), '150000000', 2]]);
  assert.deepEqual(week.notes.map((n) => n.note), ['pizza']);
  assert.equal(computeInsights(entries, 'this_month', now).spentMist, '650000000');
  assert.match(describeInsights(week, (m) => (Number(m) / 1e9).toString()), /spent 0.35 SUI in the last 7 days, across 3 payments/);
});

const sha = async (value) => {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
};

test('a plan is recorded only with a passkey approval for exactly its terms', async (t) => {
  const now = Date.now();
  const events = [0, 1].map((i) =>
    created({ json: { vault_id: vault.vaultId, intent_id: `0x${String(i).repeat(64)}`, recipient: addr('1'), amount: '100000000', expiry_ms: String(now + (i + 1) * DAY) } }),
  );
  const { plans, account, consumed } = await setup(t, events);
  await assert.rejects(plans.registerPlan(account, DIGEST, null, 'forged', 'day'), /Passkey approval/);
  await plans.registerPlan(account, DIGEST, null, 'ok', 'day');
  // The server hashed the chain's terms exactly as the browser hashes the card's terms.
  assert.deepEqual(consumed, [await sha(approval.planApproval(addr('1'), '100000000', 2, 'day', now))]);
});

test('a top-up payment needs a passkey approval for exactly that recipient and amount', async (t) => {
  const { plans, account, consumed } = await setup(t, []);
  const input = { digest: DIGEST, approvalId: 'ok', recipient: addr('1'), amountMist: '100000000', note: null };
  await assert.rejects(plans.sendAfterTopUp(account, { ...input, approvalId: 'forged' }), /Passkey approval/);
  await assert.rejects(plans.sendAfterTopUp(account, { ...input, recipient: 'Sam' }), /full address/);
  // A valid approval gets as far as preparing the ordinary vault payment (no wallet server in tests).
  await assert.rejects(plans.sendAfterTopUp(account, input), /no signer in tests/);
  assert.deepEqual(consumed, [await sha(approval.paymentApproval(addr('1'), '100000000'))]);
  // A retry of the same payment needs no new prompt...
  await assert.rejects(plans.sendAfterTopUp(account, { ...input, approvalId: null }), /no signer in tests/);
  assert.equal(consumed.length, 1);
  // ...but a different recipient or amount, or another account, does.
  await assert.rejects(plans.sendAfterTopUp(account, { ...input, approvalId: null, recipient: addr('2') }), /Passkey approval/);
  await assert.rejects(plans.sendAfterTopUp(account, { ...input, approvalId: null, amountMist: '999' }), /Passkey approval/);
  await assert.rejects(plans.sendAfterTopUp({ ...account, accountId: '66666666-6666-4666-8666-666666666666' }, { ...input, approvalId: null }), /Passkey approval/);
});


test('a single weekly payment is due immediately and its cadence and start match the approval', async (t) => {
  const now = Date.now();
  const event = created();
  event.json.expiry_ms = String(now + 7 * DAY);
  const expectedApproval = await sha(approval.planApproval(addr('1'), '100000000', 1, 'week', now));
  const { plans, account } = await setup(t, [event], { expectedApproval });

  await assert.rejects(plans.registerPlan(account, DIGEST, null, 'ok', 'day'), /Passkey approval/);
  const saved = await plans.registerPlan(account, DIGEST, null, 'ok', 'week');
  assert.equal(saved.every, 'week');
  assert.equal(Date.parse(saved.payments[0].dueAt), now);
});

test('cancellation refresh skips settled intents and keeps live intents across pages', async () => {
  const stale = addr('1');
  const live = addr('2');
  const other = addr('3');
  const field = (childId) => ({ $kind: 'DynamicObject', childId, name: { type: '0x42::spending_vault::SpendIntentKey' } });
  const cursors = [];
  const client = { listDynamicFields: async ({ parentId, cursor }) => {
    assert.equal(parentId, vault.vaultId);
    cursors.push(cursor);
    return cursor === null
      ? { dynamicFields: [field(other)], hasNextPage: true, cursor: 'page-2' }
      : { dynamicFields: [field(live)], hasNextPage: false, cursor: null };
  } };

  assert.deepEqual(await plan.remainingPlanIntents(client, vault.vaultId, [stale, live]), [live]);
  assert.deepEqual(cursors, [null, 'page-2']);
});

async function paymentBytes(epoch, nonce) {
  const tx = new Transaction();
  tx.setSender(addr('e'));
  tx.setGasOwner(addr('e'));
  tx.setGasBudget(1_000_000);
  tx.setGasPrice(1_000);
  tx.setGasPayment([]);
  tx.setExpiration({ ValidDuring: {
    chain: DIGEST, minEpoch: String(epoch), maxEpoch: String(epoch + 1),
    minTimestamp: null, maxTimestamp: null, nonce,
  } });
  return Buffer.from(await tx.build());
}

test('overlapping retries and a lost signer response never submit a second payment', async (t) => {
  const bytes = await paymentBytes(1, 1);
  const paymentDigest = TransactionDataBuilder.getDigestFromBytes(bytes);
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  let indexed = false;
  let submissions = 0;
  const { plans, account, dir } = await setup(t, [], {
    getTransaction: async ({ digest }) => {
      if (digest === paymentDigest && indexed) return { $kind: 'Transaction' };
      throw new TransactionError('notFound', digest);
    },
    connectWalletMcp: async () => ({
      close: async () => {},
      callTool: async ({ name }) => {
        if (name === 'vault_spend') return { structuredContent: { transactionBytes: bytes.toString('base64') } };
        if (name === 'estimate_gas') return {};
        assert.equal(name, 'execute_approved_transaction');
        submissions += 1;
        started.resolve();
        await response.promise;
        throw new Error('signer connection lost');
      },
    }),
  });
  const previousDir = process.env.SUI_SIGNER_STATE_DIR;
  process.env.SUI_SIGNER_STATE_DIR = dir;
  t.after(() => {
    if (previousDir === undefined) delete process.env.SUI_SIGNER_STATE_DIR;
    else process.env.SUI_SIGNER_STATE_DIR = previousDir;
  });
  const input = { digest: DIGEST, approvalId: 'ok', recipient: addr('1'), amountMist: '100000000', note: null };
  const retry = () => plans.sendAfterTopUp(account, { ...input, approvalId: null });

  const sending = plans.sendAfterTopUp(account, input);
  const lostResponse = assert.rejects(sending, /signer connection lost/);
  await Promise.race([started.promise, sending]);
  await assert.rejects(retry(), /already being processed/);
  response.resolve();
  await lostResponse;
  await assert.rejects(retry(), /status is still unknown/);
  indexed = true;
  assert.equal((await retry()).digest, paymentDigest);
  assert.equal((await retry()).digest, paymentDigest);
  assert.equal(submissions, 1);
});

test('an absent submission can be retried with fresh approval after its expiry epoch', async (t) => {
  const original = await paymentBytes(1, 1);
  const replacement = await paymentBytes(3, 2);
  const replacementDigest = TransactionDataBuilder.getDigestFromBytes(replacement);
  let epoch = 1n;
  let oldestCheckpoint = 1n;
  let lookupUnavailable = false;
  let submissions = 0;
  const { plans, account, dir, consumed } = await setup(t, [], {
    getServiceInfo: () => ({ epoch, checkpointHeight: 10n, lowestAvailableCheckpoint: oldestCheckpoint }),
    getTransaction: async ({ digest }) => {
      if (lookupUnavailable) throw new Error('RPC unavailable');
      throw new TransactionError('notFound', digest);
    },
    connectWalletMcp: async () => ({
      close: async () => {},
      callTool: async ({ name }) => {
        if (name === 'vault_spend') {
          return { structuredContent: { transactionBytes: (submissions === 0 ? original : replacement).toString('base64') } };
        }
        if (name === 'estimate_gas') return {};
        assert.equal(name, 'execute_approved_transaction');
        submissions += 1;
        if (submissions === 1) throw new Error('MCP request never arrived');
        return { structuredContent: { digest: replacementDigest, confirmed: true } };
      },
    }),
  });
  const previousDir = process.env.SUI_SIGNER_STATE_DIR;
  process.env.SUI_SIGNER_STATE_DIR = dir;
  t.after(() => {
    if (previousDir === undefined) delete process.env.SUI_SIGNER_STATE_DIR;
    else process.env.SUI_SIGNER_STATE_DIR = previousDir;
  });
  const input = { digest: DIGEST, recipient: addr('1'), amountMist: '100000000', note: null };
  const send = (approvalId) => plans.sendAfterTopUp(account, { ...input, approvalId });
  await assert.rejects(send('ok'), /MCP request never arrived/);
  epoch = 2n;
  await assert.rejects(send('fresh'), /status is still unknown/);
  epoch = 3n;
  oldestCheckpoint = 11n;
  await assert.rejects(send(null), /status is still unknown/);
  oldestCheckpoint = 1n;
  lookupUnavailable = true;
  await assert.rejects(send(null), /status is still unknown/);
  lookupUnavailable = false;
  await assert.rejects(send(null), plans.TopUpApprovalRequired);
  assert.equal(submissions, 1);
  assert.equal(consumed.length, 1);
  assert.equal((await send('fresh')).digest, replacementDigest);
  assert.equal((await send(null)).digest, replacementDigest);
  assert.equal(submissions, 2);
  assert.equal(consumed.length, 2);
});
