// A damaged final output is a failed round, not a done one: the hub must keep it retryable, emit no event from it, and
// raise the failing card when the same damage keeps coming back. Failure cases: the failure is accepted as done, leaves
// the run stuck, sends an event from the damaged receipt, or stays silent through the third failure.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { at, setup } from "./helpers.ts";

const home = setup("damaged-output");
const fixture = JSON.parse(readFileSync(process.env.AGENT_AUTOLOOP_RULES!, "utf8"));
const rule = fixture.rules.find((entry: { name: string }) => entry.name === "意见");
rule.emits = { source: "app", types: ["feedback.new"] };
const rulesFile = join(home, "rules.json");
writeFileSync(rulesFile, JSON.stringify(fixture));
process.env.AGENT_AUTOLOOP_RULES = rulesFile;
const hub = await import("./hub.ts");
const { all, one } = await import("./storage.ts");

test("a damaged-output failure retries with backoff, emits nothing, and alerts on the third failure", () => {
  const error = "模型收尾输出损坏：[reasoning unavailable]</｜DSML｜ calls>";
  hub.ingest("app", { id: "damaged:1", type: "feedback.new", subject: "#1", summary: "触发" }, at(0));
  let now = at(1);
  const first = hub.claimNext("w1", "claim-damaged-1", now)!;
  assert.deepEqual(hub.finish(first.run, first.token, { outcome: "failed", error }, now + 1000).rejected, []);
  const row = () =>
    one<{
      state: string;
      attempts: number;
      error: string | null;
      not_before: string;
    }>("SELECT state, attempts, error, not_before FROM runs WHERE id = ?", [first.run])!;
  const afterFirst = row();
  assert.deepEqual([afterFirst.state, afterFirst.attempts, afterFirst.error], ["queued", 1, error]);
  assert.ok(Date.parse(afterFirst.not_before) > now + 1000, "it waits before retrying");
  assert.deepEqual(
    all<{ key: string }>("SELECT key FROM events WHERE source = 'app' ORDER BY id"),
    [{ key: "damaged:1" }],
    "a failed receipt emits no event",
  );

  let retrying = afterFirst;
  for (let attempt = 2; attempt <= 3; attempt++) {
    now = Date.parse(retrying.not_before) + 1000;
    const next = hub.claimNext("w1", `claim-damaged-${attempt}`, now)!;
    assert.equal(next.run, first.run);
    hub.finish(next.run, next.token, { outcome: "failed", error }, now + 1000);
    retrying = row();
  }
  assert.deepEqual([retrying.state, retrying.attempts, retrying.error], ["queued", 3, error]);
  const card = one<{ title: string; text: string }>("SELECT title, text FROM cards WHERE key = ?", [
    `run:${first.run}:failing`,
  ]);
  assert.ok(card, "the third failure raises a card the owner can see");
  assert.match(card.text, /模型收尾输出损坏/);
  assert.match(card.text, /reasoning unavailable/);
});
