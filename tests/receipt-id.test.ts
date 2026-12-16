// A literal run suffix collapses separate handoffs. Replaying a finish must not dispatch twice,
// and a conflicting payload must not silently disappear or expose the earlier event.
import assert from "node:assert/strict";
import { test } from "node:test";
import { rows } from "../kernel/evolve.ts";
import { readMessage, resultFrom } from "../worker/contract.ts";
import { setup } from "./helpers.ts";

setup("receipt-id");
const hub = await import("./hub.ts");
let claim = 0;
const take = () => hub.claimNext("w1", String(++claim));
function submit(id: string, summary: string) {
  hub.execute("runRule", ["巡检", "owner", { subject: "#7" }]);
  const job = take()!;
  const events = [{ id, type: "feedback.new", subject: "#7", summary }];
  const message = readMessage(["已核对", "```agent-autoloop", JSON.stringify({ events }), "```"].join("\n"));
  const { result, problem } = resultFrom(message, {});
  assert.equal(problem, undefined);
  assert.deepEqual(hub.finish(job.run, job.token, result).rejected, []);
  assert.ok(hub.finish(job.run, job.token, result).duplicate);
  return rows(hub.getView(), "cards", { run_id: job.run });
}

test("two marked receipts for one subject on the same day each hand off once", () => {
  const prefix = "check:7-2026-01-01-run";
  const warnings = [];
  for (const summary of ["版本甲", "版本乙"]) {
    warnings.push(...submit(prefix + "$AGENT_AUTOLOOP_RUN", summary));
    const next = take()!;
    assert.deepEqual(
      next?.context.events.map((e) => e.summary),
      [summary],
    );
    hub.finish(next.run, next.token, { outcome: "done" });
    assert.equal(take(), null);
  }
  assert.equal(warnings.length, 2);
  for (const card of warnings) {
    assert.match(card.text, /轮号/);
    assert.ok(hub.ingest("app", { id: prefix + card.run_id, type: "feedback.new" }).duplicate);
  }
});

test("stable ids remain idempotent and changed content is rejected without disclosing earlier data", () => {
  const id = "stable-$AGENT_AUTOLOOP_RUN_EXTRA";
  hub.ingest("app", { id, type: "feedback.new", subject: "#7", summary: "旧内容" });
  const first = take()!;
  hub.finish(first.run, first.token, { outcome: "done" });
  assert.deepEqual(submit(id, "旧内容"), []);
  hub.execute("runRule", ["巡检", "owner", { subject: "#7" }]);
  const job = take()!;
  const changed = hub.finish(job.run, job.token, {
    outcome: "done",
    events: [{ id, type: "feedback.new", subject: "#7", summary: "新内容" }],
  });
  assert.deepEqual(changed.rejected, [{ what: "events", reason: `事件「${id}」这个编号已经记过另一件事，这次没有记` }]);
  assert.equal(rows(hub.getView(), "cards", { run_id: job.run }).length, 0);
  assert.doesNotMatch(JSON.stringify(changed), /旧内容/);
  assert.equal(take(), null);
});
