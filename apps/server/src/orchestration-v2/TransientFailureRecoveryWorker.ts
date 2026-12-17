import { CommandId, MessageId, type OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { routineSpan } from "@t3tools/shared/observability";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** Delay before each automatic retry of a run that failed on a retryable provider error. */
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
// Older failures are left alone, so a restart does not resume or report long-dead threads.
const LOOKBACK_MS = 6 * 60 * 60 * 1000;
const RETRY_MESSAGE_PREFIX = "transient-retry:";

/** Retries already spent on the failure chain this run continues. */
function retryAttemptsOf(userMessageId: string): number {
  if (!userMessageId.startsWith(RETRY_MESSAGE_PREFIX)) return 0;
  const attempt = Number.parseInt(userMessageId.slice(RETRY_MESSAGE_PREFIX.length), 10);
  return Number.isFinite(attempt) ? attempt : 0;
}

export type TransientFailureAction =
  | { readonly type: "retry"; readonly attempt: number }
  | { readonly type: "wait"; readonly dueAtMs: number }
  | {
      readonly type: "notify_parent";
      readonly parent: NonNullable<
        ProjectionStore.ProjectionTransientFailureCandidate["notifyParent"]
      >;
    }
  | { readonly type: "none" };

function transientFailureAction(
  candidate: ProjectionStore.ProjectionTransientFailureCandidate,
  nowMs: number,
): TransientFailureAction {
  // Usage limits have their own recovery and reset times.
  if (candidate.failureClass === "usage_limit") return { type: "none" };
  const spent = retryAttemptsOf(candidate.userMessageId);
  const delay = RETRY_DELAYS_MS[spent];
  if (candidate.retryable && delay !== undefined) {
    const dueAtMs = DateTime.toEpochMillis(candidate.completedAt) + delay;
    return dueAtMs <= nowMs ? { type: "retry", attempt: spent + 1 } : { type: "wait", dueAtMs };
  }
  return candidate.notifyParent === null
    ? { type: "none" }
    : { type: "notify_parent", parent: candidate.notifyParent };
}

function parentNotice(candidate: ProjectionStore.ProjectionTransientFailureCandidate): string {
  const retries = retryAttemptsOf(candidate.userMessageId);
  return [
    `Child thread "${candidate.title}" (${candidate.threadId}) stopped: its run failed and nothing is running there now.`,
    `Error: ${candidate.failureMessage || "unknown"}`,
    retries > 0 ? `Automatic retries used: ${retries}.` : "The error is not retried automatically.",
  ].join("\n");
}

const affectsTransientFailures = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated";

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const due = DueHint.make();
  // A dispatch that fails is not repeated every tick; the next failed run gets new keys.
  const attempted = new Set<string>();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsTransientFailures(event) ? due.invalidate : Effect.void,
    ),
  );
  return Effect.fn("TransientFailureRecoveryWorker.sweep", { attributes: routineSpan })(
    function* () {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      if (yield* due.isIdle(nowMs)) return;
      const readVersion = yield* due.version;
      const candidates = yield* projections.getTransientFailureCandidates(
        DateTime.makeUnsafe(nowMs - LOOKBACK_MS),
      );
      let wakeAtMs = Infinity;
      for (const candidate of candidates) {
        const action = transientFailureAction(candidate, nowMs);
        if (action.type === "wait") wakeAtMs = Math.min(wakeAtMs, action.dueAtMs);
        if (action.type !== "retry" && action.type !== "notify_parent") continue;
        const key = `${action.type}:${candidate.runId}`;
        if (attempted.has(key)) continue;
        attempted.add(key);
        const send =
          action.type === "retry"
            ? threads.sendToThread({
                projectId: candidate.projectId,
                commandId: CommandId.make(`transient-retry:${candidate.runId}`),
                threadId: candidate.threadId,
                messageId: MessageId.make(
                  `${RETRY_MESSAGE_PREFIX}${action.attempt}:${candidate.runId}`,
                ),
                text: "Continue where you left off.",
                attachments: [],
                mode: "auto",
                createdBy: "agent",
                creationSource: "server",
              })
            : threads.sendToThread({
                projectId: action.parent.projectId,
                commandId: CommandId.make(`child-failed:${candidate.runId}`),
                threadId: action.parent.threadId,
                messageId: MessageId.make(`child-failed:${candidate.runId}`),
                senderThreadId: candidate.threadId,
                text: parentNotice(candidate),
                attachments: [],
                mode: "auto",
                createdBy: "agent",
                creationSource: "server",
              });
        yield* send.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.transient-failure-recovery.dispatch-failed", {
              threadId: candidate.threadId,
              runId: candidate.runId,
              action: action.type,
              cause,
            }),
          ),
        );
      }
      yield* due.record(readVersion, wakeAtMs, nowMs);
    },
  );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("transient-failure-recovery", sweep());
  }),
);
