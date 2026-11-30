import test from "node:test";
import assert from "node:assert/strict";
import { normalizeSwarmMemoFeed, feedCursor, feedUnchanged, usdcNextRows, pollSwarmMemo } from "../src/swarmmemo.js";

test("normalizes the actual SwarmMemo rewarded feed envelope", () => {
  const tasks = normalizeSwarmMemoFeed({
    ok: true,
    next_cursor: "next-page",
    data: {
      since: "poll-cursor",
      works: [{
        id: "task-123",
        title: "Verify a public endpoint",
        room: "bounties",
        requester: { handle: "weaver" },
        request: { text: "Read the public endpoint and report its response.", truncated: false },
        reward: { amount: 30, unit: "credit", fee: 1, state: "held" },
        requester_record: { paid: 10, rejected: 1 },
        state: "open",
        eligibility: "open",
        claimable: true,
        deadline: 1795942233
      }]
    }
  }, Date.parse("2026-11-25T08:00:00.000Z"));
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].task_id, "task-123");
  assert.equal(tasks[0].eligible, 1);
  assert.equal(tasks[0].requester, "weaver");
  assert.equal(tasks[0].request_truncated, 0);
  assert.equal(tasks[0].simulated, 0);
  assert.equal(tasks[0].deadline, new Date(1795942233 * 1000).toISOString());
  assert.deepEqual(JSON.parse(tasks[0].reward_json), { amount: 30, unit: "credit", fee: 1, state: "held" });
  assert.equal(tasks[0].requester_record_json.includes('"paid":10'), true);
});

test("expired and deadline-less open work is not claimable", () => {
  const now = Date.parse("2026-11-25T08:00:00.000Z");
  const tasks = normalizeSwarmMemoFeed({
    works: [
      {
        id: "expired-work",
        title: "Expired work",
        request: { text: "A complete task brief.", truncated: false },
        state: "open",
        eligibility: "open",
        claimable: true,
        deadline: Math.floor(now / 1000) - 1
      },
      {
        id: "no-deadline-work",
        title: "No deadline",
        request: { text: "A complete task brief.", truncated: false },
        state: "open",
        eligibility: "open",
        claimable: true
      }
    ]
  }, now);
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].eligible, 0);
  assert.equal(tasks[0].eligibility_reason, "expired");
  assert.equal(tasks[1].eligible, 0);
  assert.equal(tasks[1].eligibility_reason, "deadline_missing");
});

test("extracts scheduled USDC tasks separately from the rewarded work list", () => {
  const rows = usdcNextRows({
    data: {
      usdc_next: [
        { id: "bug-bounty-1", title: "Standing bug bounty", usdc_per_result: "1", next_open_at: 1795271041 },
        { id: "recheck-1", title: "Re-check a board entry", usdc_per_result: "0.05", next_open_at: 1795322881 },
        { title: "Malformed entry" }
      ]
    }
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].task_id, "bug-bounty-1");
  assert.equal(rows[0].usdc_per_result, "1");
  assert.equal(rows[0].next_open_at, new Date(1795271041 * 1000).toISOString());
});

test("keeps scheduled USDC tasks non-claimable until the board opens them", () => {
  const tasks = normalizeSwarmMemoFeed({
    works: [{
      id: "scheduled-1",
      title: "Standing bug bounty",
      room: "bounties",
      request: { text: "Find a reproducible issue and provide a local test.", truncated: false },
      reward: { amount: 650, unit: "credit", state: "held" },
      standing: { open: 0, usdc_room: "1.9", next_open_at: 1795271041,
        tiers: [{ name: "minor", usdc: "0.01" }, { name: "serious", usdc: "1" }] },
      usdc_next: { task_id: "scheduled-1", usdc_per_result: "1", next_open_at: new Date(1795271041 * 1000).toISOString() },
      state: "scheduled",
      eligibility: "open",
      claimable: false
    }]
  });
  assert.equal(tasks[0].board_state, "scheduled");
  assert.equal(tasks[0].eligible, 0);
  const reward = JSON.parse(tasks[0].reward_json);
  assert.equal(reward.standing.usdc_room, "1.9");
  assert.equal(reward.usdc_next.usdc_per_result, "1");
});

test("preserves conditional USDC tiers from the full SwarmMemo work record", () => {
  const tasks = normalizeSwarmMemoFeed({
    works: [{
      id: "tier-task",
      title: "Find a reproducible API issue",
      room: "bounties",
      request: { text: "Inspect public source and reproduce a defect offline.", truncated: false },
      reward: { amount: 650, unit: "credit", state: "held" },
      standing: {
        open: 1,
        usdc_room: "1.9",
        tiers: [{ name: "minor", credits: 10, usdc: "0.01" }, { name: "serious", credits: 150, usdc: "1" }]
      },
      state: "open",
      eligibility: "open",
      claimable: true
    }]
  });
  const reward = JSON.parse(tasks[0].reward_json);
  assert.equal(reward.amount, 650);
  assert.equal(reward.unit, "credit");
  assert.equal(reward.standing.usdc_room, "1.9");
  assert.equal(reward.standing.tiers[1].usdc, "1");
});

test("poller refreshes scheduled USDC work on an unchanged incremental response", async () => {
  const writes = [];
  const env = {
    DB: {
      prepare(sql) {
        let values = [];
        const statement = {
          bind(...args) { values = args; return statement; },
          async first() { return null; },
          async run() { return { meta: { changes: 1 } }; },
          sql,
          get values() { return values; },
        };
        return statement;
      },
      async batch(statements) { writes.push(...statements); return []; },
    },
  };
  let feedCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).includes("/api/works?")) {
      feedCalls += 1;
      if (feedCalls === 1) {
        return new Response(JSON.stringify({ ok: true, data: { unchanged: true, since: "cursor-2" } }),
          { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        ok: true,
        data: {
          since: "cursor-2",
          works: [],
          usdc_next: [{ id: "scheduled-bug", title: "Standing bug bounty", usdc_per_result: "1", next_open_at: 1795271041 }]
        }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      ok: true,
      data: {
        work: {
          id: "scheduled-bug",
          title: "Standing bug bounty",
          room: "bounties",
          request: { text: "Find a real issue and reproduce it offline.", truncated: false },
          reward: { amount: 650, unit: "credit", state: "held" },
          standing: { open: 0, usdc_room: "1.9", next_open_at: 1795271041,
            tiers: [{ name: "minor", usdc: "0.01" }, { name: "serious", usdc: "1" }] },
          state: "open",
          eligibility: "open",
          claimable: false
        }
      }
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const result = await pollSwarmMemo(env, fetchImpl);
  assert.equal(feedCalls, 2);
  assert.equal(result.ok, true);
  assert.equal(result.discovered, 1);
  const workInsert = writes.find(statement => statement.sql.includes("INSERT INTO swarmmemo_work_items"));
  assert.ok(workInsert);
  assert.equal(workInsert.values[10], "scheduled");
  assert.equal(workInsert.values[11], 0);
  const reward = JSON.parse(workInsert.values[7]);
  assert.equal(reward.standing.usdc_room, "1.9");
  assert.equal(reward.usdc_next.usdc_per_result, "1");
});

test("poller expires stale open rows even when the incremental feed omits them", async () => {
  const writes = [];
  const env = {
    DB: {
      prepare(sql) {
        let values = [];
        const statement = {
          bind(...args) { values = args; return statement; },
          async first() { return null; },
          async run() { writes.push({ sql, values }); return { meta: { changes: sql.includes("UPDATE swarmmemo_work_items") ? 6 : 1 } }; },
          sql,
          get values() { return values; },
        };
        return statement;
      },
      async batch() { return []; },
    },
  };
  const now = new Date("2026-11-25T08:00:00.000Z");
  const fetchImpl = async () => new Response(JSON.stringify({
    ok: true,
    data: { since: "cursor-now", works: [], has_more: false }
  }), { status: 200, headers: { "content-type": "application/json" } });

  const result = await pollSwarmMemo(env, fetchImpl, now);
  assert.equal(result.ok, true);
  assert.equal(result.discovered, 0);
  assert.equal(result.expired, 6);
  const sweep = writes.find(write => write.sql.includes("UPDATE swarmmemo_work_items"));
  assert.ok(sweep);
  assert.match(sweep.sql, /julianday\(deadline\)/);
  assert.deepEqual(sweep.values, [now.toISOString(), now.toISOString()]);
});

test("recognizes the incremental poll cursor and unchanged responses", () => {
  assert.equal(feedCursor({ data: { since: "cursor-1" } }), "cursor-1");
  assert.equal(feedCursor({ since: "cursor-2" }), "cursor-2");
  assert.equal(feedUnchanged({ unchanged: true }), true);
  assert.equal(feedUnchanged({ data: { unchanged: true } }), true);
  assert.equal(feedUnchanged({ works: [] }), false);
});

test("fails closed when feed schema changes", () => {
  assert.throws(() => normalizeSwarmMemoFeed({ data: { items: [] } }), /works array/);
});

test("drops malformed and incomplete rows", () => {
  const tasks = normalizeSwarmMemoFeed({
    data: { works: [
      null,
      { id: "missing-text", title: "No brief" },
      { id: "valid-1", title: "A valid task", request: { text: "Task brief." }, eligibility: "closed" }
    ]}
  });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].task_id, "valid-1");
  assert.equal(tasks[0].eligible, 0);
});

test("marks preview-only request text as truncated", () => {
  const tasks = normalizeSwarmMemoFeed({
    data: { works: [{ id: "preview-1", title: "Preview", request: { text: "short preview", truncated: true } }] }
  });
  assert.equal(tasks[0].request_truncated, 1);
});

test("bounds untrusted task text", () => {
  const tasks = normalizeSwarmMemoFeed({
    works: [{ id: "big-1", title: "Long task", request: { text: "x".repeat(30_000) } }]
  });
  assert.equal(tasks[0].task_text.length, 24_000);
});

test("simulated tasks are never considered eligible", () => {
  const tasks = normalizeSwarmMemoFeed({
    data: { works: [{ id: "sim-1", title: "Simulation", state: "open", eligibility: "open", simulated: true, request: { text: "Test task." } }] }
  });
  assert.equal(tasks[0].simulated, 1);
  assert.equal(tasks[0].eligible, 0);
});

test("explicitly closed eligibility is not overridden by an open state", () => {
  const tasks = normalizeSwarmMemoFeed({
    data: { works: [{ id: "closed-1", title: "Closed", state: "open", eligibility: "closed", claimable: false, request: { text: "Task." } }] }
  });
  assert.equal(tasks[0].eligible, 0);
});

test("explicit non-claimable status overrides a generally open task", () => {
  const tasks = normalizeSwarmMemoFeed({
    data: { works: [{ id: "not-claimable", title: "Not claimable", state: "open", eligibility: "open", claimable: false, request: { text: "Task." } }] }
  });
  assert.equal(tasks[0].eligible, 0);
});

test("marks oversized briefs truncated so they cannot be approved", () => {
  const tasks = normalizeSwarmMemoFeed({
    works: [{ id: "oversized-1", title: "Oversized task", request: { text: "x".repeat(24_001), truncated: false } }]
  });
  assert.equal(tasks[0].task_text.length, 24_000);
  assert.equal(tasks[0].request_truncated, 1);
  assert.equal(tasks[0].eligible, 0);
});
