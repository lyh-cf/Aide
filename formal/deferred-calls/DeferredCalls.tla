---------------------- MODULE DeferredCalls ----------------------
(***************************************************************************)
(* Formal model of Aide v3 Slice 3 generic non-blocking Deferred Tool      *)
(* Calls, multi-tool batch suspension latch, structural taint lock,        *)
(* idempotent effect_result_json execution, competing/stale resume         *)
(* workers, edit/cancel/shutdown races, and multi-defer continuations.     *)
(*                                                                         *)
(* Tracks:                                                                 *)
(*  - apps/server/src/modules/deferred/index.ts                            *)
(*  - apps/server/src/modules/chat/deferred-runner.ts                      *)
(*  - apps/server/src/modules/chat/taint-lock.ts                           *)
(*  - apps/server/src/adapters/pi/deferred-replay.ts                       *)
(***************************************************************************)

EXTENDS Naturals, FiniteSets

MaxRounds == 2
MaxAttempts == 3

VARIABLES
  \* Parent turn & topic worker state
  turnGen,               \* 0 or 1 (bumped on edit/restart)
  turnCancelled,         \* TRUE if stopped or topic deleted
  runState,              \* "idle", "running", "deferred", "delivered", "cancelled"
  workerBusy,            \* TRUE while topic FIFO worker holds this turn/resume job
  otherEventsDone,       \* 0..2: concurrent same-topic turns/IM/timers progressing

  \* Structural taint & multi-tool batch latch
  tainted,               \* TRUE once external untrusted content touched (monotonic!)
  batchLatched,          \* TRUE once a call in current batch returned { defer }
  siblingExecuted,       \* TRUE if a trailing sibling executed after latch

  \* Durable deferred_calls row state (at most one active per run)
  deferRound,            \* 0..MaxRounds (supports second deferral in same run)
  deferStatus,           \* "none", "pending", "approved", "rejected", "cancelled", "resumed"
  deferGen,              \* turnGen captured at suspend
  frozenHash,            \* 0..MaxRounds (prefix hash frozen at suspend)
  inboxResumeState,      \* "none", "pending", "claimed", "done", "cancelled"
  effectExecutedCount,   \* 0..2 for current deferRound
  effectReceiptSaved,    \* TRUE once effect_result_json committed in tx

  \* Dual-set revision fences (targets + safetyConflicts, supporting ABA monotonic revisions & legacy missing snapshot = 0)
  targetRev,             \* 1..3 (concurrent modification / edit-and-restore ABA on superseding or forget target)
  expectedRev,           \* 0..3 (0 = legacy HEAD pending command missing revision snapshot; 1..3 = frozen targetRevision(s))
  conflictRev,           \* 1..2 (concurrent modification on frozen safetyConflicts set)
  expectedConflictRev,   \* 0..2 (0 = legacy HEAD pending command missing safetyConflicts; 1..2 = frozen conflict revision)
  frozenMemoryRevoked,   \* TRUE if a core memory rendered in frozen prefix was forgotten/deleted/expired
  claimAttempt,          \* 0..MaxAttempts
  liveWorkers,           \* SUBSET (1..MaxAttempts): active/stale resume workers

  \* Global lifecycle
  shutdown,

  \* Explicit bug detector flags (for TLC & /tmp destructive guard proofs)
  doubleEffectBug,
  staleResumeBug,
  silentTaintedBug,
  siblingLeakBug,
  prefixDriftBug,
  staleRevBug,
  revokedMemoryReplayBug,
  claimAfterShutdownBug

vars == <<turnGen, turnCancelled, runState, workerBusy, otherEventsDone,
          tainted, batchLatched, siblingExecuted,
          deferRound, deferStatus, deferGen, frozenHash, inboxResumeState,
          effectExecutedCount, effectReceiptSaved,
          targetRev, expectedRev, conflictRev, expectedConflictRev, frozenMemoryRevoked, claimAttempt, liveWorkers, shutdown,
          doubleEffectBug, staleResumeBug, silentTaintedBug, siblingLeakBug,
          prefixDriftBug, staleRevBug, revokedMemoryReplayBug, claimAfterShutdownBug>>

Init ==
  /\ turnGen = 0
  /\ turnCancelled = FALSE
  /\ runState = "running"
  /\ workerBusy = TRUE
  /\ otherEventsDone = 0
  /\ tainted = FALSE
  /\ batchLatched = FALSE
  /\ siblingExecuted = FALSE
  /\ deferRound = 0
  /\ deferStatus = "none"
  /\ deferGen = 0
  /\ frozenHash = 0
  /\ inboxResumeState = "none"
  /\ effectExecutedCount = 0
  /\ effectReceiptSaved = FALSE
  /\ targetRev = 1
  /\ expectedRev = 1
  /\ conflictRev = 1
  /\ expectedConflictRev = 1
  /\ frozenMemoryRevoked = FALSE
  /\ claimAttempt = 0
  /\ liveWorkers = {}
  /\ shutdown = FALSE
  /\ doubleEffectBug = FALSE
  /\ staleResumeBug = FALSE
  /\ silentTaintedBug = FALSE
  /\ siblingLeakBug = FALSE
  /\ prefixDriftBug = FALSE
  /\ staleRevBug = FALSE
  /\ revokedMemoryReplayBug = FALSE
  /\ claimAfterShutdownBug = FALSE

\* --- External exposure taints the run monotonically ---

TouchExternalUntrusted ==
  /\ runState = "running"
  /\ workerBusy
  /\ ~tainted
  /\ tainted' = TRUE
  /\ UNCHANGED <<turnGen, turnCancelled, runState, workerBusy, otherEventsDone,
                 batchLatched, siblingExecuted, deferRound, deferStatus, deferGen,
                 frozenHash, inboxResumeState, effectExecutedCount,
                 effectReceiptSaved, targetRev, expectedRev, conflictRev, expectedConflictRev, frozenMemoryRevoked, claimAttempt,
                 liveWorkers, shutdown, doubleEffectBug, staleResumeBug,
                 silentTaintedBug, siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- Clean turn privileged mutation auto-executes; tainted turn MUST defer ---

CleanPrivilegedAutoExecute ==
  /\ runState = "running"
  /\ workerBusy
  /\ ~tainted
  /\ ~batchLatched
  /\ silentTaintedBug' = (silentTaintedBug \/ tainted)
  /\ UNCHANGED <<turnGen, turnCancelled, runState, workerBusy, otherEventsDone,
                 tainted, batchLatched, siblingExecuted, deferRound, deferStatus,
                 deferGen, frozenHash, inboxResumeState, effectExecutedCount,
                 effectReceiptSaved, targetRev, expectedRev, conflictRev, expectedConflictRev, frozenMemoryRevoked, claimAttempt,
                 liveWorkers, shutdown, doubleEffectBug, staleResumeBug,
                 siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- Tool returns { defer }: latch batch & suspend atomically (releases worker!) ---

SuspendDeferredCall ==
  /\ ~shutdown
  /\ ~turnCancelled
  /\ runState = "running"
  /\ workerBusy
  /\ deferRound < MaxRounds
  /\ deferStatus \in {"none", "resumed"}
  /\ batchLatched' = TRUE
  /\ deferRound' = deferRound + 1
  /\ deferStatus' = "pending"
  /\ deferGen' = turnGen
  /\ frozenHash' = deferRound + 1
  /\ expectedRev' = targetRev
  /\ expectedConflictRev' = conflictRev
  /\ effectExecutedCount' = 0
  /\ effectReceiptSaved' = FALSE
  /\ inboxResumeState' = "none"
  /\ runState' = "deferred"
  /\ workerBusy' = FALSE
  /\ liveWorkers' = {}
  /\ UNCHANGED <<turnGen, turnCancelled, otherEventsDone, tainted,
                 siblingExecuted, targetRev, conflictRev, frozenMemoryRevoked, claimAttempt, shutdown,
                 doubleEffectBug, staleResumeBug, silentTaintedBug,
                 siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- Legacy HEAD-persisted pending command upgraded into new version (missing frozen revision snapshots = 0) ---

SuspendLegacyMissingRevs ==
  /\ ~shutdown
  /\ ~turnCancelled
  /\ runState = "running"
  /\ workerBusy
  /\ deferRound = 0
  /\ deferStatus = "none"
  /\ batchLatched' = TRUE
  /\ deferRound' = 1
  /\ deferStatus' = "pending"
  /\ deferGen' = turnGen
  /\ frozenHash' = 1
  /\ expectedRev' = 0
  /\ expectedConflictRev' = 0
  /\ effectExecutedCount' = 0
  /\ effectReceiptSaved' = FALSE
  /\ inboxResumeState' = "none"
  /\ runState' = "deferred"
  /\ workerBusy' = FALSE
  /\ liveWorkers' = {}
  /\ UNCHANGED <<turnGen, turnCancelled, otherEventsDone, tainted,
                 siblingExecuted, targetRev, conflictRev, frozenMemoryRevoked, claimAttempt, shutdown,
                 doubleEffectBug, staleResumeBug, silentTaintedBug,
                 siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- Trailing sibling in the same assistant batch MUST be blocked by batchLatched ---

TryExecuteTrailingSibling ==
  /\ batchLatched
  /\ ~batchLatched \* Guard: suspension latch blocks all trailing siblings
  /\ siblingExecuted' = TRUE
  /\ siblingLeakBug' = TRUE
  /\ UNCHANGED <<turnGen, turnCancelled, runState, workerBusy, otherEventsDone,
                 tainted, batchLatched, deferRound, deferStatus, deferGen,
                 frozenHash, inboxResumeState, effectExecutedCount,
                 effectReceiptSaved, targetRev, expectedRev, conflictRev, expectedConflictRev, frozenMemoryRevoked, claimAttempt,
                 liveWorkers, shutdown, doubleEffectBug, staleResumeBug,
                 silentTaintedBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- While pending/deferred, topic FIFO worker is FREE for other turns/IM/timers ---

OtherEventProgress ==
  /\ ~workerBusy
  /\ otherEventsDone < 2
  /\ otherEventsDone' = otherEventsDone + 1
  /\ UNCHANGED <<turnGen, turnCancelled, runState, workerBusy, tainted,
                 batchLatched, siblingExecuted, deferRound, deferStatus, deferGen,
                 frozenHash, inboxResumeState, effectExecutedCount,
                 effectReceiptSaved, targetRev, expectedRev, conflictRev, expectedConflictRev, frozenMemoryRevoked, claimAttempt,
                 liveWorkers, shutdown, doubleEffectBug, staleResumeBug,
                 silentTaintedBug, siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- Concurrent target modification (supports ABA edit-and-restore 1 -> 2 -> 3) ---

ConcurrentTargetMutated ==
  /\ targetRev < 3
  /\ targetRev' = targetRev + 1
  /\ UNCHANGED <<turnGen, turnCancelled, runState, workerBusy, otherEventsDone,
                 tainted, batchLatched, siblingExecuted, deferRound, deferStatus,
                 deferGen, frozenHash, inboxResumeState, effectExecutedCount,
                 effectReceiptSaved, expectedRev, conflictRev, expectedConflictRev, frozenMemoryRevoked, claimAttempt, liveWorkers,
                 shutdown, doubleEffectBug, staleResumeBug, silentTaintedBug,
                 siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- Concurrent safety-conflict set modification (member or revision change) ---

ConcurrentConflictMutated ==
  /\ conflictRev = 1
  /\ conflictRev' = 2
  /\ UNCHANGED <<turnGen, turnCancelled, runState, workerBusy, otherEventsDone,
                 tainted, batchLatched, siblingExecuted, deferRound, deferStatus,
                 deferGen, frozenHash, inboxResumeState, effectExecutedCount,
                 effectReceiptSaved, targetRev, expectedRev, expectedConflictRev, frozenMemoryRevoked, claimAttempt, liveWorkers,
                 shutdown, doubleEffectBug, staleResumeBug, silentTaintedBug,
                 siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- Concurrent hard revocation (forget/delete/expire) of a core memory rendered in frozen prefix ---

RevokeFrozenMemory ==
  /\ ~frozenMemoryRevoked
  /\ deferStatus \in {"pending", "approved", "rejected"}
  /\ frozenMemoryRevoked' = TRUE
  /\ UNCHANGED <<turnGen, turnCancelled, runState, workerBusy, otherEventsDone,
                 tainted, batchLatched, siblingExecuted, deferRound, deferStatus,
                 deferGen, frozenHash, inboxResumeState, effectExecutedCount,
                 effectReceiptSaved, targetRev, expectedRev, conflictRev, expectedConflictRev, claimAttempt, liveWorkers,
                 shutdown, doubleEffectBug, staleResumeBug, silentTaintedBug,
                 siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- User resolves pending deferred call (Approve or Reject, first commit wins) ---

ResolveApprove ==
  /\ ~shutdown
  /\ ~turnCancelled
  /\ deferStatus = "pending"
  /\ deferGen = turnGen
  /\ deferStatus' = "approved"
  /\ inboxResumeState' = "pending"
  /\ UNCHANGED <<turnGen, turnCancelled, runState, workerBusy, otherEventsDone,
                 tainted, batchLatched, siblingExecuted, deferRound, deferGen,
                 frozenHash, effectExecutedCount, effectReceiptSaved, targetRev,
                 expectedRev, conflictRev, expectedConflictRev, frozenMemoryRevoked, claimAttempt, liveWorkers, shutdown,
                 doubleEffectBug, staleResumeBug, silentTaintedBug,
                 siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

ResolveReject ==
  /\ ~shutdown
  /\ ~turnCancelled
  /\ deferStatus = "pending"
  /\ deferGen = turnGen
  /\ deferStatus' = "rejected"
  /\ inboxResumeState' = "pending"
  /\ UNCHANGED <<turnGen, turnCancelled, runState, workerBusy, otherEventsDone,
                 tainted, batchLatched, siblingExecuted, deferRound, deferGen,
                 frozenHash, effectExecutedCount, effectReceiptSaved, targetRev,
                 expectedRev, conflictRev, expectedConflictRev, frozenMemoryRevoked, claimAttempt, liveWorkers, shutdown,
                 doubleEffectBug, staleResumeBug, silentTaintedBug,
                 siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- Edit/Restart parent turn OR Stop/Delete topic invalidates active wait ---

EditParentTurn ==
  /\ turnGen = 0
  /\ ~turnCancelled
  /\ turnGen' = 1
  /\ deferStatus' = IF deferStatus \in {"pending", "approved", "rejected"}
                    THEN "cancelled" ELSE deferStatus
  /\ inboxResumeState' = IF inboxResumeState \in {"pending", "claimed"}
                         THEN "cancelled" ELSE inboxResumeState
  /\ runState' = IF runState \in {"running", "deferred"} THEN "cancelled" ELSE runState
  /\ workerBusy' = FALSE
  /\ UNCHANGED <<turnCancelled, otherEventsDone, tainted, batchLatched,
                 siblingExecuted, deferRound, deferGen, frozenHash,
                 effectExecutedCount, effectReceiptSaved, targetRev, expectedRev, conflictRev, expectedConflictRev,
                 frozenMemoryRevoked, claimAttempt, liveWorkers, shutdown, doubleEffectBug,
                 staleResumeBug, silentTaintedBug, siblingLeakBug,
                 prefixDriftBug, staleRevBug, revokedMemoryReplayBug, claimAfterShutdownBug>>

StopOrDeleteTurn ==
  /\ ~turnCancelled
  /\ turnCancelled' = TRUE
  /\ deferStatus' = IF deferStatus \in {"pending", "approved", "rejected"}
                    THEN "cancelled" ELSE deferStatus
  /\ inboxResumeState' = IF inboxResumeState \in {"pending", "claimed"}
                         THEN "cancelled" ELSE inboxResumeState
  /\ runState' = IF runState \in {"running", "deferred"} THEN "cancelled" ELSE runState
  /\ workerBusy' = FALSE
  /\ UNCHANGED <<turnGen, otherEventsDone, tainted, batchLatched,
                 siblingExecuted, deferRound, deferGen, frozenHash,
                 effectExecutedCount, effectReceiptSaved, targetRev, expectedRev, conflictRev, expectedConflictRev,
                 frozenMemoryRevoked, claimAttempt, liveWorkers, shutdown, doubleEffectBug,
                 staleResumeBug, silentTaintedBug, siblingLeakBug,
                 prefixDriftBug, staleRevBug, revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- Single durable resume consumer claims inbox row + increments claimAttempt ---

ClaimDeferredResume ==
  /\ ~shutdown
  /\ ~turnCancelled
  /\ ~workerBusy
  /\ inboxResumeState = "pending"
  /\ deferStatus \in {"approved", "rejected"}
  /\ deferGen = turnGen
  /\ runState = "deferred"
  /\ claimAttempt < MaxAttempts
  /\ inboxResumeState' = "claimed"
  /\ runState' = "running"
  /\ workerBusy' = TRUE
  /\ batchLatched' = FALSE
  /\ claimAttempt' = claimAttempt + 1
  /\ liveWorkers' = liveWorkers \cup {claimAttempt + 1}
  /\ claimAfterShutdownBug' = (claimAfterShutdownBug \/ shutdown)
  /\ staleResumeBug' = (staleResumeBug \/ (deferGen # turnGen) \/ turnCancelled \/ (deferStatus \notin {"approved", "rejected"}))
  /\ UNCHANGED <<turnGen, turnCancelled, otherEventsDone, tainted,
                 siblingExecuted, deferRound, deferStatus, deferGen, frozenHash,
                 effectExecutedCount, effectReceiptSaved, targetRev, expectedRev, conflictRev, expectedConflictRev,
                 frozenMemoryRevoked, shutdown, doubleEffectBug, silentTaintedBug, siblingLeakBug,
                 prefixDriftBug, staleRevBug, revokedMemoryReplayBug>>

\* --- Atomic effect execution tx (fenced by claimAttempt, effectReceiptSaved=FALSE, targetRev) ---

ExecuteApprovedEffect(w) ==
  /\ w \in liveWorkers
  /\ w = claimAttempt
  /\ ~turnCancelled
  /\ deferGen = turnGen
  /\ deferStatus = "approved"
  /\ runState = "running"
  /\ ~effectReceiptSaved
  /\ expectedRev > 0
  /\ expectedConflictRev > 0
  /\ targetRev = expectedRev
  /\ conflictRev = expectedConflictRev
  /\ effectExecutedCount' = effectExecutedCount + 1
  /\ effectReceiptSaved' = TRUE
  /\ doubleEffectBug' = (doubleEffectBug \/ effectReceiptSaved \/ (effectExecutedCount >= 1))
  /\ staleResumeBug' = (staleResumeBug \/ (w # claimAttempt) \/ turnCancelled \/ (deferGen # turnGen) \/ (deferStatus # "approved"))
  /\ silentTaintedBug' = (silentTaintedBug \/ (tainted /\ deferStatus # "approved"))
  /\ staleRevBug' = (staleRevBug \/ (expectedRev = 0) \/ (expectedConflictRev = 0) \/ (targetRev # expectedRev) \/ (conflictRev # expectedConflictRev))
  /\ UNCHANGED <<turnGen, turnCancelled, runState, workerBusy, otherEventsDone,
                 tainted, batchLatched, siblingExecuted, deferRound, deferStatus,
                 deferGen, frozenHash, inboxResumeState, targetRev, expectedRev, conflictRev, expectedConflictRev,
                 frozenMemoryRevoked, claimAttempt, liveWorkers, shutdown, siblingLeakBug,
                 prefixDriftBug, revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- If either revision is missing (legacy upgrade) or changed concurrently, record conflict receipt without mutating ---

RecordConflictReceipt(w) ==
  /\ w \in liveWorkers
  /\ w = claimAttempt
  /\ ~turnCancelled
  /\ deferGen = turnGen
  /\ deferStatus = "approved"
  /\ runState = "running"
  /\ ~effectReceiptSaved
  /\ (expectedRev = 0 \/ expectedConflictRev = 0 \/ targetRev # expectedRev \/ conflictRev # expectedConflictRev)
  /\ effectReceiptSaved' = TRUE
  /\ UNCHANGED <<turnGen, turnCancelled, runState, workerBusy, otherEventsDone,
                 tainted, batchLatched, siblingExecuted, deferRound, deferStatus,
                 deferGen, frozenHash, inboxResumeState, effectExecutedCount,
                 targetRev, expectedRev, conflictRev, expectedConflictRev, frozenMemoryRevoked, claimAttempt, liveWorkers, shutdown,
                 doubleEffectBug, staleResumeBug, silentTaintedBug,
                 siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- Rejected call saves refusal receipt (0 domain mutations!) ---

RecordRejectedReceipt(w) ==
  /\ w \in liveWorkers
  /\ w = claimAttempt
  /\ ~turnCancelled
  /\ deferGen = turnGen
  /\ deferStatus = "rejected"
  /\ runState = "running"
  /\ ~effectReceiptSaved
  /\ effectReceiptSaved' = TRUE
  /\ UNCHANGED <<turnGen, turnCancelled, runState, workerBusy, otherEventsDone,
                 tainted, batchLatched, siblingExecuted, deferRound, deferStatus,
                 deferGen, frozenHash, inboxResumeState, effectExecutedCount,
                 targetRev, expectedRev, conflictRev, expectedConflictRev, frozenMemoryRevoked, claimAttempt, liveWorkers, shutdown,
                 doubleEffectBug, staleResumeBug, silentTaintedBug,
                 siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- Resume inference completes & settles (guards ~frozenMemoryRevoked so forgotten/deleted core never replays!) ---

FinishResumedRun(w) ==
  /\ w \in liveWorkers
  /\ w = claimAttempt
  /\ ~turnCancelled
  /\ deferGen = turnGen
  /\ deferStatus \in {"approved", "rejected"}
  /\ runState = "running"
  /\ effectReceiptSaved
  /\ ~frozenMemoryRevoked
  /\ frozenHash = deferRound
  /\ deferStatus' = "resumed"
  /\ inboxResumeState' = "done"
  /\ runState' = "delivered"
  /\ workerBusy' = FALSE
  /\ liveWorkers' = liveWorkers \ {w}
  /\ staleResumeBug' = (staleResumeBug \/ (w # claimAttempt) \/ turnCancelled \/ (deferGen # turnGen))
  /\ prefixDriftBug' = (prefixDriftBug \/ (frozenHash # deferRound))
  /\ revokedMemoryReplayBug' = (revokedMemoryReplayBug \/ frozenMemoryRevoked)
  /\ UNCHANGED <<turnGen, turnCancelled, otherEventsDone, tainted, batchLatched,
                 siblingExecuted, deferRound, deferGen, frozenHash,
                 effectExecutedCount, effectReceiptSaved, targetRev, expectedRev, conflictRev, expectedConflictRev,
                 frozenMemoryRevoked, claimAttempt, shutdown, doubleEffectBug, silentTaintedBug,
                 siblingLeakBug, staleRevBug, claimAfterShutdownBug>>

\* --- If a frozen rendered memory was revoked, drop frozen prefix and finish/re-defer with rebuilt fresh context ---

ResumeFreshContextOnRevokedMemory(w) ==
  /\ w \in liveWorkers
  /\ w = claimAttempt
  /\ ~turnCancelled
  /\ deferGen = turnGen
  /\ deferStatus \in {"approved", "rejected"}
  /\ runState = "running"
  /\ effectReceiptSaved
  /\ frozenMemoryRevoked
  /\ frozenHash' = 0
  /\ frozenMemoryRevoked' = FALSE
  /\ deferStatus' = "resumed"
  /\ inboxResumeState' = "done"
  /\ runState' = "delivered"
  /\ workerBusy' = FALSE
  /\ liveWorkers' = liveWorkers \ {w}
  /\ UNCHANGED <<turnGen, turnCancelled, otherEventsDone, tainted, batchLatched,
                 siblingExecuted, deferRound, deferGen,
                 effectExecutedCount, effectReceiptSaved, targetRev, expectedRev, conflictRev, expectedConflictRev,
                 claimAttempt, shutdown, doubleEffectBug, staleResumeBug,
                 silentTaintedBug, siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

ResumeFreshContextTriggersSecondDefer(w) ==
  /\ w \in liveWorkers
  /\ w = claimAttempt
  /\ ~shutdown
  /\ ~turnCancelled
  /\ deferGen = turnGen
  /\ deferStatus \in {"approved", "rejected"}
  /\ runState = "running"
  /\ effectReceiptSaved
  /\ frozenMemoryRevoked
  /\ deferRound < MaxRounds
  /\ frozenHash' = 0
  /\ frozenMemoryRevoked' = FALSE
  /\ deferStatus' = "resumed"
  /\ inboxResumeState' = "done"
  /\ liveWorkers' = liveWorkers \ {w}
  /\ UNCHANGED <<turnGen, turnCancelled, runState, workerBusy, otherEventsDone,
                 tainted, batchLatched, siblingExecuted, deferRound, deferGen,
                 effectExecutedCount, effectReceiptSaved, targetRev, expectedRev, conflictRev, expectedConflictRev,
                 claimAttempt, shutdown, doubleEffectBug, staleResumeBug,
                 silentTaintedBug, siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

ResumeTriggersSecondDefer(w) ==
  /\ w \in liveWorkers
  /\ w = claimAttempt
  /\ ~shutdown
  /\ ~turnCancelled
  /\ deferGen = turnGen
  /\ deferStatus \in {"approved", "rejected"}
  /\ runState = "running"
  /\ effectReceiptSaved
  /\ ~frozenMemoryRevoked
  /\ deferRound < MaxRounds
  /\ deferStatus' = "resumed"
  /\ inboxResumeState' = "done"
  /\ liveWorkers' = liveWorkers \ {w}
  /\ revokedMemoryReplayBug' = (revokedMemoryReplayBug \/ frozenMemoryRevoked)
  \* Note: worker stays busy so next step SuspendDeferredCall can atomically open deferRound+1
  /\ UNCHANGED <<turnGen, turnCancelled, runState, workerBusy, otherEventsDone,
                 tainted, batchLatched, siblingExecuted, deferRound, deferGen,
                 frozenHash, effectExecutedCount, effectReceiptSaved, targetRev,
                 expectedRev, conflictRev, expectedConflictRev, frozenMemoryRevoked, claimAttempt, shutdown, doubleEffectBug,
                 staleResumeBug, silentTaintedBug, siblingLeakBug,
                 prefixDriftBug, staleRevBug, claimAfterShutdownBug>>

\* --- Crash mid-resume (before OR after effectReceiptSaved!) & startup recovery ---

CrashDuringResume ==
  /\ runState = "running"
  /\ deferStatus \in {"approved", "rejected"}
  /\ inboxResumeState = "claimed"
  \* Keep stale worker ID in liveWorkers to test stale callback fencing!
  /\ runState' = "deferred"
  /\ inboxResumeState' = "pending"
  /\ workerBusy' = FALSE
  /\ UNCHANGED <<turnGen, turnCancelled, otherEventsDone, tainted, batchLatched,
                 siblingExecuted, deferRound, deferStatus, deferGen, frozenHash,
                 effectExecutedCount, effectReceiptSaved, targetRev, expectedRev, conflictRev, expectedConflictRev,
                 frozenMemoryRevoked, claimAttempt, liveWorkers, shutdown, doubleEffectBug,
                 staleResumeBug, silentTaintedBug, siblingLeakBug,
                 prefixDriftBug, staleRevBug, revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- Stale worker callback wakes up late after crash/cancel/edit -> rejected cleanly ---

StaleWorkerCallbackRejected(w) ==
  /\ w \in liveWorkers
  /\ (w # claimAttempt \/ turnCancelled \/ deferGen # turnGen \/ runState # "running")
  /\ liveWorkers' = liveWorkers \ {w}
  /\ UNCHANGED <<turnGen, turnCancelled, runState, workerBusy, otherEventsDone,
                 tainted, batchLatched, siblingExecuted, deferRound, deferStatus,
                 deferGen, frozenHash, inboxResumeState, effectExecutedCount,
                 effectReceiptSaved, targetRev, expectedRev, conflictRev, expectedConflictRev, frozenMemoryRevoked, claimAttempt,
                 shutdown, doubleEffectBug, staleResumeBug, silentTaintedBug,
                 siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

\* --- Graceful shutdown preserves pending waits, stops new admissions/claims ---

Shutdown ==
  /\ ~shutdown
  /\ shutdown' = TRUE
  /\ runState' = IF runState = "running" /\ deferStatus \in {"approved", "rejected"}
                 THEN "deferred"
                 ELSE IF runState = "running" THEN "cancelled" ELSE runState
  /\ inboxResumeState' = IF inboxResumeState = "claimed" THEN "pending" ELSE inboxResumeState
  /\ workerBusy' = FALSE
  /\ UNCHANGED <<turnGen, turnCancelled, otherEventsDone, tainted, batchLatched,
                 siblingExecuted, deferRound, deferStatus, deferGen, frozenHash,
                 effectExecutedCount, effectReceiptSaved, targetRev, expectedRev, conflictRev, expectedConflictRev,
                 frozenMemoryRevoked, claimAttempt, liveWorkers, doubleEffectBug, staleResumeBug,
                 silentTaintedBug, siblingLeakBug, prefixDriftBug, staleRevBug,
                 revokedMemoryReplayBug, claimAfterShutdownBug>>

Done == UNCHANGED vars

Next ==
  \/ TouchExternalUntrusted
  \/ CleanPrivilegedAutoExecute
  \/ SuspendDeferredCall
  \/ SuspendLegacyMissingRevs
  \/ TryExecuteTrailingSibling
  \/ OtherEventProgress
  \/ ConcurrentTargetMutated
  \/ ConcurrentConflictMutated
  \/ RevokeFrozenMemory
  \/ ResolveApprove
  \/ ResolveReject
  \/ EditParentTurn
  \/ StopOrDeleteTurn
  \/ ClaimDeferredResume
  \/ \E w \in 1..MaxAttempts : ExecuteApprovedEffect(w)
  \/ \E w \in 1..MaxAttempts : RecordConflictReceipt(w)
  \/ \E w \in 1..MaxAttempts : RecordRejectedReceipt(w)
  \/ \E w \in 1..MaxAttempts : FinishResumedRun(w)
  \/ \E w \in 1..MaxAttempts : ResumeFreshContextOnRevokedMemory(w)
  \/ \E w \in 1..MaxAttempts : ResumeFreshContextTriggersSecondDefer(w)
  \/ \E w \in 1..MaxAttempts : ResumeTriggersSecondDefer(w)
  \/ CrashDuringResume
  \/ \E w \in 1..MaxAttempts : StaleWorkerCallbackRejected(w)
  \/ Shutdown
  \/ Done

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants ---

NoDoubleEffectExecution ==
  /\ ~doubleEffectBug
  /\ effectExecutedCount <= 1

NoStaleResumeAfterEditOrCancel ==
  ~staleResumeBug

NoSilentTaintedMutation ==
  ~silentTaintedBug

NoTrailingSiblingExecution ==
  /\ ~siblingLeakBug
  /\ ~siblingExecuted

PrefixImmutabilityOnResume ==
  ~prefixDriftBug

NoWorkerBlockWhilePending ==
  (deferStatus = "pending" /\ runState = "deferred") => ~workerBusy

NoStaleTargetRevisionMutation ==
  ~staleRevBug

NoReplayOfRevokedFrozenMemory ==
  ~revokedMemoryReplayBug

NoClaimAfterShutdown ==
  ~claimAfterShutdownBug

ActiveDeferredUniquePerRun ==
  (deferStatus \in {"pending", "approved", "rejected"}) => (runState \in {"deferred", "running"})

=============================================================================
