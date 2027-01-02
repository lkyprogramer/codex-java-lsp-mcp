type WorktreeGateReason = "not-ready" | "foreground-busy";
export type WorktreeNoticeRejection = WorktreeGateReason | "prewarm-busy" | "ineligible-checkout" | "duplicate";
export type WorktreeAdmissionRejection = WorktreeGateReason | "ineligible-repo" | "runtime-busy" | "runtime-capacity"
  | "owner-unavailable" | "builder-busy" | "failed" | "cancelled" | "deadline";

type WorktreeNoticeEvent = { type: "worktree-notice"; receivedAt: number; validationMs?: number } & (
  { outcome: "accepted" } | { outcome: "rejected"; reason: WorktreeNoticeRejection }
);

type WorktreePrewarmTransition =
  | ({ type: "worktree-admission" } & ({ outcome: "admitted" } | { outcome: "skipped"; reason: WorktreeAdmissionRejection }))
  | { type: "worktree-prewarm-settled"; outcome: "binding-present" | "unbound" | "failed" | "cancelled" | "deadline";
      trackerEpoch?: string };

export type WorktreePrewarmRecord = WorktreeNoticeEvent | WorktreePrewarmTransition;

export type WorktreePrewarmEvent = {
  source: "creator";
  workspaceId: string;
  attemptId: number;
} & WorktreePrewarmRecord;

export type WorktreeCheckoutOperation = "prepare" | "arm" | "claim" | "abandon";

export type WorktreeCheckoutEvent = {
  type: "worktree-checkout";
  operation: WorktreeCheckoutOperation;
  outcome: "declined";
  reason: string;
  errorCode?: string;
};

/** A notice has a transport decision and a separate runtime admission and completion. */
export type WorktreePrewarmAttempt = {
  inherit?: import("./java-index/snapshot/workspace-tracker.js").InheritCheckout;
  started?: (inherited: boolean) => void;
  blocked: () => WorktreeGateReason | undefined;
  record: (event: WorktreePrewarmTransition) => void;
};
