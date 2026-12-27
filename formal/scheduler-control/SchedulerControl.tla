---------------------- MODULE SchedulerControl ----------------------
(***************************************************************************)
(* A faithful slice of apps/server/src/modules/scheduler/index.ts and      *)
(* apps/server/src/modules/chat/delegation-runner.ts (Aide v2.0).          *)
(*                                                                         *)
(* Coverage: openScheduler.tick (due SELECT, atomic enqueue then advance,  *)
(* handler await, stale due loop), openScheduler.configure (schedule edit  *)
(* advancing nextRun to a future slot while a tick handler is awaited),    *)
(* and openDelegationRunner.controlTask (exposed as chat.controlTask),     *)
(* which pauses, cancels, or stops future runs of an agent delegation by   *)
(* updating schedules.status in one immediate SQLite transaction.          *)
(*                                                                         *)
(* Retired v1 research/observe path (openResearch.control / runs.control)  *)
(* was physically removed in ADR 165 & ADR 168 (commits d9990ed, 35fa647); *)
(* SchedulePlan.purpose is exclusively 'agent'.                            *)
(*                                                                         *)
(* Scope: two due agent schedules, one tick, single Node event loop.       *)
(* The first claim succeeds. The second may be busy, or a manual run     *)
(* may finish across its after_completion slot. No await separates       *)
(* the single UPDATE commit from handler entry. dispatched records this   *)
(* event even after pause/cancel. Daily cap admission, retries,            *)
(* concurrent ticks/processes, crash recovery, calendar/interval math,     *)
(* syncCompleted expiry before SELECT, agent resume, and handler internals *)
(* are out of scope.                                                       *)
(***************************************************************************)

EXTENDS Naturals

Delegations == {"A", "B"}
Other(d) == CHOOSE o \in Delegations : o # d

\* Slot identity is <<nextRun, revision, schedule_version>>. Time 1 is due,
\* time 2 represents a consumed or postponed slot. Both start at version (1, 1).
InitialSlot == <<1, 1, 1>>

VARIABLES
  phase,                    \* idle, awaitingFirst, awaitingSecond, done
  first,                    \* which delegation the tick claimed first
  manualFinished,           \* a matching manual run crossed the second slot while waiting
  scheduleStatus,           \* active, paused, cancelled, future_stopped
  snapshotSlot,             \* slot identity from tick()'s initial due SELECT
  currentSlot,              \* slot identity read inside the immediate transaction
  due,                      \* original due loop still has this row pending
  agentStopped,             \* chat.controlTask committed pause, cancel, or stop_future
  reconfiguredFuture,       \* scheduler.configure moved nextRun to a future slot
  dispatched,               \* committed task_runs entry and invoked handler(delegation, at, runId)
  dispatchAfterAgentStop,   \* finding flag: handler started after agent stop
  dispatchStaleAfterReconf  \* finding flag: handler started from stale slot after reconfigure

vars == <<phase, first, manualFinished, scheduleStatus, snapshotSlot, currentSlot, due,
          agentStopped, reconfiguredFuture, dispatched,
          dispatchAfterAgentStop, dispatchStaleAfterReconf>>

\* The schedule must still be active and match all three snapshot fields.
Claimable(d) ==
  /\ scheduleStatus[d] = "active"
  /\ currentSlot[d] = snapshotSlot[d]
  /\ due[d]

Init ==
  /\ phase = "idle"
  /\ first = "none"
  /\ manualFinished = FALSE
  /\ scheduleStatus = [d \in Delegations |-> "active"]
  /\ snapshotSlot = [d \in Delegations |-> InitialSlot]
  /\ currentSlot = [d \in Delegations |-> InitialSlot]
  /\ due = [d \in Delegations |-> TRUE]
  /\ agentStopped = [d \in Delegations |-> FALSE]
  /\ reconfiguredFuture = [d \in Delegations |-> FALSE]
  /\ dispatched = [d \in Delegations |-> FALSE]
  /\ dispatchAfterAgentStop = [d \in Delegations |-> FALSE]
  /\ dispatchStaleAfterReconf = [d \in Delegations |-> FALSE]

\* tick() enters synchronously: syncCompleted(at) runs first, then one SELECT
\* returns both due schedules (nextRun = 1 <= at), and the first row is claimed
\* in an immediate transaction. onClaim sees the original slot and inserts
\* queued before the sole schedule UPDATE. Handler entry precedes the first await.
BeginTick ==
  /\ phase = "idle"
  /\ \E d \in Delegations :
       /\ Claimable(d)
       /\ Claimable(Other(d))
       /\ phase' = "awaitingFirst"
       /\ first' = d
       /\ due' = [due EXCEPT ![d] = FALSE]
       /\ currentSlot' = [currentSlot EXCEPT ![d][1] = 2]
       /\ dispatched' = [dispatched EXCEPT ![d] = TRUE]
       /\ UNCHANGED <<manualFinished, scheduleStatus, snapshotSlot, agentStopped,
                      reconfiguredFuture, dispatchAfterAgentStop,
                      dispatchStaleAfterReconf>>

\* A matching after_completion run finishes at or after the due instant.
\* Its completion is observable before the second claim, but nextRun is still overdue.
ManualFinishes ==
  /\ phase = "awaitingFirst"
  /\ ~manualFinished
  /\ Claimable(Other(first))
  /\ manualFinished' = TRUE
  /\ UNCHANGED <<phase, first, scheduleStatus, snapshotSlot, currentSlot, due,
                 agentStopped, reconfiguredFuture, dispatched,
                 dispatchAfterAgentStop, dispatchStaleAfterReconf>>

\* chat.controlTask(delegation, 'pause') while the first handler is awaited.
AgentPause ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ scheduleStatus[d] = "active"
       /\ scheduleStatus' = [scheduleStatus EXCEPT ![d] = "paused"]
       /\ agentStopped' = [agentStopped EXCEPT ![d] = TRUE]
       /\ UNCHANGED <<phase, first, manualFinished, snapshotSlot, currentSlot, due,
                      reconfiguredFuture, dispatched, dispatchAfterAgentStop,
                      dispatchStaleAfterReconf>>

\* chat.controlTask(delegation, 'cancel') while the first handler is awaited.
AgentCancel ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ scheduleStatus[d] # "cancelled"
       /\ scheduleStatus' = [scheduleStatus EXCEPT ![d] = "cancelled"]
       /\ agentStopped' = [agentStopped EXCEPT ![d] = TRUE]
       /\ UNCHANGED <<phase, first, manualFinished, snapshotSlot, currentSlot, due,
                      reconfiguredFuture, dispatched, dispatchAfterAgentStop,
                      dispatchStaleAfterReconf>>

\* chat.controlTask(delegation, 'stop_future') while the first handler is awaited.
AgentStopFuture ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ scheduleStatus[d] \in {"active", "paused"}
       /\ scheduleStatus' = [scheduleStatus EXCEPT ![d] = "future_stopped"]
       /\ agentStopped' = [agentStopped EXCEPT ![d] = TRUE]
       /\ UNCHANGED <<phase, first, manualFinished, snapshotSlot, currentSlot, due,
                      reconfiguredFuture, dispatched, dispatchAfterAgentStop,
                      dispatchStaleAfterReconf>>

\* scheduler.configure(delegation, newFuturePlan, at) while the first handler is awaited:
\* moves schedules.nextRun to a new future timestamp (> at) and increments schedule_version.
ReconfigureFuture ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ scheduleStatus[d] # "cancelled"
       /\ ~agentStopped[d]
       /\ currentSlot[d] = InitialSlot
       /\ currentSlot' = [currentSlot EXCEPT ![d] = <<2, 1, 2>>]
       /\ scheduleStatus' =
            [scheduleStatus EXCEPT ![d] =
               IF scheduleStatus[d] = "paused" THEN "paused" ELSE "active"]
       /\ reconfiguredFuture' = [reconfiguredFuture EXCEPT ![d] = TRUE]
       /\ UNCHANGED <<phase, first, manualFinished, snapshotSlot, due, agentStopped,
                      dispatched, dispatchAfterAgentStop,
                      dispatchStaleAfterReconf>>

\* The first awaited handler returns; tick() continues its due snapshot loop.
FinishFirstClaimsSecond ==
  LET d == Other(first) IN
  /\ phase = "awaitingFirst"
  /\ Claimable(d)
  /\ ~manualFinished
  /\ due' = [due EXCEPT ![d] = FALSE]
  /\ currentSlot' = [currentSlot EXCEPT ![d][1] = 2]
  /\ dispatched' = [dispatched EXCEPT ![d] = TRUE]
  /\ dispatchAfterAgentStop' =
       [dispatchAfterAgentStop EXCEPT ![d] =
          dispatchAfterAgentStop[d] \/ agentStopped[d]]
  /\ dispatchStaleAfterReconf' =
       [dispatchStaleAfterReconf EXCEPT ![d] =
          dispatchStaleAfterReconf[d] \/ reconfiguredFuture[d]]
  /\ phase' = "awaitingSecond"
  /\ UNCHANGED <<first, manualFinished, scheduleStatus, snapshotSlot, agentStopped,
                 reconfiguredFuture>>

\* Stale slots and busy rejections do not write the schedule. A still-matching
\* slot crossed by a manual completion is rescheduled before calling the hook.
FinishFirstSkipsSecond ==
  LET d == Other(first) IN
  /\ phase = "awaitingFirst"
  /\ due[d]
  /\ currentSlot' = IF Claimable(d) /\ manualFinished
                     THEN [currentSlot EXCEPT ![d][1] = 2] ELSE currentSlot
  /\ due' = [due EXCEPT ![d] = FALSE]
  /\ phase' = "done"
  /\ UNCHANGED <<first, manualFinished, scheduleStatus, snapshotSlot,
                 agentStopped, reconfiguredFuture, dispatched,
                 dispatchAfterAgentStop, dispatchStaleAfterReconf>>

FinishSecond ==
  /\ phase = "awaitingSecond"
  /\ phase' = "done"
  /\ UNCHANGED <<first, manualFinished, scheduleStatus, snapshotSlot, currentSlot, due,
                 agentStopped, reconfiguredFuture, dispatched,
                 dispatchAfterAgentStop, dispatchStaleAfterReconf>>

Done ==
  /\ phase = "done"
  /\ UNCHANGED vars

Next ==
  \/ BeginTick
  \/ ManualFinishes
  \/ AgentPause
  \/ AgentCancel
  \/ AgentStopFuture
  \/ ReconfigureFuture
  \/ FinishFirstClaimsSecond
  \/ FinishFirstSkipsSecond
  \/ FinishSecond
  \/ Done

Spec == Init /\ [][Next]_vars

\* An agent delegation paused, cancelled, or stopped for the future must never
\* be dispatched from a stale due snapshot.
NoDispatchAfterAgentStop ==
  \A d \in Delegations : dispatchAfterAgentStop[d] = FALSE

\* An agent delegation reconfigured to a future nextRun while tick() is awaiting
\* another handler must never be dispatched from the stale due snapshot.
NoStaleDispatchAfterReconfigure ==
  \A d \in Delegations : dispatchStaleAfterReconf[d] = FALSE

\* Completion resets an interval without consuming a new automatic run.
NoDispatchAfterManualCompletion ==
  manualFinished => ~dispatched[Other(first)]

AdvanceMatchesDispatch ==
  \A d \in Delegations :
    (currentSlot[d] # snapshotSlot[d]) <=>
      (dispatched[d] \/ reconfiguredFuture[d] \/
        (phase = "done" /\ manualFinished /\ d = Other(first) /\ scheduleStatus[d] = "active"))

=============================================================================
