// One decision, one draft and at most one fact. Time and secrets come in as arguments.
import { cardInputs, closeCard } from "./cards.ts";
import type { Environment } from "./credentials.ts";
import { put, remove, type Draft } from "./draft.ts";
import { deadlines } from "./due.ts";
import { InputError } from "./errors.ts";
import { answer, ingest } from "./events.ts";
import { iso, keyOf, rows, type Fact, type View } from "./evolve.ts";
import { configuration } from "./query.ts";
import { ruleOf } from "./rules.ts";
import { runInputs } from "./runs.ts";
import { scheduleInputs } from "./schedule.ts";

export type Input = { type: string; args: any[] };

export function decide(view: View, input: Input, now: number, env: Environment): { facts: Fact[]; value: any } {
  const { type, args } = input;
  if (!Object.hasOwn(HANDLERS, type)) throw new InputError(`不认识的输入：${type}`);
  const rules = configuration(view);
  const draft: Draft = { view: view.fork(), seq: view.seq + 1, now, at: iso(now), env, rules, changes: [] };
  const value = HANDLERS[type](draft, ...args);
  closeRulesGone(draft);
  // With nothing changed nothing new can come due, and what only the clock changes has a deadline of its own to bring a tick.
  if (!draft.changes.length && type !== "tick") return { facts: [], value };
  const due = deadlines(draft.view, now);
  const previous = new Map(rows(draft.view, "due").map((row) => [keyOf("due", row), row]));
  for (const [key, row] of Object.entries(due)) {
    if (JSON.stringify(previous.get(key)) !== JSON.stringify(row)) put(draft, "due", key, row);
  }
  for (const key of previous.keys()) if (!due[key]) remove(draft, "due", key);
  const { changes, seq } = draft;
  return { facts: changes.length ? [{ version: 1, seq, at: now, type, changes }] : [], value };
}

/** A rule lives in rules.json, which anyone can edit by hand, so nothing at the moment it goes can be counted on to close
 * the cards its rounds left. Every decide reads the rules it has now instead: a card saying its round won't be tried again,
 * or was stopped, has no round of that rule left to close it once the rule is deleted or renamed, so this closes it here.
 * Only those: a card of a round still in doubt is answered by that round's result, and the card saying a queued round was
 * dropped because its rule is gone is made by the change itself and still has to reach the owner. */
function closeRulesGone(draft: Draft) {
  // Read from the view, not `draft.rules`: the change being decided can be the one that takes the rule away.
  const rules = configuration(draft.view);
  if (!rules) return;
  for (const card of rows(draft.view, "cards", { state: "open" })) {
    if (!/^run:\d+:(?:failing|stopped)$/.test(card.key) || !card.rule || ruleOf(rules, card.rule)) continue;
    closeCard(draft, card, `规则「${card.rule}」已删除或改名，这一轮的卡结案`);
  }
}

/** Every input there is, each with its arguments named. What one returns is what the caller is told. */
const HANDLERS: Record<string, (draft: Draft, ...args: any[]) => unknown> = {
  key: (draft, kind, name, hash) =>
    void put(draft, "keys", `${kind}:${name}`, { kind, name, hash, created_at: draft.at }),
  removeKey: (draft, kind, name) => {
    if (!draft.view.get("keys", `${kind}:${name}`)) return false;
    remove(draft, "keys", `${kind}:${name}`);
    return true;
  },
  ingest: (draft, source, given) => ingest(draft, source, given, true),
  answer,
  ...cardInputs,
  ...runInputs,
  ...scheduleInputs,
};
