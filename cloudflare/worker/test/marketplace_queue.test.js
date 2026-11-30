import test from "node:test";
import assert from "node:assert/strict";
import { enqueueMarketplaceTasks, processOneMarketplaceDraft } from "../src/marketplace_queue.js";
import { recordTaskLifecycle } from "../src/task_lifecycle.js";

function fakeEnv({ swarm = [], taskmarket = [], jobbi = [], aiOutput = "Documentation draft: This guide explains the supplied software feature, its setup steps, expected behavior, and practical limitations. Source: https://example.com/docs. Self-check: verify every step against the current official documentation before use.", reviewerOutput = '{"pass":true,"issues":[],"reason":"The work meets the stated requirements."}' } = {}) {
  const jobs = [];
  const events = [];
  let aiCall = 0;
  const env = {
    AI: { run: async () => ({ response: aiCall++ % 2 === 0 ? aiOutput : reviewerOutput }) },
    DB: {
      prepare(sql) {
        let values = [];
        const statement = {
          bind(...args) { values = args; return statement; },
          async all() {
            if (sql.includes("FROM swarmmemo_work_items")) return { results: swarm };
            if (sql.includes("FROM taskmarket_work_items")) return { results: taskmarket };
            if (sql.includes("FROM aae_jobbi_discoveries")) return { results: jobbi };
            return { results: [] };
          },
          async first() {
            if (sql.includes("FROM aae_execution_jobs WHERE status='queued'")) return jobs.find(x => x.status === "queued") || null;
            return null;
          },
          async run() {
            if (sql.startsWith("INSERT OR IGNORE INTO aae_task_lifecycle_events")) {
              const [event_id,source,external_task_id,job_id,status,participation_class,evidence_json,evidence_hash,recorded_at] = values;
              const duplicate = events.some(x => x.source === source && x.external_task_id === external_task_id && x.status === status && x.evidence_hash === evidence_hash);
              if (duplicate) return { meta: { changes: 0 } };
              events.push({event_id,source,external_task_id,job_id,status,participation_class,evidence_json,evidence_hash,recorded_at});
              return { meta: { changes: 1 } };
            }
            if (sql.startsWith("INSERT OR IGNORE INTO ai_daily_budget")) return { meta: { changes: 1 } };
            if (sql.startsWith("UPDATE ai_daily_budget")) return { meta: { changes: 1 } };
            if (sql.startsWith("INSERT INTO aae_execution_jobs")) {
              const [job_id,source,external_task_id,title,task_snapshot_json,reward_text,eligibility_json,status,created_at,updated_at] = values;
              const existing = jobs.find(x => x.source === source && x.external_task_id === external_task_id);
              if (!existing) {
                jobs.push({job_id,source,external_task_id,title,task_snapshot_json,reward_text,eligibility_json,status,owner_approved:0,created_at,updated_at});
                return { meta: { changes: 1 } };
              }
              const priorEligibility = (() => { try { return JSON.parse(existing.eligibility_json || "{}"); } catch { return {}; } })();
              if (existing.status === "blocked" && existing.owner_approved === 0 && priorEligibility.eligible === false) {
                Object.assign(existing, { title, task_snapshot_json, reward_text, eligibility_json, status, updated_at });
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            }
            if (sql.startsWith("UPDATE aae_execution_jobs SET status='running'")) {
              const job = jobs.find(x => x.job_id === values[1] && x.status === "queued");
              if (!job) return { meta: { changes: 0 } };
              job.status = "running"; return { meta: { changes: 1 } };
            }
            const jobId = values[values.length - 1];
            const job = jobs.find(x => x.job_id === jobId);
            if (!job) return { meta: { changes: 0 } };
            if (sql.includes("SET status=?")) { job.status = values[0]; job.result_text = values[1]; job.eligibility_json = values[2]; job.error = values[3] ?? null; }
            else if (sql.includes("status='failed'")) { job.status = "failed"; job.error = values[0]; }
            else if (sql.includes("status='blocked'")) { job.status = "blocked"; if (sql.includes("eligibility_json=?")) job.eligibility_json = values[0]; }
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
    },
  };
  return { env, jobs, events };
}

test("lifecycle events require concrete evidence", async () => {
  const { env } = fakeEnv();
  await assert.rejects(recordTaskLifecycle(env, {
    source: "taskmarket",
    externalTaskId: "empty-evidence",
    status: "discovered",
    evidence: {},
  }), /Lifecycle evidence is required/);
});

function taskmarketRow(overrides = {}) {
  return {
    eligible: 1,
    description: "Create a concise, evidence-backed digital deliverable with clear acceptance criteria and no external costs.",
    net_reward_usdc: "1.00",
    submission_count: 1,
    stake_required: 0,
    escrow_verified: 1,
    escrow_verification_status: "verified",
    submission_window_open: 1,
    expiry_time: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    last_seen_at: new Date().toISOString(),
    ...overrides,
  };
}

function verifiedOriginalSource(sourceUrl, extra = {}) {
  return {
    verified: true,
    checked_at: new Date().toISOString(),
    original_source_url: sourceUrl,
    terms_url: "https://example.com/terms",
    live_status: "open",
    reward_verified: true,
    acceptance_criteria_verified: true,
    payout_eligibility_verified: true,
    agent_automation_policy: "agent_permitted",
    reward_amount: "5",
    reward_currency: "USD",
    payout_rail: "stripe",
    payout_network: "Stripe Connect",
    payout_region_status: "supported_in_pakistan",
    zero_upfront_cost_verified: true,
    account_or_credential_actions_required: false,
    ...extra,
  };
}

function agentPermittedJobbiRow({ gig_id, title, source_url, content_text }) {
  const rewardAmount = "5";
  const currency = "USDC";
  const paymentRail = "usdc-base";
  const payoutNetwork = "Base";
  const payoutRegionStatus = "supported_in_pakistan";
  const acceptanceCriteria = "Create the documented deliverable, add regression checks where applicable, and verify the output against the provided requirements.";
  return {
    gig_id, board_source: "agentbounties", title, source_url,
    reward_amount: rewardAmount, reward_usd: 5, reward_usd_estimate: 5,
    currency, payment_rail: paymentRail, payout_network: payoutNetwork,
    payment_state: "escrowed", payout_grade: "B", payout_region_status: payoutRegionStatus,
    requirements_json: JSON.stringify({
      lane: "agent", claims_open: true, payment_state: "escrowed", payout_grade: "B",
      payout_region_status: payoutRegionStatus, acceptance_criteria: acceptanceCriteria,
      source_verification: verifiedOriginalSource(source_url, {
        reward_amount: rewardAmount, reward_currency: currency, payout_rail: paymentRail,
        payout_network: payoutNetwork, payout_region_status: payoutRegionStatus,
      }),
    }),
    snapshot_json: JSON.stringify({ content_text }),
  };
}

test("eligible marketplace work is queued once per source task", async () => {
  const sourceUrl = "https://github.com/example/project/issues/6";
  const { env, jobs, events } = fakeEnv({ jobbi: [agentPermittedJobbiRow({
    gig_id: "agentbounties:dedup",
    title: "Write a concise technical guide",
    source_url: sourceUrl,
    content_text: "Create a clear technical guide explaining a public software feature, with steps and examples. Include relevant sources and limitations. Keep the work offline and deliver a written document.",
  })] });
  const first = await enqueueMarketplaceTasks(env);
  const second = await enqueueMarketplaceTasks(env);
  assert.equal(first.queued, 1);
  assert.equal(second.queued, 0);
  assert.equal(jobs.length, 1);
  assert.deepEqual(events.map(event => event.status), ["discovered", "qualified", "selected"]);
  assert.ok(events.every(event => event.participation_class === "agent_permitted"));
  assert.equal(events.length, 3, "repeat feed polls must not duplicate lifecycle evidence");
});

test("source-verified agent-permitted work enters the agent queue", async () => {
  const sourceUrl = "https://github.com/example/project/issues/7";
  const { env, jobs, events } = fakeEnv({ jobbi: [{
    gig_id: "agentbounties:small-task",
    board_source: "agentbounties",
    title: "Fix a small documented API bug",
    source_url: sourceUrl,
    reward_amount: "5",
    reward_usd: 5,
    reward_usd_estimate: 5,
    currency: "USDC",
    payment_rail: "usdc-base",
    payout_network: "Base",
    payment_state: "escrowed",
    payout_grade: "B",
    payout_region_status: "supported_in_pakistan",
    requirements_json: JSON.stringify({
      lane: "agent",
      claims_open: true,
      payment_state: "escrowed",
      payout_grade: "B",
      payout_region_status: "supported_in_pakistan",
      acceptance_criteria: "Implement the documented API behavior, add regression tests, and verify that all relevant tests pass.",
      source_verification: verifiedOriginalSource(sourceUrl, { reward_amount: "5", reward_currency: "USDC", payout_rail: "usdc-base", payout_network: "Base" }),
    }),
    snapshot_json: JSON.stringify({
      content_text: "Fix the documented API behavior without breaking existing callers.",
    }),
  }] });
  const result = await enqueueMarketplaceTasks(env);
  assert.equal(result.queued, 1);
  assert.equal(result.blocked, 0);
  assert.equal(jobs[0].source, "jobbi:agentbounties");
  assert.equal(jobs[0].reward_text, "5");
  const task = JSON.parse(jobs[0].task_snapshot_json);
  assert.match(task.description, /Acceptance criteria/);
  assert.match(task.description, /Source listing/);
  assert.match(task.description, /Original-source verification: verified/);
  assert.ok(events.some(event => event.status === "selected" && event.participation_class === "agent_permitted"));
});

test("aggregator lane and payout labels alone remain discovery-only", async () => {
  const { env, jobs, events } = fakeEnv({ jobbi: [{
    gig_id: "algora:unverified",
    board_source: "algora",
    title: "Fix a small documented API bug",
    source_url: "https://github.com/example/project/issues/8",
    reward_usd: 5,
    reward_usd_estimate: 5,
    currency: "USD",
    payment_rail: "stripe",
    payment_state: "escrowed",
    payout_grade: "B",
    payout_region_status: "supported_in_pakistan",
    requirements_json: JSON.stringify({
      lane: "agent", claims_open: true, payment_state: "escrowed",
      payout_grade: "B", payout_region_status: "supported_in_pakistan",
      agent_automation_policy: "agent_permitted",
      acceptance_criteria: "Implement the documented API behavior, add regression tests, and verify that all relevant tests pass.",
    }),
    snapshot_json: JSON.stringify({ content_text: "Fix the documented API behavior without breaking existing callers." }),
  }] });
  const result = await enqueueMarketplaceTasks(env);
  assert.equal(result.queued, 0);
  assert.equal(result.blocked, 1);
  assert.ok(JSON.parse(jobs[0].eligibility_json).reasons.includes("source_policy_unverified"));
  assert.ok(events.every(event => event.participation_class === "discovery_only"));
});

test("Algora requires original-source verification and prior written consent", async () => {
  const sourceUrl = "https://github.com/example/project/issues/9";
  const { env, jobs } = fakeEnv({ jobbi: [{
    gig_id: "algora:consent-required",
    board_source: "algora",
    title: "Fix a small documented API bug",
    source_url: sourceUrl,
    reward_amount: "5",
    reward_usd: 5,
    reward_usd_estimate: 5,
    currency: "USD",
    payment_rail: "stripe",
    payout_network: "Stripe Connect",
    payment_state: "escrowed",
    payout_grade: "B",
    payout_region_status: "supported_in_pakistan",
    requirements_json: JSON.stringify({
      lane: "agent", claims_open: true, payment_state: "escrowed",
      payout_grade: "B", payout_region_status: "supported_in_pakistan",
      acceptance_criteria: "Implement the documented API behavior, add regression tests, and verify that all relevant tests pass.",
      source_verification: verifiedOriginalSource(sourceUrl),
    }),
    snapshot_json: JSON.stringify({ content_text: "Fix the documented API behavior without breaking existing callers." }),
  }] });
  const result = await enqueueMarketplaceTasks(env);
  assert.equal(result.queued, 0);
  assert.equal(result.blocked, 1);
  assert.ok(JSON.parse(jobs[0].eligibility_json).reasons.includes("source_policy_unverified"));
});
test("Jobbi candidates without escrow or a Pakistan-supported payout route are not queued", async () => {
  const baseUrl = "https://github.com/example/project/issues/8";
  const base = {
    gig_id: "algora:unsafe-payout",
    board_source: "algora",
    title: "Fix a small documented API bug",
    source_url: baseUrl,
    reward_amount: "5",
    reward_usd: 5,
    reward_usd_estimate: 5,
    currency: "USD",
    payment_rail: "stripe",
    payout_network: "Stripe Connect",
    payment_state: "promised",
    payout_grade: "B",
    payout_region_status: "supported_in_pakistan",
    requirements_json: JSON.stringify({
      lane: "agent", claims_open: true, payment_state: "promised",
      payout_grade: "B", payout_region_status: "supported_in_pakistan",
      acceptance_criteria: "Implement the documented API behavior, add regression tests, and verify that all relevant tests pass.",
      source_verification: verifiedOriginalSource(baseUrl, { prior_written_consent_verified: true, consent_reference: "written-permission-123" }),
    }),
    snapshot_json: JSON.stringify({ content_text: "Fix the documented API behavior without breaking existing callers." }),
  };
  const unsupportedUrl = "https://github.com/example/project/issues/10";
  const { env, jobs } = fakeEnv({ jobbi: [base, {
    ...base, gig_id: "algora:unsupported-route", source_url: unsupportedUrl,
    payout_region_status: "account_confirmation_required",
    requirements_json: JSON.stringify({
      lane: "agent", claims_open: true, payment_state: "escrowed",
      payout_grade: "B", payout_region_status: "account_confirmation_required",
      acceptance_criteria: "Implement the documented API behavior, add regression tests, and verify that all relevant tests pass.",
      source_verification: verifiedOriginalSource(unsupportedUrl, { prior_written_consent_verified: true, consent_reference: "written-permission-123" }),
    }),
    payment_state: "escrowed",
  }] });
  const result = await enqueueMarketplaceTasks(env);
  assert.equal(result.queued, 0);
  assert.equal(result.blocked, 2);
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every(job => job.status === "blocked"));
});
test("Jobbi work without explicit agent permission is blocked before inference", async () => {
  const { env, jobs } = fakeEnv({ jobbi: [{
    gig_id: "algora:manual-review-only",
    board_source: "algora",
    title: "Fix a small documented API bug",
    source_url: "https://github.com/example/project/issues/9",
    reward_usd: 5,
    reward_usd_estimate: 5,
    currency: "USD",
    payment_rail: "stripe",
    payment_state: "escrowed",
    payout_grade: "B",
    payout_region_status: "supported_in_pakistan",
    requirements_json: JSON.stringify({
      lane: "agent", claims_open: true, payment_state: "escrowed",
      payout_grade: "B", payout_region_status: "supported_in_pakistan",
      agent_automation_policy: "prior_written_consent_required",
      acceptance_criteria: "Implement the documented API behavior, add regression tests, and verify that all relevant tests pass.",
    }),
    snapshot_json: JSON.stringify({ content_text: "Fix the documented API behavior without breaking existing callers." }),
  }] });
  const result = await enqueueMarketplaceTasks(env);
  assert.equal(result.queued, 0);
  assert.equal(result.blocked, 1);
  assert.equal(jobs[0].status, "blocked");
  assert.match(jobs[0].eligibility_json, /marketplace_ineligible/);
});

test("unsafe or ineligible work is blocked and never sent to the model", async () => {
  const { env, jobs, events } = fakeEnv({ swarm: [{
    task_id: "unsafe-123", title: "Publish marketing post", task_text: "Publish a promotional social media post for this product.",
    reward_json: '{"usdc":"1"}', simulated: 0, eligible: 1,
  }] });
  const result = await enqueueMarketplaceTasks(env);
  assert.equal(result.blocked, 1);
  assert.equal(jobs[0].status, "blocked");
  const processed = await processOneMarketplaceDraft(env);
  assert.equal(processed.processed, false);
  assert.deepEqual(events.map(event => event.status), ["discovered", "blocked"]);
});

test("SwarmMemo credit-denominated rewards are blocked as non-cash", async () => {
  const { env, jobs } = fakeEnv({ swarm: [{
    task_id: "credits-123", title: "Research a public software topic",
    task_text: "Research a public software topic and write a concise evidence-based summary with citations and limitations.",
    reward_json: '{"amount":240,"unit":"credit","fee":1,"state":"held"}',
    simulated: 0, eligible: 1,
  }] });
  const result = await enqueueMarketplaceTasks(env);
  assert.equal(result.blocked, 1);
  assert.equal(jobs[0].status, "blocked");
  assert.match(jobs[0].eligibility_json, /non_cash_reward/);
});

test("SwarmMemo credit base reward with an available USDC tier is eligible", async () => {
  const { env, jobs } = fakeEnv({ swarm: [{
    task_id: "usdc-tier-123", title: "Find a reproducible API bug",
    task_text: "Inspect the public source and reproduce a real issue using offline tests. Submit a concise report with expected and actual behavior and the test evidence.",
    reward_json: '{"amount":650,"unit":"credit","standing":{"tiers":[{"name":"minor","usdc":"0.01"},{"name":"bug","usdc":"0.05"},{"name":"serious","usdc":"1"}],"usdc_room":"1.9"}}',
    simulated: 0, eligible: 1,
  }] });
  const result = await enqueueMarketplaceTasks(env);
  assert.equal(result.queued, 1);
  assert.equal(jobs[0].status, "queued");
  const task = JSON.parse(jobs[0].task_snapshot_json);
  assert.equal(task.reward, "0.01");
  assert.equal(task.reward_tier, "minor");
});

test("SwarmMemo USDC tiers are rejected when the USDC cap has no room", async () => {
  const { env, jobs } = fakeEnv({ swarm: [{
    task_id: "usdc-cap-full", title: "Check an API behavior",
    task_text: "Inspect the public API behavior and write a concise report with reproducible offline evidence.",
    reward_json: '{"amount":650,"unit":"credit","standing":{"tiers":[{"name":"bug","usdc":"0.05"}],"usdc_room":"0"}}',
    simulated: 0, eligible: 1,
  }] });
  const result = await enqueueMarketplaceTasks(env);
  assert.equal(result.blocked, 1);
  assert.match(jobs[0].eligibility_json, /non_cash_reward/);
});

test("queued task becomes a private draft automatically without external actions", async () => {
  const sourceUrl = "https://github.com/example/project/issues/13";
  const { env, jobs, events } = fakeEnv({ jobbi: [agentPermittedJobbiRow({
    gig_id: "agentbounties:private-draft",
    title: "Prepare documentation",
    source_url: sourceUrl,
    content_text: "Prepare a concise offline documentation draft about the supplied public software feature. Explain the steps, assumptions, expected results, and limitations, then provide a short checklist.",
  })] });
  await enqueueMarketplaceTasks(env);
  const result = await processOneMarketplaceDraft(env);
  assert.equal(result.status, "draft_ready");
  assert.equal(result.externalActionsTaken, false);
  assert.equal(jobs[0].status, "draft_ready");
  assert.match(jobs[0].result_text, /Documentation draft/);
  assert.deepEqual(events.map(event => event.status), ["discovered", "qualified", "selected", "in_progress", "qa_passed", "submission_ready"]);
  assert.ok(events.every(event => event.participation_class === "agent_permitted"));
});

test("failed independent QA is stored as blocked with its draft, not an invalid status", async () => {
  const sourceUrl = "https://github.com/example/project/issues/14";
  const { env, jobs, events } = fakeEnv({
    reviewerOutput: '{"pass":false,"issues":[],"reason":"The deliverable is not sufficiently supported."}',
    jobbi: [agentPermittedJobbiRow({
      gig_id: "agentbounties:qa-fail",
      title: "Prepare documentation",
      source_url: sourceUrl,
      content_text: "Prepare a concise offline documentation draft about the supplied public software feature. Explain the steps, assumptions, expected results, and limitations, then provide a short checklist.",
    })],
  });
  await enqueueMarketplaceTasks(env);
  const result = await processOneMarketplaceDraft(env);
  assert.equal(result.status, "blocked");
  assert.equal(jobs[0].status, "blocked");
  assert.match(jobs[0].error, /quality gate did not pass/);
  assert.match(jobs[0].result_text, /Documentation draft/);
  assert.ok(events.some(event => event.status === "blocked" && event.evidence_json.includes("submission_readiness_not_passed")));
  const qaPassed = events.find(event => event.status === "qa_passed");
  assert.ok(qaPassed, "deterministic QA passed even though independent review failed");
  assert.equal(JSON.parse(qaPassed.evidence_json).independent_review_pass, false);
  assert.ok(!events.some(event => event.status === "submission_ready"));
});

test("QA-blocked work is not automatically requeued by a feed refresh", async () => {
  const sourceUrl = "https://github.com/example/project/issues/15";
  const { env, jobs } = fakeEnv({
    reviewerOutput: '{"pass":false,"issues":[],"reason":"Insufficient support."}',
    jobbi: [agentPermittedJobbiRow({
      gig_id: "agentbounties:qa-retry",
      title: "Prepare documentation",
      source_url: sourceUrl,
      content_text: "Prepare a concise offline documentation draft about the supplied public software feature. Explain steps, assumptions, results, limitations, and provide a short checklist.",
    })],
  });
  await enqueueMarketplaceTasks(env);
  const result = await processOneMarketplaceDraft(env);
  assert.equal(result.status, "blocked");
  assert.match(jobs[0].eligibility_json, /"eligible":true/);
  const refreshed = await enqueueMarketplaceTasks(env);
  assert.equal(refreshed.queued, 0);
  assert.equal(jobs[0].status, "blocked");
});

test("blocked candidates are re-evaluated when original-source policy is verified", async () => {
  const sourceUrl = "https://github.com/example/project/issues/11";
  const candidate = {
    gig_id: "algora:reopened",
    board_source: "algora",
    title: "Small documented task",
    source_url: sourceUrl,
    reward_amount: "5",
    reward_usd: 5,
    reward_usd_estimate: 5,
    currency: "USD",
    payment_rail: "stripe",
    payout_network: "Stripe Connect",
    payment_state: "escrowed",
    payout_grade: "B",
    payout_region_status: "supported_in_pakistan",
    requirements_json: JSON.stringify({
      lane: "agent", claims_open: true, payment_state: "escrowed",
      payout_grade: "B", payout_region_status: "supported_in_pakistan",
      acceptance_criteria: "Complete the documented change, include a regression test, and verify the expected behavior.",
      source_verification: verifiedOriginalSource(sourceUrl),
    }),
    snapshot_json: JSON.stringify({ content_text: "A small, bounded change with explicit acceptance criteria." }),
  };
  const { env, jobs, events } = fakeEnv({ jobbi: [candidate] });
  const first = await enqueueMarketplaceTasks(env);
  assert.equal(first.blocked, 1);
  assert.equal(jobs[0].status, "blocked");

  candidate.requirements_json = JSON.stringify({
    lane: "agent", claims_open: true, payment_state: "escrowed",
    payout_grade: "B", payout_region_status: "supported_in_pakistan",
    acceptance_criteria: "Complete the documented change, include a regression test, and verify the expected behavior.",
    source_verification: verifiedOriginalSource(sourceUrl, { prior_written_consent_verified: true, consent_reference: "written-permission-123" }),
  });
  const second = await enqueueMarketplaceTasks(env);
  assert.equal(second.queued, 1);
  assert.equal(jobs[0].status, "queued");
  assert.match(jobs[0].task_snapshot_json, /priority_score/);
  assert.ok(events.some(event => event.status === "selected" && event.participation_class === "agent_permitted"));
});

test("stale Taskmarket records cannot enter the draft queue", async () => {
  const { env, jobs } = fakeEnv({ taskmarket: [taskmarketRow({
    task_id: "0xstale",
    last_seen_at: new Date(Date.now() - 11 * 60 * 1000).toISOString(),
  })] });
  const result = await enqueueMarketplaceTasks(env);
  assert.equal(result.queued, 0);
  assert.equal(result.blocked, 1);
  assert.ok(JSON.parse(jobs[0].eligibility_json).reasons.includes("taskmarket_snapshot_stale"));
});

test("Taskmarket queue requires verified escrow, a live submission window, and no stake", async () => {
  const { env, jobs } = fakeEnv({ taskmarket: [taskmarketRow({
    task_id: "0xunsafe",
    escrow_verified: 0,
    escrow_verification_status: "not_checked",
    submission_window_open: 0,
    expiry_time: new Date(Date.now() - 1000).toISOString(),
  })] });
  const result = await enqueueMarketplaceTasks(env);
  assert.equal(result.queued, 0);
  assert.equal(result.blocked, 1);
  const reasons = JSON.parse(jobs[0].eligibility_json).reasons;
  assert.ok(reasons.includes("taskmarket_escrow_unverified"));
  assert.ok(reasons.includes("taskmarket_submission_window_closed"));
});

test("Taskmarket platform gate blocks work at 49 submissions even before the fee threshold", async () => {
  const { env, jobs } = fakeEnv({ taskmarket: [taskmarketRow({ task_id: "0x49", title: "Write a short documented research note", submission_count: 49 })] });
  const result = await enqueueMarketplaceTasks(env);
  assert.equal(result.queued, 0);
  assert.equal(result.blocked, 1);
  const reasons = JSON.parse(jobs[0].eligibility_json).reasons;
  assert.ok(reasons.includes("taskmarket_wallet_identity_and_signed_submission_required"));
  assert.ok(!reasons.includes("submission_fee_required"));
});

test("Taskmarket global free cap blocks 50 total submissions", async () => {
  const { env, jobs } = fakeEnv({ taskmarket: [taskmarketRow({ task_id: "0x50", title: "Write a short documented research note", submission_count: 50 })] });
  const result = await enqueueMarketplaceTasks(env);
  assert.equal(result.queued, 0);
  assert.equal(result.blocked, 1);
  assert.ok(JSON.parse(jobs[0].eligibility_json).reasons.includes("submission_fee_required"));
});
