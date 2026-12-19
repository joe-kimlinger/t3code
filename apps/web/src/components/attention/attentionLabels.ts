import type { AttentionReason } from "@t3tools/client-runtime/state/attention-ranking";
import type { AttentionMatcher } from "@t3tools/contracts";
import { type Msg, msg, part, plural } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const KIND_LABELS: Readonly<Record<string, string | Msg>> = {
  approval: msg`Approval needed`,
  input: msg`Question for you`,
  request: msg`Guest message waiting`,
  plan: msg`Plan ready for review`,
  failed: msg`Run failed`,
  limited: msg`Hit a usage limit`,
  woke: msg`Woke from snooze`,
  completed: msg`Finished`,
  review_requested: msg`Review requested`,
  changes_requested: msg`Changes requested`,
  ci_failing: msg`CI failing`,
  ready_to_merge: msg`Approved, ready to merge`,
};

export function attentionKindLabel(kind: string, resolve: MessageResolver): string {
  const label = KIND_LABELS[kind];
  return label === undefined ? resolve(msg`Needs you`) : resolve(label);
}

/** The "what I need from you" line: the verb in the user's language, then the subject. */
export function attentionAskLine(
  kind: string,
  detail: string | null,
  resolve: MessageResolver,
): string {
  if (detail === null || detail.length === 0) return attentionKindLabel(kind, resolve);
  switch (kind) {
    case "approval":
      return resolve(msg`Approve: ${{ detail }}`);
    case "input":
      return resolve(msg`Answer: ${{ detail }}`);
    case "plan":
      return resolve(msg`Review plan: ${{ detail }}`);
    case "failed":
      return resolve(msg`Failed: ${{ detail }}`);
    default:
      return detail;
  }
}

export function formatAttentionMatcher(matcher: AttentionMatcher): string {
  return Object.entries(matcher)
    .map(([field, value]) => `${field}: ${value}`)
    .join(", ");
}

const signed = (points: number) => (points > 0 ? `+${points}` : `${points}`);

/** One line per signal or rule that placed the item, for "why shown". */
export function attentionReasonLine(reason: AttentionReason, resolve: MessageResolver): string {
  switch (reason.code) {
    case "signal": {
      const label = attentionKindLabel(reason.kind, resolve);
      const points = signed(reason.points);
      return resolve(msg`${{ label }} (${{ points }})`);
    }
    case "age": {
      const hours = Math.floor(reason.hours);
      const points = signed(reason.points);
      return resolve(
        msg`Waiting ${plural(
          { hours },
          { one: part`${{ hours }} hour`, other: part`${{ hours }} hours` },
        )} (${{ points }})`,
      );
    }
    case "weight": {
      const rule = formatAttentionMatcher(reason.match);
      const points = signed(reason.points);
      return reason.direction === "more"
        ? resolve(msg`Your rule: more like ${{ rule }} (${{ points }})`)
        : resolve(msg`Your rule: less like ${{ rule }} (${{ points }})`);
    }
    case "learning": {
      const { acted, total, feature } = reason;
      const points = signed(reason.points);
      return resolve(
        msg`You acted on ${{ acted }} of ${{ total }} like this, ${{ feature }} (${{ points }})`,
      );
    }
    case "mute": {
      const rule = formatAttentionMatcher(reason.match);
      return resolve(msg`Muted by your rule: ${{ rule }}`);
    }
  }
}
