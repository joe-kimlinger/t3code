import type { ConfirmDialogOptions, ConfirmDialogVariant } from "@t3tools/contracts";

export type ConfirmDialogResponse = "confirm" | "alternative" | "cancel";

export interface ChoiceDialogOptions extends ConfirmDialogOptions {
  readonly confirmLabel: string;
  /** Label of a button between Cancel and Confirm that answers "alternative". */
  readonly alternativeLabel: string;
}

type DialogContent = {
  readonly message: string;
  readonly variant: ConfirmDialogVariant;
  readonly initialFocus: ConfirmDialogOptions["initialFocus"];
  readonly confirmLabel?: string | undefined;
  readonly alternativeLabel?: string | undefined;
};

export type ConfirmDialogState =
  | { readonly status: "idle" }
  | ({ readonly status: "confirming" } & DialogContent)
  | ({ readonly status: "closing" } & DialogContent);

type PendingConfirmation = DialogContent & {
  readonly resolve: (response: ConfirmDialogResponse) => void;
};

function contentOf(dialog: DialogContent): DialogContent {
  return {
    message: dialog.message,
    variant: dialog.variant,
    initialFocus: dialog.initialFocus,
    confirmLabel: dialog.confirmLabel,
    alternativeLabel: dialog.alternativeLabel,
  };
}

const idleState: ConfirmDialogState = { status: "idle" };
let state: ConfirmDialogState = idleState;
let activeConfirmation: PendingConfirmation | null = null;
let queuedConfirmations: PendingConfirmation[] = [];
const listeners = new Set<() => void>();

function publish(next: ConfirmDialogState): void {
  state = next;
  for (const listener of listeners) {
    listener();
  }
}

function resolvePendingConfirmations(response: ConfirmDialogResponse): void {
  activeConfirmation?.resolve(response);
  for (const confirmation of queuedConfirmations) {
    confirmation.resolve(response);
  }
  activeConfirmation = null;
  queuedConfirmations = [];
}

export function readConfirmDialogState(): ConfirmDialogState {
  return state;
}

/**
 * Only themed hosts subscribe, so a subscriber is a mounted host. When the last
 * one leaves, pending confirmations resolve as cancelled.
 */
export function subscribeConfirmDialogHost(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    resolvePendingConfirmations("cancel");
    publish(idleState);
  };
}

function enqueueDialog(content: DialogContent): Promise<ConfirmDialogResponse> {
  return new Promise<ConfirmDialogResponse>((resolve) => {
    const pending = { ...content, resolve } satisfies PendingConfirmation;
    if (activeConfirmation || state.status === "closing") {
      queuedConfirmations.push(pending);
      return;
    }

    activeConfirmation = pending;
    publish({ status: "confirming", ...contentOf(pending) });
  });
}

/** Undefined means no themed host is available. */
export function requestConfirmDialog(
  message: string,
  options?: ConfirmDialogOptions,
): Promise<boolean> | undefined {
  if (listeners.size === 0) return undefined;
  return enqueueDialog({
    message,
    variant: options?.variant ?? "default",
    initialFocus: options?.initialFocus,
  }).then((response) => response === "confirm");
}

/** A confirm dialog with a third button. Undefined means no themed host is available. */
export function requestChoiceDialog(
  message: string,
  options: ChoiceDialogOptions,
): Promise<ConfirmDialogResponse> | undefined {
  if (listeners.size === 0) return undefined;
  return enqueueDialog({
    message,
    variant: options.variant ?? "default",
    initialFocus: options.initialFocus,
    confirmLabel: options.confirmLabel,
    alternativeLabel: options.alternativeLabel,
  });
}

export function isConfirmDialogActive(): boolean {
  return state.status !== "idle" || activeConfirmation !== null || queuedConfirmations.length > 0;
}

export function respondToConfirmDialog(response: ConfirmDialogResponse): void {
  if (state.status !== "confirming" || !activeConfirmation) return;

  const confirmation = activeConfirmation;
  activeConfirmation = null;
  confirmation.resolve(response);
  publish({ status: "closing", ...contentOf(state) });
}

export function completeConfirmDialogClose(): void {
  if (state.status !== "closing") return;

  const next = queuedConfirmations.shift();
  if (!next) {
    publish(idleState);
    return;
  }

  activeConfirmation = next;
  publish({ status: "confirming", ...contentOf(next) });
}

export function resetConfirmDialogForTests(): void {
  listeners.clear();
  resolvePendingConfirmations("cancel");
  publish(idleState);
}
