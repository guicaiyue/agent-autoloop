// A give-up card belongs to the round that gave up, not to the rule for ever: failure cases — the card stays open after the
// rule runs again, a round that runs again leaves two open, the card of the round that just gave up is the one closed, or a
// rule that runs in parallel has one subject's round clear another subject's card, or a round coming back late, older than
// the one that gave up, clears that newer round's card, or the rule is deleted or renamed and no round of it is left to
// close the card, or a rule that is still there has its cards closed as if it were gone.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decide } from "../kernel/decide.ts";
import { empty, evolve, rows, type Fact, type Row } from "../kernel/evolve.ts";
import { parseRules } from "../protocol/rules.ts";
import { invariants } from "../sim/invariants.ts";

const env = { secret: "give-up", publicUrl: "https://hub.test" };
const fixture = JSON.parse(readFileSync(new URL("./rules.fixture.json", import.meta.url), "utf8"));
// 巡检 comes round every five minutes by itself: the round that gives up and the one after it are both the clock's, as in
// the report, so a rule that keeps running needs no event from outside to show the old card wrong. 意见 runs in parallel,
// where every event's subject is a thread of its own.
const rules = parseRules(
  JSON.stringify({
    ...fixture,
    rules: fixture.rules.filter((rule: { name: string }) => ["巡检", "意见"].includes(rule.name)),
  }),
  0,
  "UTC",
);
const MINUTE = 60_000;
/** Failures in a row after which a round gives up, each after the wait the one before set. */
const ATTEMPTS = 10;
const at = (minutes: number) => Date.parse("2026-10-18T02:00:00.000Z") + minutes * MINUTE;

function hub() {
  let view = empty();
  let now = at(0);
  const log: Fact[] = [];
  const act = (type: string, ...args: any[]) => {
    const decided = decide(view, { type, args }, now, env);
    log.push(...decided.facts);
    view = evolve(view, decided.facts);
    now += 1;
    return decided.value;
  };
  act("rules", rules);
  let claims = 0;
  const claim = () => act("claimNext", "w1", `c${++claims}`);
  const tick = () => act("tick");
  const pass = (minutes: number) => void (now += minutes * MINUTE);
  /** Ten failures in a row, waiting out each backoff in between, is where a round gives up and the owner is told. */
  const giveUp = (first: Row) => {
    let job = first;
    for (let failure = 1; failure < ATTEMPTS; failure++) {
      act("finish", job.run, job.token, { outcome: "failed", error: "没登录" });
      pass(61);
      job = claim();
      assert.equal(job?.run, first.run, "没到十次就不该换一轮");
    }
    act("finish", job.run, job.token, { outcome: "failed", error: "没登录" });
    return job;
  };
  return {
    act,
    tick,
    pass,
    claim,
    giveUp,
    run: (id: number) => view.get("runs", id)!,
    cards: () => rows(view, "cards"),
    check: () => invariants(view, log),
  };
}

/** The cards saying this rule wouldn't try again by itself, whether open or closed. */
const giveUps = (it: ReturnType<typeof hub>, rule: string) =>
  it.cards().filter((card) => card.rule === rule && /^run:\d+:stopped$/.test(card.key));

/** An event of 意见, which runs in parallel: its subject is a thread of its own. */
const note = (n: number) => ({ id: `feedback:${n}`, type: "feedback.new", subject: `#${n}` });

/** The first round the clock brings, from its scheduled moment to a claim. */
function firstRound(it: ReturnType<typeof hub>) {
  it.tick();
  it.pass(5);
  it.tick();
  return it.claim()!;
}

test("a round that fails ten times in a row leaves one card open about the rule giving up", () => {
  const it = hub();
  const job = it.giveUp(firstRound(it));
  assert.equal(it.run(job.run).state, "cancelled");
  const cards = giveUps(it, "巡检");
  assert.deepEqual(
    cards.map((card) => [card.key, card.state]),
    [[`run:${job.run}:stopped`, "open"]],
  );
  assert.match(cards[0].text, /不再自动重试/);
  it.check();
});

test("the rule's next round running fine closes the card the round before left", () => {
  const it = hub();
  const gaveUp = it.giveUp(firstRound(it));
  it.pass(60);
  it.tick();
  const next = it.claim()!;
  assert.notEqual(next.run, gaveUp.run, "定时规则到下一个点自己又开了一轮");
  it.act("finish", next.run, next.token, { outcome: "done", summary: "写完了" });
  const cards = giveUps(it, "巡检");
  assert.deepEqual(
    cards.map((card) => [card.key, card.state, card.result]),
    [[`run:${gaveUp.run}:stopped`, "closed", `已由 #${next.run} 接管并跑成`]],
  );
  it.check();
});

test("the rule's next round giving up too leaves only its own card open", () => {
  const it = hub();
  const first = it.giveUp(firstRound(it));
  it.pass(60);
  it.tick();
  const second = it.giveUp(it.claim()!);
  assert.notEqual(second.run, first.run);
  const cards = giveUps(it, "巡检");
  assert.deepEqual(
    cards.filter((card) => card.state === "open").map((card) => card.key),
    [`run:${second.run}:stopped`],
  );
  const old = cards.find((card) => card.key === `run:${first.run}:stopped`)!;
  assert.deepEqual([old.state, old.result], ["closed", `已由 #${second.run} 接管`]);
  it.check();
});

test("a next round with nothing to do closes the old card without calling it done", () => {
  const it = hub();
  const gaveUp = it.giveUp(firstRound(it));
  it.pass(60);
  it.tick();
  const next = it.claim()!;
  it.act("finish", next.run, next.token, { outcome: "nothing", summary: "没有要做的" });
  const cards = giveUps(it, "巡检");
  assert.deepEqual(
    cards.map((card) => [card.key, card.state, card.result]),
    [[`run:${gaveUp.run}:stopped`, "closed", `已由 #${next.run} 接管`]],
  );
  it.check();
});

test("another subject's round does not clear the card of a thread that gave up", () => {
  const it = hub();
  it.act("ingest", "app", note(1));
  const gaveUp = it.giveUp(it.claim()!);
  const card = giveUps(it, "意见");
  assert.deepEqual(
    card.map((c) => [c.key, c.lane, c.state]),
    [[`run:${gaveUp.run}:stopped`, "#1", "open"]],
  );

  it.act("ingest", "app", note(2));
  const other = it.claim()!;
  assert.equal(it.run(other.run).lane, "#2", "a parallel rule gives every subject its own thread");
  it.act("finish", other.run, other.token, { outcome: "done", summary: "第 2 条改好了" });

  assert.deepEqual(
    giveUps(it, "意见").map((c) => [c.lane, c.state]),
    [["#1", "open"]],
    "another subject's round says nothing about this thread",
  );
  assert.equal(it.run(other.run).state, "done", "the other thread's round did finish");
  it.check();
});

test("an older round that gives up late leaves the newer round's card open", () => {
  const it = hub();
  // The clock's round fails nine times, then goes quiet on its tenth go.
  let old = firstRound(it);
  for (let failure = 1; failure < ATTEMPTS; failure++) {
    it.act("finish", old.run, old.token, { outcome: "failed", error: "没登录" });
    it.pass(61);
    const again = it.claim()!;
    assert.equal(again.run, old.run, "没到十次就还是同一轮");
    old = again;
  }
  // Its worker stops reporting this run while still answering the hub: the lease runs out and the round is in doubt.
  it.act("heartbeat", "w1", [old.run]);
  it.pass(6);
  it.act("heartbeat", "w1", []);
  it.tick();
  assert.equal(it.run(old.run).state, "unknown");
  // The clock's next round is claimed while the old one is still out, and gives up first.
  const newer = it.claim()!;
  assert.ok(newer.run > old.run, "时钟带来的是更新的一轮");
  it.giveUp(newer);
  // The old round comes back with its tenth failure: it gives up too, but it is the older of the two.
  it.act("finish", old.run, old.token, { outcome: "failed", error: "没登录" });
  const card = giveUps(it, "巡检").find((one) => one.key === `run:${newer.run}:stopped`)!;
  assert.deepEqual([card.state, card.result], ["open", null], "更新那一轮的放弃没有被更老的轮次接管");
  it.check();
});

/** The same rules with one taken out, as someone editing rules.json by hand leaves them. */
function ruleDeleted(name: string) {
  const without = structuredClone(rules);
  without.rules = without.rules.filter((rule) => rule.name !== name);
  return without;
}

test("a card about a round whose rule is gone is closed with why", () => {
  const it = hub();
  const gaveUp = it.giveUp(firstRound(it));
  it.act("rules", ruleDeleted("巡检"));
  const cards = giveUps(it, "巡检");
  assert.deepEqual(
    cards.map((card) => [card.key, card.state, card.result]),
    [[`run:${gaveUp.run}:stopped`, "closed", "规则「巡检」已删除或改名，这一轮的卡结案"]],
  );
  it.check();
});

test("a card about a round of a rule that is still there stays open", () => {
  const it = hub();
  const gaveUp = it.giveUp(firstRound(it));
  // Another rule going away says nothing about this card: its own rule is still there to run again.
  it.act("rules", ruleDeleted("意见"));
  it.tick();
  const cards = giveUps(it, "巡检");
  assert.deepEqual(
    cards.map((card) => [card.key, card.state, card.result]),
    [[`run:${gaveUp.run}:stopped`, "open", null]],
  );
  it.check();
});
