// Payment plans on the server: record a plan from the owner's signed transaction, cancel it, and
// run due payments.
//
// Trust boundary: the server never takes a plan's terms from the browser. It reads the owner's
// transaction from the chain and records only the SpendIntents that transaction created, on this
// account's vault, signed by this account's owner. The scheduler can only run those intents, and
// the contract enforces each one's recipient, amount, single use and deadline. The scheduler's
// only freedom is timing inside each payment's window.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { TransactionError } from "@mysten/sui/client";
import { Transaction, TransactionDataBuilder } from "@mysten/sui/transactions";
import { fromBase64, normalizeSuiAddress, toBase64 } from "@mysten/sui/utils";
import { createSuiClient } from "@/lib/sui";
import { intervalMs, MAX_PLAN_PAYMENTS } from "@/lib/plan";
import { contextFor, type AccountContext } from "./account-context";
import { listAccounts } from "./accounts";
import { labelsFor, mutate, read, saveNote, type PaymentPlan } from "./account-store";
import { friendlyRefusal } from "./chat-presenter";
import { connectWalletMcp } from "./agent";
import { paymentApproval, planApproval } from "@/lib/owner-approval";
import { consumeApproval, passkeyStatus } from "./passkey";

/** Same bytes the browser hashed for the passkey challenge (lib/passkey.ts hashProposal). */
function approvalHash(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

interface ChainEvent {
  packageId: string;
  module: string;
  sender: string;
  eventType: string;
  json: Record<string, unknown> | null;
}

async function ownerEvents(account: AccountContext, digest: string, name: string): Promise<Record<string, unknown>[]> {
  if (!/^[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(digest)) throw new Error("Not a transaction digest.");
  const result = await createSuiClient().waitForTransaction({ digest, include: { events: true }, timeout: 30_000 });
  if (result.$kind !== "Transaction") throw new Error("That transaction failed on-chain.");
  const events = (result.Transaction.events ?? []) as unknown as ChainEvent[];
  const pkg = normalizeSuiAddress(account.packageId);
  return events
    .filter(
      (event) =>
        normalizeSuiAddress(event.packageId) === pkg &&
        event.module === "spending_vault" &&
        event.eventType.endsWith(`::spending_vault::${name}`) &&
        normalizeSuiAddress(event.sender) === account.ownerAddress &&
        event.json &&
        normalizeSuiAddress(String(event.json.vault_id)) === normalizeSuiAddress(account.vaultId),
    )
    .map((event) => event.json!);
}

/**
 * Records a plan from the owner's on-chain intents. The supplied cadence must fit their
 * deadlines, and the passkey approval must match the reconstructed schedule.
 */
export async function registerPlan(account: AccountContext, digest: string, note: string | null, approvalId: string, every: "day" | "week"): Promise<PaymentPlan> {
  const created = await ownerEvents(account, digest, "SpendIntentCreated");
  if (created.length === 0) throw new Error("That transaction did not create any payment approvals on your vault.");
  if (created.length > MAX_PLAN_PAYMENTS) throw new Error("Too many payments for one plan.");
  const intents = created
    .map((event) => ({
      intentId: normalizeSuiAddress(String(event.intent_id)),
      recipient: normalizeSuiAddress(String(event.recipient)),
      amount: String(event.amount),
      expiry: Number(event.expiry_ms),
    }))
    .sort((a, b) => a.expiry - b.expiry);
  const [first] = intents;
  if (intents.some((intent) => intent.recipient !== first.recipient || intent.amount !== first.amount)) {
    throw new Error("A plan pays one recipient the same amount each time.");
  }
  const interval = intervalMs(every);
  if (intents.some((intent, index) => !Number.isSafeInteger(intent.expiry) || intent.expiry !== first.expiry + index * interval)) {
    throw new Error("Payment deadlines do not match the plan cadence.");
  }
  const startMs = first.expiry - interval;

  const existing = (await read(account.accountId, "plans")).find((plan) => plan.createdDigest === digest);
  if (existing) return existing;
  await consumeApproval(approvalId, approvalHash(planApproval(first.recipient, first.amount, intents.length, every, startMs)));

  return mutate(account.accountId, "plans", (plans) => {
    const existing = plans.find((plan) => plan.createdDigest === digest);
    if (existing) return existing;
    const plan: PaymentPlan = {
      id: digest,
      recipient: first.recipient,
      amountMist: first.amount,
      every,
      count: intents.length,
      note: note && /^[A-Za-z0-9][A-Za-z0-9 ,.'!?&()$#@:/+-]{0,79}$/.test(note) ? note : null,
      createdDigest: digest,
      createdAt: new Date().toISOString(),
      payments: intents.map((intent) => ({
        intentId: intent.intentId,
        dueAt: new Date(intent.expiry - interval).toISOString(),
        expiresAt: new Date(intent.expiry).toISOString(),
        status: "scheduled" as const,
      })),
    };
    plans.push(plan);
    return plan;
  });
}

/** Marks payments cancelled once the owner's cancel transaction is confirmed on-chain. */
export async function recordCancellation(account: AccountContext, planId: string, digest: string): Promise<PaymentPlan> {
  const cancelled = new Set(
    (await ownerEvents(account, digest, "SpendIntentCancelled")).map((event) => normalizeSuiAddress(String(event.intent_id))),
  );
  return mutate(account.accountId, "plans", (plans) => {
    const plan = plans.find((candidate) => candidate.id === planId);
    if (!plan) throw new Error("Unknown plan.");
    for (const payment of plan.payments) {
      if (payment.status === "scheduled" && cancelled.has(payment.intentId)) payment.status = "cancelled";
    }
    return plan;
  });
}

/** Top-up payments whose passkey approval was already checked, and how far each got. */
const topUps = new Map<string, {
  until: number;
  submission?: { digest: string; maxEpoch: bigint; checkpoint: bigint };
  paid?: string;
}>();
const activeTopUps = new Set<string>();

export class TopUpApprovalRequired extends Error {
  constructor() {
    super("Approve the payment again to send it from the vault.");
  }
}

/**
 * Sends a payment right after the owner topped up the vault. The owner's transaction only moved
 * money into the vault; the payment itself is an ordinary vault payment, so the contract enforces
 * every rule exactly as for any other payment: trusted recipients, per-payment limit, daily and
 * weekly caps. The passkey approved this recipient and amount once; a retry after a failure that
 * happened before anything was submitted needs no new prompt.
 */
export async function sendAfterTopUp(
  account: AccountContext,
  input: { digest: string; approvalId: string | null; recipient: string; amountMist: string; note: string | null },
): Promise<{ digest: string; recipient: string; amountMist: string }> {
  if ((await passkeyStatus()).revoked) throw new Error("Wallet access is locked.");
  const recipient = input.recipient.toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(recipient)) throw new Error("Recipient must be a full address.");
  if (!/^[1-9][0-9]{0,18}$/.test(input.amountMist)) throw new Error("Invalid amount.");
  if (!/^[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(input.digest)) throw new Error("Not a transaction digest.");

  const key = `${account.accountId}:${input.digest}:${recipient}:${input.amountMist}`;
  if (activeTopUps.has(key)) throw new Error("This payment is already being processed.");
  activeTopUps.add(key);
  try {
    for (const [entry, value] of topUps) {
      if (value.until <= Date.now() && !activeTopUps.has(entry) && !value.submission && !value.paid) topUps.delete(entry);
    }
    let payment = topUps.get(key);
    if (payment?.paid) return { digest: payment.paid, recipient, amountMist: input.amountMist };

    const client = createSuiClient();
    if (payment?.submission) {
      const { digest, maxEpoch, checkpoint } = payment.submission;
      const ledger = await client.ledgerService.getServiceInfo({}, { abort: AbortSignal.timeout(5_000) })
        .then(({ response }) => response, () => null);
      // Check ledger progress before looking up the digest. A node past the expiry epoch
      // with retained history can distinguish an absent transaction from an indexing delay.
      const expiredWithHistory = ledger?.epoch !== undefined && ledger.epoch > maxEpoch &&
        ledger.lowestAvailableCheckpoint !== undefined && ledger.lowestAvailableCheckpoint <= checkpoint;
      let settled;
      try {
        settled = await client.getTransaction({ digest, signal: AbortSignal.timeout(5_000) });
      } catch (error) {
        if (!expiredWithHistory || !(error instanceof TransactionError) || error.reason !== "notFound") {
          throw new Error(`Payment status is still unknown. Check transaction ${digest} before trying again.`);
        }
        payment.until = 0;
      }
      if (settled?.$kind === "Transaction") {
        payment.paid = digest;
        if (input.note) await saveNote(account.accountId, digest, input.note).catch(() => undefined);
        return { digest, recipient, amountMist: input.amountMist };
      }
      if (settled) payment.submission = undefined;
    }
    if (!payment || payment.until <= Date.now()) {
      if (payment && !input.approvalId) throw new TopUpApprovalRequired();
      await consumeApproval(input.approvalId ?? "", approvalHash(paymentApproval(recipient, input.amountMist)));
      payment = { until: Date.now() + 10 * 60_000 };
      topUps.set(key, payment);
    }

    const topUp = await client.waitForTransaction({ digest: input.digest, timeout: 30_000 });
    if (topUp.$kind !== "Transaction") throw new Error("The top-up failed on-chain, so nothing was sent.");

    const mcp = await connectWalletMcp(account);
    try {
      const prepared = await mcp.callTool({ name: "vault_spend", arguments: { amount: formatSuiAmount(input.amountMist), to: recipient } });
      const bytes = (prepared.structuredContent as { transactionBytes?: unknown } | undefined)?.transactionBytes;
      if (prepared.isError || typeof bytes !== "string") {
        const text = (prepared.content as { type: string; text?: string }[] | undefined)?.find((part) => part.type === "text")?.text ?? "";
        throw new Error(friendlyRefusal(text, await labelsFor(account.accountId).catch(() => ({}))));
      }
      const transactionBytes = fromBase64(bytes);
      const maxEpoch = TransactionDataBuilder.fromBytes(transactionBytes).expiration?.ValidDuring?.maxEpoch;
      if (maxEpoch == null) throw new Error("The prepared payment has no expiry epoch.");
      const { response: ledger } = await client.ledgerService.getServiceInfo({}, { abort: AbortSignal.timeout(5_000) });
      if (ledger.checkpointHeight === undefined) throw new Error("Could not verify the current checkpoint. Try sending again.");
      const submission = {
        digest: TransactionDataBuilder.getDigestFromBytes(transactionBytes),
        maxEpoch: BigInt(maxEpoch),
        checkpoint: ledger.checkpointHeight,
      };
      const approvedPayment = payment;
      const paid = await signAndSubmit(mcp, bytes, `topup-${randomUUID()}`, {
        onSubmitting: () => { approvedPayment.submission = submission; },
        onRefused: () => { approvedPayment.submission = undefined; },
      });
      approvedPayment.paid = paid;
      if (input.note) await saveNote(account.accountId, paid, input.note).catch(() => undefined);
      return { digest: paid, recipient, amountMist: input.amountMist };
    } finally {
      await mcp.close().catch(() => undefined);
    }
  } finally {
    activeTopUps.delete(key);
  }
}

function formatSuiAmount(mist: string): string {
  const value = BigInt(mist);
  const fraction = (value % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return `${value / 1_000_000_000n}${fraction ? `.${fraction}` : ""}`;
}

/**
 * Submits one plan payment through the isolated signer. The bytes are built here, from a plan
 * record that was itself read from the chain: exactly one spend_approved call on this account's
 * vault with this account's AgentCap. No passkey: the owner approved every payment up front by
 * signing the plan.
 */
async function submitPlanPayment(account: AccountContext, intentId: string): Promise<string> {
  const client = createSuiClient();
  const tx = new Transaction();
  tx.setSender(account.agentAddress);
  // The signer only signs transactions pinned to this chain and the current epoch window.
  const [{ chainIdentifier }, { systemState }] = await Promise.all([client.getChainIdentifier(), client.core.getCurrentSystemState()]);
  const epoch = BigInt(systemState.epoch);
  tx.setExpiration({
    ValidDuring: {
      chain: chainIdentifier,
      minEpoch: epoch.toString(),
      maxEpoch: (epoch + 1n).toString(),
      minTimestamp: null,
      maxTimestamp: null,
      nonce: randomBytes(4).readUInt32LE(),
    },
  });
  tx.moveCall({
    target: `${account.packageId}::spending_vault::spend_approved`,
    arguments: [tx.object(account.agentCapId), tx.object(account.vaultId), tx.pure.id(intentId), tx.object.clock()],
  });
  const bytes = toBase64(await tx.build({ client }));
  const mcp = await connectWalletMcp(account);
  try {
    return await signAndSubmit(mcp, bytes, `plan-${intentId.slice(2, 18)}-${Date.now()}`);
  } finally {
    await mcp.close().catch(() => undefined);
  }
}

/**
 * Simulates exact transaction bytes, writes the one-shot approval file the isolated signer
 * requires, and submits. `onSubmitting` runs just before submission, for callers that must not
 * retry once something may have reached the chain.
 */
async function signAndSubmit(
  mcp: Awaited<ReturnType<typeof connectWalletMcp>>,
  bytes: string,
  id: string,
  submission?: { onSubmitting: () => void; onRefused: () => void },
): Promise<string> {
  const directory = process.env.SUI_SIGNER_STATE_DIR;
  if (!directory || !path.isAbsolute(directory)) throw new Error("Configure the trusted backend SUI_SIGNER_STATE_DIR.");
  const info = await stat(directory);
  if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.()) {
    throw new Error("Signer state must be private and owned by the trusted backend user.");
  }
  const input = { network: "testnet", proposalId: id, transactionBytes: bytes, policyDecision: { id, allowed: true } };
  const simulation = await mcp.callTool({ name: "estimate_gas", arguments: { transactionBase64: bytes } });
  if (simulation.isError) throw new Error("The payment failed in simulation (the vault may be short or paused).");
  const approvals = path.join(directory, "approvals");
  await mkdir(approvals, { recursive: true, mode: 0o700 });
  const temp = path.join(approvals, `${id}.tmp`);
  await writeFile(temp, JSON.stringify({ ...input, expiresAtMs: Date.now() + 30_000 }), { mode: 0o600, flag: "wx" });
  await rename(temp, path.join(approvals, `${id}.json`));
  submission?.onSubmitting();
  const result = await mcp.callTool({ name: "execute_approved_transaction", arguments: input });
  const confirmation = result.structuredContent as { digest?: unknown; confirmed?: unknown; submissionStarted?: unknown } | undefined;
  if (result.isError || typeof confirmation?.digest !== "string") {
    if (result.isError && confirmation?.submissionStarted === false) submission?.onRefused();
    const detail = (result.content as { type: string; text?: string }[] | undefined)?.find((part) => part.type === "text")?.text ?? "";
    throw new Error(`The signer did not confirm the payment${detail ? ` (${detail.split("\n")[0].slice(0, 200)})` : ""}.`);
  }
  return confirmation.digest;
}

let running = false;

/** Runs every plan payment that is due. Safe to call often; one pass at a time. */
export async function runDuePlanPayments(now = Date.now()): Promise<{ paid: number; failed: number }> {
  if (running) return { paid: 0, failed: 0 };
  running = true;
  let paid = 0;
  let failed = 0;
  try {
    if ((await passkeyStatus()).revoked) return { paid, failed }; // Wallet locked: run nothing.
    for (const record of await listAccounts()) {
      if (record.status !== "active" || !record.vault) continue;
      const plans = await read(record.id, "plans");
      const due = plans.flatMap((plan) =>
        plan.payments
          .filter((payment) => payment.status === "scheduled" && Date.parse(payment.dueAt) <= now)
          .map((payment) => ({ plan, payment })),
      );
      if (due.length === 0) continue;
      const account = await contextFor(record);
      for (const { plan, payment } of due) {
        let update: Partial<typeof payment>;
        if (Date.parse(payment.expiresAt) <= now) {
          update = { status: "expired" };
        } else {
          try {
            const digest = await submitPlanPayment(account, payment.intentId);
            update = { status: "paid", digest };
            if (plan.note) await saveNote(record.id, digest, plan.note).catch(() => undefined);
            paid += 1;
          } catch (error) {
            // Leave it scheduled while its window is open so a short vault can be topped up; the
            // error shows on the dashboard. It expires on its own when the window closes.
            update = { error: error instanceof Error ? error.message : String(error) };
            failed += 1;
          }
        }
        await mutate(record.id, "plans", (all) => {
          const target = all.find((p) => p.id === plan.id)?.payments.find((p) => p.intentId === payment.intentId);
          if (target && target.status === "scheduled") Object.assign(target, update);
        });
      }
    }
  } finally {
    running = false;
  }
  return { paid, failed };
}
