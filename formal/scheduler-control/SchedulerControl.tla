---------------------- MODULE SchedulerControl ----------------------
(***************************************************************************)
(* A faithful slice of apps/server/src/modules/scheduler/index.ts.         *)
(* Coverage: openScheduler.tick (due SELECT, immediate claim transaction,  *)
(* handler await, stale loop); openResearch.control (writes pause/cancel   *)
(* intent to runs.control); research confirmControl/scan (changes         *)
(* schedules.status later); and openChat.controlTask, which pauses,        *)
(* cancels or stops the future of an agent delegation by changing          *)
(* schedules.status in one transaction, without writing runs.control.      *)
(*                                                                         *)
(* At the start of tick(), SQLite returns every due non-research schedule. *)
(* The loop claims one row, invokes its handler, and awaits it. If the     *)
(* handler yields, a control request can commit before the tick reaches    *)
(* the remaining rows from its original snapshot.                          *)
(*                                                                         *)
(* The immediate claim transaction rechecks scheduleStatus, nextRun, and   *)
(* the pause/cancel intent that the original due query checked. This model *)
(* lets TLC enumerate every ordering of those events and verifies that a   *)
(* handler cannot start after a pause/cancel intent is recorded.           *)
(*                                                                         *)
(* Scope: two due non-research schedules, one tick, single Node event loop. *)
(* Each is either an observe delegation (controlled through research, with *)
(* a live Run so pause/cancel intent is accepted) or an agent delegation   *)
(* (controlled through chat).  Concurrent ticks/processes, restart,        *)
(* calendar/interval math, research live-Run protection, research          *)
(* stop_future, agent resume, and handler internals are out of scope.      *)
(***************************************************************************)

EXTENDS Naturals

Delegations == {"A", "B"}
Other(d) == CHOOSE o \in Delegations : o # d
VARIABLES
  phase,                  \* idle, awaitingFirst, awaitingSecond, done
  first,                  \* which delegation the tick claimed first
  purpose,                \* observe (research control) or agent (chat control)
  scheduleStatus,         \* active, paused, cancelled, future_stopped
  due,                    \* original due snapshot still has this slot due
  controlIntent,          \* none, pause, cancel, confirmedPause, confirmedCancel
  liveRun,                \* research.control(delegation, pause/cancel) needs a live Run
  agentStopped,           \* chat.controlTask committed pause, cancel or stop_future
  dispatched,             \* the scheduler handler has been invoked
  dispatchAfterControl,   \* finding flag: handler started after a stop intent
  dispatchAfterAgentStop  \* finding flag: handler started after an agent stop

vars == <<phase, first, purpose, scheduleStatus, due, controlIntent, liveRun,
          agentStopped, dispatched, dispatchAfterControl,
          dispatchAfterAgentStop>>

HasStopIntent(d) == controlIntent[d] \in {"pause", "cancel"}
Claimable(d) ==
  /\ scheduleStatus[d] = "active"
  /\ due[d]
  /\ ~HasStopIntent(d)

Init ==
  /\ phase = "idle"
  /\ first = "none"
  /\ purpose \in [Delegations -> {"observe", "agent"}]
  /\ scheduleStatus = [d \in Delegations |-> "active"]
  /\ due = [d \in Delegations |-> TRUE]
  /\ controlIntent = [d \in Delegations |-> "none"]
  /\ liveRun = [d \in Delegations |-> TRUE]
  /\ agentStopped = [d \in Delegations |-> FALSE]
  /\ dispatched = [d \in Delegations |-> FALSE]
  /\ dispatchAfterControl = [d \in Delegations |-> FALSE]
  /\ dispatchAfterAgentStop = [d \in Delegations |-> FALSE]

\* tick() enters synchronously: syncCompleted() first expires schedules past
\* their end time (both rows here are not expired), then one SELECT returns
\* both due schedules, and the first non-research row is claimed and its
\* handler is invoked before the loop's first await.
BeginTick ==
  /\ phase = "idle"
  /\ \E d \in Delegations :
       /\ scheduleStatus[d] = "active"
       /\ due[d]
       /\ controlIntent[d] = "none"
       /\ scheduleStatus[Other(d)] = "active"
       /\ due[Other(d)]
       /\ controlIntent[Other(d)] = "none"
       /\ phase' = "awaitingFirst"
       /\ first' = d
       /\ due' = [due EXCEPT ![d] = FALSE]
       /\ dispatched' = [dispatched EXCEPT ![d] = TRUE]
       /\ UNCHANGED <<purpose, scheduleStatus, controlIntent, liveRun,
                      agentStopped, dispatchAfterControl,
                      dispatchAfterAgentStop>>

\* research.control(...) runs while the first handler is pending.  The
\* request is committed as a control intent before research.scan confirms it.
\* chat.controlTask answers first for agent delegations, so only observe
\* delegations reach this path.
RequestPause ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ purpose[d] = "observe"
       /\ controlIntent[d] = "none"
       /\ liveRun[d]
       /\ controlIntent' = [controlIntent EXCEPT ![d] = "pause"]
       /\ UNCHANGED <<phase, first, purpose, scheduleStatus, due, liveRun,
                      agentStopped, dispatched, dispatchAfterControl,
                      dispatchAfterAgentStop>>

RequestCancel ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ purpose[d] = "observe"
       /\ controlIntent[d] = "none"
       /\ liveRun[d]
       /\ controlIntent' = [controlIntent EXCEPT ![d] = "cancel"]
       /\ UNCHANGED <<phase, first, purpose, scheduleStatus, due, liveRun,
                      agentStopped, dispatched, dispatchAfterControl,
                      dispatchAfterAgentStop>>

\* research.scan() can confirm the intent before the first handler returns.
\* That changes schedules.status, which the claim transaction does recheck.
ConfirmPause ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ controlIntent[d] = "pause"
       /\ scheduleStatus' = [scheduleStatus EXCEPT ![d] = "paused"]
       /\ controlIntent' = [controlIntent EXCEPT ![d] = "confirmedPause"]
       /\ UNCHANGED <<phase, first, purpose, due, liveRun, agentStopped,
                      dispatched, dispatchAfterControl,
                      dispatchAfterAgentStop>>

ConfirmCancel ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ controlIntent[d] = "cancel"
       /\ scheduleStatus' = [scheduleStatus EXCEPT ![d] = "cancelled"]
       /\ controlIntent' = [controlIntent EXCEPT ![d] = "confirmedCancel"]
       /\ liveRun' = [liveRun EXCEPT ![d] = FALSE]
       /\ UNCHANGED <<phase, first, purpose, due, agentStopped, dispatched,
                      dispatchAfterControl, dispatchAfterAgentStop>>

\* chat.controlTask(delegation, action) for an agent delegation, while the
\* first handler is pending.  One immediate transaction updates
\* delegations.state, schedules.status and task_runs; runs.control is never
\* written, so the stop is visible to the claim only through the status.
AgentPause ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ purpose[d] = "agent"
       /\ scheduleStatus[d] = "active"
       /\ scheduleStatus' = [scheduleStatus EXCEPT ![d] = "paused"]
       /\ agentStopped' = [agentStopped EXCEPT ![d] = TRUE]
       /\ UNCHANGED <<phase, first, purpose, due, controlIntent, liveRun,
                      dispatched, dispatchAfterControl,
                      dispatchAfterAgentStop>>

AgentCancel ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ purpose[d] = "agent"
       /\ scheduleStatus[d] # "cancelled"
       /\ scheduleStatus' = [scheduleStatus EXCEPT ![d] = "cancelled"]
       /\ agentStopped' = [agentStopped EXCEPT ![d] = TRUE]
       /\ UNCHANGED <<phase, first, purpose, due, controlIntent, liveRun,
                      dispatched, dispatchAfterControl,
                      dispatchAfterAgentStop>>

AgentStopFuture ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ purpose[d] = "agent"
       /\ scheduleStatus[d] \in {"active", "paused"}
       /\ scheduleStatus' = [scheduleStatus EXCEPT ![d] = "future_stopped"]
       /\ agentStopped' = [agentStopped EXCEPT ![d] = TRUE]
       /\ UNCHANGED <<phase, first, purpose, due, controlIntent, liveRun,
                      dispatched, dispatchAfterControl,
                      dispatchAfterAgentStop>>

\* The awaited handler returns. tick() immediately continues its original
\* due loop. For the remaining row it checks status, nextRun, and the
\* pause/cancel control intent in the immediate claim transaction before it
\* dispatches or advances that schedule.
FinishFirstClaimsSecond ==
  LET d == Other(first) IN
  /\ phase = "awaitingFirst"
  /\ Claimable(d)
  /\ due' = [due EXCEPT ![d] = FALSE]
  /\ dispatched' = [dispatched EXCEPT ![d] = TRUE]
  /\ dispatchAfterControl' =
       [dispatchAfterControl EXCEPT ![d] =
          dispatchAfterControl[d] \/ HasStopIntent(d)]
  /\ dispatchAfterAgentStop' =
       [dispatchAfterAgentStop EXCEPT ![d] =
          dispatchAfterAgentStop[d] \/ agentStopped[d]]
  /\ phase' = "awaitingSecond"
  /\ UNCHANGED <<first, purpose, scheduleStatus, controlIntent, liveRun,
                 agentStopped>>

FinishFirstSkipsSecond ==
  LET d == Other(first) IN
  /\ phase = "awaitingFirst"
  /\ ~Claimable(d)
  /\ due' = [due EXCEPT ![d] = FALSE]
  /\ phase' = "done"
  /\ UNCHANGED <<first, purpose, scheduleStatus, controlIntent, liveRun,
                 agentStopped, dispatched, dispatchAfterControl,
                 dispatchAfterAgentStop>>

FinishSecond ==
  /\ phase = "awaitingSecond"
  /\ phase' = "done"
  /\ UNCHANGED <<first, purpose, scheduleStatus, due, controlIntent, liveRun,
                 agentStopped, dispatched, dispatchAfterControl,
                 dispatchAfterAgentStop>>

Done ==
  /\ phase = "done"
  /\ UNCHANGED vars

Next ==
  \/ BeginTick
  \/ RequestPause
  \/ RequestCancel
  \/ ConfirmPause
  \/ ConfirmCancel
  \/ AgentPause
  \/ AgentCancel
  \/ AgentStopFuture
  \/ FinishFirstClaimsSecond
  \/ FinishFirstSkipsSecond
  \/ FinishSecond
  \/ Done

Spec == Init /\ [][Next]_vars

\* A pause or cancel intent is already committed, so no handler that had not
\* yet started may be dispatched from the stale due snapshot.
NoDispatchAfterControlIntent ==
  \A d \in Delegations : dispatchAfterControl[d] = FALSE

\* An agent delegation was paused, cancelled or stopped for the future, so no
\* handler that had not yet started may be dispatched from the stale snapshot.
NoDispatchAfterAgentStop ==
  \A d \in Delegations : dispatchAfterAgentStop[d] = FALSE

=============================================================================
