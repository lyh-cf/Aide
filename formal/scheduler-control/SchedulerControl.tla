---------------------- MODULE SchedulerControl ----------------------
(***************************************************************************)
(* A faithful slice of apps/server/src/modules/scheduler/index.ts and      *)
(* apps/server/src/modules/chat/delegation-runner.ts (Aide v2.0).          *)
(*                                                                         *)
(* Coverage: openScheduler.tick (due SELECT, immediate claim transaction,  *)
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
(* Concurrent ticks/processes, crash recovery, calendar/interval math,     *)
(* syncCompleted expiry before SELECT, agent resume, and handler internals *)
(* are out of scope.                                                       *)
(***************************************************************************)

EXTENDS Naturals

Delegations == {"A", "B"}
Other(d) == CHOOSE o \in Delegations : o # d

VARIABLES
  phase,                    \* idle, awaitingFirst, awaitingSecond, done
  first,                    \* which delegation the tick claimed first
  scheduleStatus,           \* active, paused, cancelled, future_stopped
  snapshotSlot,             \* row.nextRun captured in tick()'s initial due SELECT
  currentSlot,              \* current.nextRun in schedules table (1 = due, 2 = future, 0 = cleared)
  due,                      \* original due loop still has this row pending
  agentStopped,             \* chat.controlTask committed pause, cancel, or stop_future
  reconfiguredFuture,       \* scheduler.configure moved nextRun to a future slot
  dispatched,               \* scheduler invoked handler(delegation, at)
  dispatchAfterAgentStop,   \* finding flag: handler started after agent stop
  dispatchStaleAfterReconf  \* finding flag: handler started from stale slot after reconfigure

vars == <<phase, first, scheduleStatus, snapshotSlot, currentSlot, due,
          agentStopped, reconfiguredFuture, dispatched,
          dispatchAfterAgentStop, dispatchStaleAfterReconf>>

\* Matches scheduler/index.ts lines 275-280:
\* current && current.status === 'active' && current.nextRun === row.nextRun
Claimable(d) ==
  /\ scheduleStatus[d] = "active"
  /\ currentSlot[d] = snapshotSlot[d]
  /\ due[d]

Init ==
  /\ phase = "idle"
  /\ first = "none"
  /\ scheduleStatus = [d \in Delegations |-> "active"]
  /\ snapshotSlot = [d \in Delegations |-> 1]
  /\ currentSlot = [d \in Delegations |-> 1]
  /\ due = [d \in Delegations |-> TRUE]
  /\ agentStopped = [d \in Delegations |-> FALSE]
  /\ reconfiguredFuture = [d \in Delegations |-> FALSE]
  /\ dispatched = [d \in Delegations |-> FALSE]
  /\ dispatchAfterAgentStop = [d \in Delegations |-> FALSE]
  /\ dispatchStaleAfterReconf = [d \in Delegations |-> FALSE]

\* tick() enters synchronously: syncCompleted(at) runs first, then one SELECT
\* returns both due schedules (nextRun = 1 <= at), and the first row is claimed
\* in an immediate transaction and its async handler is invoked before the first await.
BeginTick ==
  /\ phase = "idle"
  /\ \E d \in Delegations :
       /\ Claimable(d)
       /\ Claimable(Other(d))
       /\ phase' = "awaitingFirst"
       /\ first' = d
       /\ due' = [due EXCEPT ![d] = FALSE]
       /\ currentSlot' = [currentSlot EXCEPT ![d] = 2]
       /\ dispatched' = [dispatched EXCEPT ![d] = TRUE]
       /\ UNCHANGED <<scheduleStatus, snapshotSlot, agentStopped,
                      reconfiguredFuture, dispatchAfterAgentStop,
                      dispatchStaleAfterReconf>>

\* chat.controlTask(delegation, 'pause') while the first handler is awaited.
AgentPause ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ scheduleStatus[d] = "active"
       /\ scheduleStatus' = [scheduleStatus EXCEPT ![d] = "paused"]
       /\ agentStopped' = [agentStopped EXCEPT ![d] = TRUE]
       /\ UNCHANGED <<phase, first, snapshotSlot, currentSlot, due,
                      reconfiguredFuture, dispatched, dispatchAfterAgentStop,
                      dispatchStaleAfterReconf>>

\* chat.controlTask(delegation, 'cancel') while the first handler is awaited.
AgentCancel ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ scheduleStatus[d] # "cancelled"
       /\ scheduleStatus' = [scheduleStatus EXCEPT ![d] = "cancelled"]
       /\ agentStopped' = [agentStopped EXCEPT ![d] = TRUE]
       /\ UNCHANGED <<phase, first, snapshotSlot, currentSlot, due,
                      reconfiguredFuture, dispatched, dispatchAfterAgentStop,
                      dispatchStaleAfterReconf>>

\* chat.controlTask(delegation, 'stop_future') while the first handler is awaited.
AgentStopFuture ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ scheduleStatus[d] \in {"active", "paused"}
       /\ scheduleStatus' = [scheduleStatus EXCEPT ![d] = "future_stopped"]
       /\ agentStopped' = [agentStopped EXCEPT ![d] = TRUE]
       /\ UNCHANGED <<phase, first, snapshotSlot, currentSlot, due,
                      reconfiguredFuture, dispatched, dispatchAfterAgentStop,
                      dispatchStaleAfterReconf>>

\* scheduler.configure(delegation, newFuturePlan, at) while the first handler is awaited:
\* moves schedules.nextRun to a new future timestamp (> at) and increments schedule_version.
ReconfigureFuture ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ scheduleStatus[d] # "cancelled"
       /\ ~agentStopped[d]
       /\ currentSlot[d] = 1
       /\ currentSlot' = [currentSlot EXCEPT ![d] = 2]
       /\ scheduleStatus' =
            [scheduleStatus EXCEPT ![d] =
               IF scheduleStatus[d] = "paused" THEN "paused" ELSE "active"]
       /\ reconfiguredFuture' = [reconfiguredFuture EXCEPT ![d] = TRUE]
       /\ UNCHANGED <<phase, first, snapshotSlot, due, agentStopped,
                      dispatched, dispatchAfterAgentStop,
                      dispatchStaleAfterReconf>>

\* The first awaited handler returns; tick() continues its due snapshot loop.
FinishFirstClaimsSecond ==
  LET d == Other(first) IN
  /\ phase = "awaitingFirst"
  /\ Claimable(d)
  /\ due' = [due EXCEPT ![d] = FALSE]
  /\ currentSlot' = [currentSlot EXCEPT ![d] = 2]
  /\ dispatched' = [dispatched EXCEPT ![d] = TRUE]
  /\ dispatchAfterAgentStop' =
       [dispatchAfterAgentStop EXCEPT ![d] =
          dispatchAfterAgentStop[d] \/ agentStopped[d]]
  /\ dispatchStaleAfterReconf' =
       [dispatchStaleAfterReconf EXCEPT ![d] =
          dispatchStaleAfterReconf[d] \/ reconfiguredFuture[d]]
  /\ phase' = "awaitingSecond"
  /\ UNCHANGED <<first, scheduleStatus, snapshotSlot, agentStopped,
                 reconfiguredFuture>>

FinishFirstSkipsSecond ==
  LET d == Other(first) IN
  /\ phase = "awaitingFirst"
  /\ ~Claimable(d)
  /\ due' = [due EXCEPT ![d] = FALSE]
  /\ phase' = "done"
  /\ UNCHANGED <<first, scheduleStatus, snapshotSlot, currentSlot,
                 agentStopped, reconfiguredFuture, dispatched,
                 dispatchAfterAgentStop, dispatchStaleAfterReconf>>

FinishSecond ==
  /\ phase = "awaitingSecond"
  /\ phase' = "done"
  /\ UNCHANGED <<first, scheduleStatus, snapshotSlot, currentSlot, due,
                 agentStopped, reconfiguredFuture, dispatched,
                 dispatchAfterAgentStop, dispatchStaleAfterReconf>>

Done ==
  /\ phase = "done"
  /\ UNCHANGED vars

Next ==
  \/ BeginTick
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

=============================================================================
