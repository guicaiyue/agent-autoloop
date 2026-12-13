// A round the owner stopped didn't do the work it was given, so the next round on that same lane takes it on: its events
// come along, and with them the answers that woke it. Failure cases: the next round's context holds only its own trigger
// and the stopped round's events are lost for good; the stopped round loses its own record of them in the hand-over; a
// round that ended normally hands its events on again; one subject's stopped round is taken on by another subject's round.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decide } from "../kernel/decide.ts";
import { empty, evolve, rows, type Fact } from "../kernel/evolve.ts";
import { parseRules } from "../protocol/rules.ts";
import { invariants } from "../sim/invariants.ts";

const env = { secret: "cancel-context", publicUrl: "https://hub.test" };
const given = JSON.parse(readFileSync(new URL("./rules.fixture.json", import.meta.url), "utf8"));
const rules = parseRules(
  JSON.stringify({
    ...given,
    rules: given.rules
      .filter((rule: { when: { source?: string } }) => rule.when.source)
      .map((rule: { name: string }) => (rule.name === "意见" ? { ...rule, resume: true } : rule)),
  }),
  0,
  "UTC",
);

function hub() {
  let view = empty();
  let now = Date.UTC(2026, 10, 5, 0, 0, 0);
  const log: Fact[] = [];
  const act = (type: string, ...args: any[]) => {
    const decided = decide(view, { type, args }, now++, env);
    log.push(...decided.facts);
    view = evolve(view, decided.facts);
    return decided.value;
  };
  act("rules", rules);
  let events = 0;
  const message = (subject = "#1") => act("ingest", "app", { id: `e${++events}`, type: "feedback.new", subject });
  let claims = 0;
  const claim = () => act("claimNext", "w1", `c${++claims}`);
  return {
    act,
    message,
    claim,
    run: (id: number) => view.get("runs", id)!,
    events: (run: number) =>
      rows(view, "run_events", { run_id: run }).map((link) => view.get("events", link.event_id)!.key),
    cards: () => rows(view, "cards"),
    check: () => invariants(view, log),
  };
}

test("a round after a stopped one takes on its events and the answer that woke it", () => {
  const it = hub();
  it.message();
  const asking = it.claim();
  it.act("finish", asking.run, asking.token, {
    outcome: "done",
    session: "S",
    ask: [{ title: "选哪个", text: "x", options: ["甲", "乙"] }],
  });
  const card = it.cards().find((one) => one.kind === "ask")!;
  it.act("answer", card.id, { choice: 0 });
  const answering = it.claim();
  assert.deepEqual(
    answering.context.events.map((event: any) => event.id),
    [`card:${card.id}`],
    "this round was woken by the answer alone",
  );
  it.act("cancel", answering.run);
  it.act("finish", answering.run, answering.token, { outcome: "cancelled", session: "S" });
  it.message();
  const next = it.claim();
  assert.equal(next.run, answering.run + 1);
  assert.deepEqual(
    next.context.events.map((event: any) => event.type),
    ["card.answered", "feedback.new"],
    "the stopped round's event comes along with this round's own",
  );
  assert.deepEqual(
    next.context.answers.map((answer: any) => [answer.card, answer.chosen]),
    [[card.id, "甲"]],
    "the answer the stopped round was woken by is here to carry out",
  );
  assert.deepEqual(it.events(answering.run), [`card:${card.id}`], "the stopped round still tells what it had");
  it.check();
});

test("a round stopped before it was claimed leaves its event to the next round", () => {
  const it = hub();
  it.message();
  it.act("cancel", it.run(1).id);
  it.message();
  const next = it.claim();
  assert.deepEqual(
    next.context.events.map((event: any) => event.id),
    ["e1", "e2"],
    "both events are this round's work now",
  );
  it.check();
});

test("a round that ended normally doesn't hand its events on", () => {
  const it = hub();
  it.message();
  it.act("cancel", it.run(1).id);
  it.message();
  const carrying = it.claim();
  it.act("finish", carrying.run, carrying.token, { outcome: "done" });
  it.message();
  const next = it.claim();
  assert.deepEqual(
    next.context.events.map((event: any) => event.id),
    ["e3"],
    "the round before finished what it was given",
  );
  it.check();
});

test("another subject's stopped round isn't taken on", () => {
  const it = hub();
  it.message("#1");
  it.act("cancel", it.run(1).id);
  it.message("#2");
  const next = it.claim();
  assert.deepEqual(
    next.context.events.map((event: any) => event.id),
    ["e2"],
    "another subject's event says nothing about this one",
  );
  it.check();
});
