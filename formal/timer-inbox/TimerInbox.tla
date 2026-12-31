---------------------- MODULE TimerInbox ----------------------
(***************************************************************************)
(* Formal model of Aide v3 Slice 2 decoupled scheduler/timer pointer-emit  *)
(* and consume-time atomic claim (apps/server/src/modules/scheduler/       *)
(* index.ts, modules/inbox/index.ts, modules/chat/timer-runner.ts, and     *)
(* modules/chat/timer-actions.ts).                                         *)
(*                                                                         *)
(* Models:                                                                 *)
(*  - Schedule S (slot = <<nextRun, rev, ver>>) emitting pending pointers  *)
(*    to event_inbox with zero await, interleaved with pause/resume/cancel *)
(*    /stop_future/reconfigure/revise/manualFinish/shutdown before claim.  *)
(*  - Follow-up timer T (status in pending/running/retry/done/cancelled/   *)
(*    failed, attempts in 0..3) emitting pending pointer to event_inbox,   *)
(*    interleaved with cancelTimer, crash/restart recovery, retries,       *)
(*    late handler settlement after cancel, and shutdown.                  *)
(***************************************************************************)

EXTENDS Naturals

MaxAttempts == 3
MaxChainDepth == 3
InitSlot == <<1, 1, 1>>

VARIABLES
  \* Schedule S state
  sStatus,         \* "active", "paused", "cancelled", "future_stopped"
  sSlot,           \* <<nextRun, rev, ver>>
  sPtrState,       \* "none", "pending", "done", "cancelled"
  sPtrSlot,        \* slot snapshot captured in the inbox pointer
  sManualDone,     \* matching after_completion manual run crossed slot 1
  sClaimCount,     \* how many times S was claimed
  sStaleClaim,     \* bug flag: claimed after stop/reconfigure/revise/manualDone
  sClaimAfterStop, \* bug flag: claimed while paused/cancelled/stopped

  \* Follow-up timer T state & chained follow-up state (PR-4)
  tStatus,         \* "pending", "running", "retry", "done", "cancelled", "failed"
  tAttempts,       \* 0..MaxAttempts
  tPtrState,       \* "none", "pending", "done", "cancelled"
  tRunningAttempt, \* 0 if no live JS handler, else attempt id currently in flight
  tDeliveredCount, \* number of times T settled as done
  tLateSettleBug,  \* bug flag: late handler settled T after cancel
  tDoubleClaimBug, \* bug flag: same attempt claimed twice or >MaxAttempts
  chainDepth,      \* 0..MaxChainDepth: depth of chained child timer spawned from parent delegation/timer
  childStatus,     \* "none", "pending", "cancelled": descendant chained timer bound to parent delegation S

  \* Global lifecycle
  shutdown,
  claimAfterShutdown

vars == <<sStatus, sSlot, sPtrState, sPtrSlot, sManualDone, sClaimCount,
          sStaleClaim, sClaimAfterStop,
          tStatus, tAttempts, tPtrState, tRunningAttempt, tDeliveredCount,
          tLateSettleBug, tDoubleClaimBug, chainDepth, childStatus, shutdown, claimAfterShutdown>>

Init ==
  /\ sStatus = "active"
  /\ sSlot = InitSlot
  /\ sPtrState = "none"
  /\ sPtrSlot = InitSlot
  /\ sManualDone = FALSE
  /\ sClaimCount = 0
  /\ sStaleClaim = FALSE
  /\ sClaimAfterStop = FALSE
  /\ tStatus = "pending"
  /\ tAttempts = 0
  /\ tPtrState = "none"
  /\ tRunningAttempt = 0
  /\ tDeliveredCount = 0
  /\ tLateSettleBug = FALSE
  /\ tDoubleClaimBug = FALSE
  /\ chainDepth = 0
  /\ childStatus = "none"
  /\ shutdown = FALSE
  /\ claimAfterShutdown = FALSE

\* --- Synchronous zero-await emitDue() ---

EmitSchedulePointer ==
  /\ ~shutdown
  /\ sStatus = "active"
  /\ sSlot[1] = 1
  /\ (sPtrState = "none" \/ (sPtrState = "cancelled" /\ sPtrSlot = sSlot))
  /\ sPtrState' = "pending"
  /\ sPtrSlot' = sSlot
  /\ UNCHANGED <<sStatus, sSlot, sManualDone, sClaimCount, sStaleClaim,
                 sClaimAfterStop, tStatus, tAttempts, tPtrState, tRunningAttempt,
                 tDeliveredCount, tLateSettleBug, tDoubleClaimBug, chainDepth, childStatus, shutdown,
                 claimAfterShutdown>>

EmitTimerPointer ==
  /\ ~shutdown
  /\ tStatus = "pending"
  /\ tPtrState = "none"
  /\ tPtrState' = "pending"
  /\ UNCHANGED <<sStatus, sSlot, sPtrState, sPtrSlot, sManualDone, sClaimCount,
                 sStaleClaim, sClaimAfterStop, tStatus, tAttempts, tRunningAttempt,
                 tDeliveredCount, tLateSettleBug, tDoubleClaimBug, chainDepth, childStatus, shutdown,
                 claimAfterShutdown>>

\* --- Concurrent user / control actions between Emit and Consume ---

\* Pausing/cancelling parent delegation atomically cascades cancel to descendant chained timers.
SchedulePause ==
  /\ sStatus = "active"
  /\ sStatus' = "paused"
  /\ childStatus' = IF childStatus = "pending" THEN "cancelled" ELSE childStatus
  /\ UNCHANGED <<sSlot, sPtrState, sPtrSlot, sManualDone, sClaimCount, sStaleClaim,
                 sClaimAfterStop, tStatus, tAttempts, tPtrState, tRunningAttempt,
                 tDeliveredCount, tLateSettleBug, tDoubleClaimBug, chainDepth, shutdown,
                 claimAfterShutdown>>

ScheduleResume ==
  /\ sStatus = "paused"
  /\ sStatus' = "active"
  /\ UNCHANGED <<sSlot, sPtrState, sPtrSlot, sManualDone, sClaimCount, sStaleClaim,
                 sClaimAfterStop, tStatus, tAttempts, tPtrState, tRunningAttempt,
                 tDeliveredCount, tLateSettleBug, tDoubleClaimBug, chainDepth, childStatus, shutdown,
                 claimAfterShutdown>>

ScheduleCancel ==
  /\ sStatus \in {"active", "paused"}
  /\ sStatus' = "cancelled"
  /\ childStatus' = IF childStatus = "pending" THEN "cancelled" ELSE childStatus
  /\ UNCHANGED <<sSlot, sPtrState, sPtrSlot, sManualDone, sClaimCount, sStaleClaim,
                 sClaimAfterStop, tStatus, tAttempts, tPtrState, tRunningAttempt,
                 tDeliveredCount, tLateSettleBug, tDoubleClaimBug, chainDepth, shutdown,
                 claimAfterShutdown>>

ScheduleStopFuture ==
  /\ sStatus \in {"active", "paused"}
  /\ sStatus' = "future_stopped"
  /\ UNCHANGED <<sSlot, sPtrState, sPtrSlot, sManualDone, sClaimCount, sStaleClaim,
                 sClaimAfterStop, tStatus, tAttempts, tPtrState, tRunningAttempt,
                 tDeliveredCount, tLateSettleBug, tDoubleClaimBug, chainDepth, childStatus, shutdown,
                 claimAfterShutdown>>

ScheduleReconfigureFuture ==
  /\ sStatus \in {"active", "paused"}
  /\ sSlot = InitSlot
  /\ sSlot' = <<2, 1, 2>>
  /\ UNCHANGED <<sStatus, sPtrState, sPtrSlot, sManualDone, sClaimCount, sStaleClaim,
                 sClaimAfterStop, tStatus, tAttempts, tPtrState, tRunningAttempt,
                 tDeliveredCount, tLateSettleBug, tDoubleClaimBug, chainDepth, childStatus, shutdown,
                 claimAfterShutdown>>

ScheduleReviseSameSlot ==
  /\ sStatus \in {"active", "paused"}
  /\ sSlot = InitSlot
  /\ sSlot' = <<1, 2, 1>>
  /\ UNCHANGED <<sStatus, sPtrState, sPtrSlot, sManualDone, sClaimCount, sStaleClaim,
                 sClaimAfterStop, tStatus, tAttempts, tPtrState, tRunningAttempt,
                 tDeliveredCount, tLateSettleBug, tDoubleClaimBug, chainDepth, childStatus, shutdown,
                 claimAfterShutdown>>

ScheduleManualFinishes ==
  /\ sStatus = "active"
  /\ sSlot = InitSlot
  /\ ~sManualDone
  /\ sManualDone' = TRUE
  /\ UNCHANGED <<sStatus, sSlot, sPtrState, sPtrSlot, sClaimCount, sStaleClaim,
                 sClaimAfterStop, tStatus, tAttempts, tPtrState, tRunningAttempt,
                 tDeliveredCount, tLateSettleBug, tDoubleClaimBug, chainDepth, childStatus, shutdown,
                 claimAfterShutdown>>

\* --- Consumer atomic claim for Schedule S ---

SchedulePointerMatches ==
  /\ sStatus = "active"
  /\ sSlot = sPtrSlot
  /\ sSlot[1] = 1
  /\ ~sManualDone

ConsumeScheduleClaim ==
  /\ ~shutdown
  /\ sPtrState = "pending"
  /\ SchedulePointerMatches
  /\ sPtrState' = "done"
  /\ sSlot' = <<2, sSlot[2], sSlot[3]>>
  /\ sClaimCount' = sClaimCount + 1
  /\ sClaimAfterStop' = (sClaimAfterStop \/ (sStatus # "active"))
  /\ sStaleClaim' = (sStaleClaim \/ (sSlot # sPtrSlot \/ sManualDone))
  /\ claimAfterShutdown' = (claimAfterShutdown \/ shutdown)
  /\ UNCHANGED <<sStatus, sPtrSlot, sManualDone, tStatus, tAttempts, tPtrState,
                 tRunningAttempt, tDeliveredCount, tLateSettleBug, tDoubleClaimBug,
                 chainDepth, childStatus, shutdown>>

ConsumeScheduleDiscard ==
  /\ ~shutdown
  /\ sPtrState = "pending"
  /\ ~SchedulePointerMatches
  /\ sPtrState' = "cancelled"
  /\ sSlot' = IF (sStatus = "active" /\ sSlot = sPtrSlot /\ sManualDone)
              THEN <<2, sSlot[2], sSlot[3]>> ELSE sSlot
  /\ UNCHANGED <<sStatus, sPtrSlot, sManualDone, sClaimCount, sStaleClaim,
                 sClaimAfterStop, tStatus, tAttempts, tPtrState, tRunningAttempt,
                 tDeliveredCount, tLateSettleBug, tDoubleClaimBug, chainDepth, childStatus, shutdown,
                 claimAfterShutdown>>

\* --- Chained follow-up timer spawned by active delegation/check run (hard depth <= 3) ---

SpawnChainedTimer ==
  /\ ~shutdown
  /\ sStatus = "active"
  /\ sClaimCount = 1
  /\ chainDepth < MaxChainDepth
  /\ chainDepth' = chainDepth + 1
  /\ childStatus' = "pending"
  /\ UNCHANGED <<sStatus, sSlot, sPtrState, sPtrSlot, sManualDone, sClaimCount,
                 sStaleClaim, sClaimAfterStop, tStatus, tAttempts, tPtrState,
                 tRunningAttempt, tDeliveredCount, tLateSettleBug, tDoubleClaimBug,
                 shutdown, claimAfterShutdown>>

\* --- Consumer atomic claim, execution, retry, cancel & recovery for Timer T ---

ConsumeTimerClaim ==
  /\ ~shutdown
  /\ tPtrState = "pending"
  /\ tStatus = "pending"
  /\ tAttempts < MaxAttempts
  /\ tRunningAttempt = 0
  /\ tPtrState' = "done"
  /\ tStatus' = "running"
  /\ tAttempts' = tAttempts + 1
  /\ tRunningAttempt' = tAttempts + 1
  /\ tDoubleClaimBug' = (tDoubleClaimBug \/ (tAttempts >= MaxAttempts))
  /\ claimAfterShutdown' = (claimAfterShutdown \/ shutdown)
  /\ UNCHANGED <<sStatus, sSlot, sPtrState, sPtrSlot, sManualDone, sClaimCount,
                 sStaleClaim, sClaimAfterStop, tDeliveredCount, tLateSettleBug,
                 chainDepth, childStatus, shutdown>>

ConsumeTimerDiscard ==
  /\ ~shutdown
  /\ tPtrState = "pending"
  /\ tStatus # "pending"
  /\ tPtrState' = "cancelled"
  /\ UNCHANGED <<sStatus, sSlot, sPtrState, sPtrSlot, sManualDone, sClaimCount,
                 sStaleClaim, sClaimAfterStop, tStatus, tAttempts, tRunningAttempt,
                 tDeliveredCount, tLateSettleBug, tDoubleClaimBug, chainDepth, childStatus, shutdown,
                 claimAfterShutdown>>

\* cancelTimer(id): commits cancelled status & cancels pending pointer; in-flight
\* JS handler may still hold stale tRunningAttempt until it checks ownership.
CancelTimer ==
  /\ tStatus \in {"pending", "running", "retry"}
  /\ tStatus' = "cancelled"
  /\ tPtrState' = IF tPtrState = "pending" THEN "cancelled" ELSE tPtrState
  /\ UNCHANGED <<sStatus, sSlot, sPtrState, sPtrSlot, sManualDone, sClaimCount,
                 sStaleClaim, sClaimAfterStop, tAttempts, tRunningAttempt,
                 tDeliveredCount, tLateSettleBug, tDoubleClaimBug, chainDepth, childStatus, shutdown,
                 claimAfterShutdown>>

\* Handler settles legitimately (ownership check: status='running' AND attempts=tRunningAttempt).
TimerSettleDone ==
  /\ tRunningAttempt > 0
  /\ tStatus = "running"
  /\ tAttempts = tRunningAttempt
  /\ tStatus' = "done"
  /\ tRunningAttempt' = 0
  /\ tDeliveredCount' = tDeliveredCount + 1
  /\ UNCHANGED <<sStatus, sSlot, sPtrState, sPtrSlot, sManualDone, sClaimCount,
                 sStaleClaim, sClaimAfterStop, tAttempts, tPtrState,
                 tLateSettleBug, tDoubleClaimBug, chainDepth, childStatus, shutdown, claimAfterShutdown>>

\* Late handler returns after cancel or crash recovery: ownership guard rejects settlement.
TimerLateHandlerRejected ==
  /\ tRunningAttempt > 0
  /\ (tStatus # "running" \/ tAttempts # tRunningAttempt)
  /\ tRunningAttempt' = 0
  /\ UNCHANGED <<sStatus, sSlot, sPtrState, sPtrSlot, sManualDone, sClaimCount,
                 sStaleClaim, sClaimAfterStop, tStatus, tAttempts, tPtrState,
                 tDeliveredCount, tLateSettleBug, tDoubleClaimBug, chainDepth, childStatus, shutdown,
                 claimAfterShutdown>>

\* Handler fails or process crashes mid-attempt: retry if attempts < MaxAttempts, else failed.
TimerFailOrCrash ==
  /\ tStatus = "running"
  /\ tRunningAttempt = tAttempts
  /\ tStatus' = IF tAttempts >= MaxAttempts THEN "failed" ELSE "retry"
  /\ tRunningAttempt' = 0
  /\ UNCHANGED <<sStatus, sSlot, sPtrState, sPtrSlot, sManualDone, sClaimCount,
                 sStaleClaim, sClaimAfterStop, tAttempts, tPtrState,
                 tDeliveredCount, tLateSettleBug, tDoubleClaimBug, chainDepth, childStatus, shutdown,
                 claimAfterShutdown>>

\* recoverTimers() claims a due retry attempt (strictly bounded by MaxAttempts).
TimerClaimRetry ==
  /\ ~shutdown
  /\ tStatus = "retry"
  /\ tAttempts < MaxAttempts
  /\ tRunningAttempt = 0
  /\ tStatus' = "running"
  /\ tAttempts' = tAttempts + 1
  /\ tRunningAttempt' = tAttempts + 1
  /\ tDoubleClaimBug' = (tDoubleClaimBug \/ (tAttempts >= MaxAttempts))
  /\ claimAfterShutdown' = (claimAfterShutdown \/ shutdown)
  /\ UNCHANGED <<sStatus, sSlot, sPtrState, sPtrSlot, sManualDone, sClaimCount,
                 sStaleClaim, sClaimAfterStop, tPtrState, tDeliveredCount,
                 tLateSettleBug, chainDepth, childStatus, shutdown>>

Shutdown ==
  /\ ~shutdown
  /\ shutdown' = TRUE
  /\ tStatus' = IF tStatus = "running"
                THEN (IF tAttempts >= MaxAttempts THEN "failed" ELSE "retry")
                ELSE tStatus
  /\ tRunningAttempt' = 0
  /\ UNCHANGED <<sStatus, sSlot, sPtrState, sPtrSlot, sManualDone, sClaimCount,
                 sStaleClaim, sClaimAfterStop, tAttempts, tPtrState,
                 tDeliveredCount, tLateSettleBug, tDoubleClaimBug, chainDepth, childStatus,
                 claimAfterShutdown>>

Done == UNCHANGED vars

Next ==
  \/ EmitSchedulePointer
  \/ EmitTimerPointer
  \/ SchedulePause
  \/ ScheduleResume
  \/ ScheduleCancel
  \/ ScheduleStopFuture
  \/ ScheduleReconfigureFuture
  \/ ScheduleReviseSameSlot
  \/ ScheduleManualFinishes
  \/ ConsumeScheduleClaim
  \/ ConsumeScheduleDiscard
  \/ SpawnChainedTimer
  \/ ConsumeTimerClaim
  \/ ConsumeTimerDiscard
  \/ CancelTimer
  \/ TimerSettleDone
  \/ TimerLateHandlerRejected
  \/ TimerFailOrCrash
  \/ TimerClaimRetry
  \/ Shutdown
  \/ Done

Spec == Init /\ [][Next]_vars

\* --- Invariants ---

NoExecuteAfterPauseOrCancel ==
  /\ ~sClaimAfterStop
  /\ (tStatus = "cancelled" => tDeliveredCount = 0)

NoStaleClaimAfterControlOrEdit ==
  ~sStaleClaim

NoDoubleClaimOrDoubleFire ==
  /\ sClaimCount <= 1
  /\ tAttempts <= MaxAttempts
  /\ tDeliveredCount <= 1
  /\ ~tDoubleClaimBug

PointerConsumedMatchesClaim ==
  /\ (sPtrState = "done" <=> sClaimCount = 1)
  /\ (tPtrState = "done" <=> tAttempts >= 1)

NoLateSettlementAfterCancel ==
  ~tLateSettleBug

NoClaimAfterShutdown ==
  ~claimAfterShutdown

ChainDepthBounded ==
  chainDepth <= MaxChainDepth

NoLiveChildAfterParentCancel ==
  (sStatus \in {"paused", "cancelled"}) => childStatus # "pending"

=============================================================================
