---------------------- MODULE SchedulerControl ----------------------
(***************************************************************************)
(* A faithful slice of apps/server/src/modules/scheduler/index.ts.         *)
(* Coverage: openScheduler.tick (due SELECT, immediate claim transaction,  *)
(* handler await, stale loop); openResearch.control (writes pause/cancel   *)
(* intent to runs.control); and research confirmControl/scan (changes      *)
(* schedules.status later).                                                *)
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
(* Scope: two due non-research schedules, one tick, single Node event loop, *)
(* and both delegations have a live Run so pause/cancel intent is accepted. *)
(* Concurrent ticks/processes, restart, calendar/interval math, research    *)
(* live-Run protection, stop_future, and handler internals are out of scope.*)
(***************************************************************************)

EXTENDS Naturals

Delegations == {"A", "B"}
Other(d) == CHOOSE o \in Delegations : o # d
VARIABLES
  phase,                  \* idle, awaitingFirst, awaitingSecond, done
  first,                  \* which delegation the tick claimed first
  scheduleStatus,         \* active, paused, cancelled
  due,                    \* original due snapshot still has this slot due
  controlIntent,          \* none, pause, cancel, confirmedPause, confirmedCancel
  liveRun,                \* research.control(delegation, pause/cancel) needs a live Run
  dispatched,             \* the scheduler handler has been invoked
  dispatchAfterControl    \* finding flag: handler started after a stop intent

vars == <<phase, first, scheduleStatus, due, controlIntent, liveRun,
          dispatched, dispatchAfterControl>>

HasStopIntent(d) == controlIntent[d] \in {"pause", "cancel"}
Claimable(d) ==
  /\ scheduleStatus[d] = "active"
  /\ due[d]
  /\ ~HasStopIntent(d)

Init ==
  /\ phase = "idle"
  /\ first = "none"
  /\ scheduleStatus = [d \in Delegations |-> "active"]
  /\ due = [d \in Delegations |-> TRUE]
  /\ controlIntent = [d \in Delegations |-> "none"]
  /\ liveRun = [d \in Delegations |-> TRUE]
  /\ dispatched = [d \in Delegations |-> FALSE]
  /\ dispatchAfterControl = [d \in Delegations |-> FALSE]

\* tick() enters synchronously: one SELECT returns both due schedules, then
\* the first non-research row is claimed and its handler is invoked before
\* the loop's first await.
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
       /\ UNCHANGED <<scheduleStatus, controlIntent, liveRun,
                      dispatchAfterControl>>

\* research.control(...) runs while the first handler is pending.  The
\* request is committed as a control intent before research.scan confirms it.
RequestPause ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ controlIntent[d] = "none"
       /\ liveRun[d]
       /\ controlIntent' = [controlIntent EXCEPT ![d] = "pause"]
       /\ UNCHANGED <<phase, first, scheduleStatus, due, liveRun,
                      dispatched, dispatchAfterControl>>

RequestCancel ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ controlIntent[d] = "none"
       /\ liveRun[d]
       /\ controlIntent' = [controlIntent EXCEPT ![d] = "cancel"]
       /\ UNCHANGED <<phase, first, scheduleStatus, due, liveRun,
                      dispatched, dispatchAfterControl>>

\* research.scan() can confirm the intent before the first handler returns.
\* That changes schedules.status, which the claim transaction does recheck.
ConfirmPause ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ controlIntent[d] = "pause"
       /\ scheduleStatus' = [scheduleStatus EXCEPT ![d] = "paused"]
       /\ controlIntent' = [controlIntent EXCEPT ![d] = "confirmedPause"]
       /\ UNCHANGED <<phase, first, due, liveRun, dispatched,
                      dispatchAfterControl>>

ConfirmCancel ==
  /\ phase = "awaitingFirst"
  /\ \E d \in Delegations :
       /\ controlIntent[d] = "cancel"
       /\ scheduleStatus' = [scheduleStatus EXCEPT ![d] = "cancelled"]
       /\ controlIntent' = [controlIntent EXCEPT ![d] = "confirmedCancel"]
       /\ liveRun' = [liveRun EXCEPT ![d] = FALSE]
       /\ UNCHANGED <<phase, first, due, dispatched, dispatchAfterControl>>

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
  /\ phase' = "awaitingSecond"
  /\ UNCHANGED <<first, scheduleStatus, controlIntent, liveRun>>

FinishFirstSkipsSecond ==
  LET d == Other(first) IN
  /\ phase = "awaitingFirst"
  /\ ~Claimable(d)
  /\ due' = [due EXCEPT ![d] = FALSE]
  /\ phase' = "done"
  /\ UNCHANGED <<first, scheduleStatus, controlIntent, liveRun,
                 dispatched, dispatchAfterControl>>

FinishSecond ==
  /\ phase = "awaitingSecond"
  /\ phase' = "done"
  /\ UNCHANGED <<first, scheduleStatus, due, controlIntent, liveRun,
                 dispatched, dispatchAfterControl>>

Done ==
  /\ phase = "done"
  /\ UNCHANGED vars

Next ==
  \/ BeginTick
  \/ RequestPause
  \/ RequestCancel
  \/ ConfirmPause
  \/ ConfirmCancel
  \/ FinishFirstClaimsSecond
  \/ FinishFirstSkipsSecond
  \/ FinishSecond
  \/ Done

Spec == Init /\ [][Next]_vars

\* A pause or cancel intent is already committed, so no handler that had not
\* yet started may be dispatched from the stale due snapshot.
NoDispatchAfterControlIntent ==
  \A d \in Delegations : dispatchAfterControl[d] = FALSE

=============================================================================
