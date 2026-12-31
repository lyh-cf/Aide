---------------------- MODULE InboxBatch ----------------------
(***************************************************************************)
(* Formal model of Aide v4 unified event_inbox batching, single batch      *)
(* owner, atomic RETURNING member verification, atomic handoff to outbox   *)
(* (no reply_json/receipts_json on event_inbox), and unsent defer reopen   *)
(* (apps/server/src/modules/inbox/index.ts, channels/index.ts,             *)
(* deferred/index.ts).                                                     *)
(***************************************************************************)

EXTENDS Naturals, FiniteSets

Events == {1, 2, 3}
Classes == {"human", "system"}

VARIABLES
  evClass,        \* per-event source_class: "human" or "system"
  boundary,       \* TRUE if event is media/clarification/secret boundary (must be solo batch)
  state,          \* "unpersisted", "pending", "claimed", "done"
  acked,          \* external protocol ACK / offset advanced
  batchId,        \* 0 (unsealed) or batch head event id in Events
  batchOwner,     \* TRUE iff this event is the sole owner of its batch
  gen,            \* turn_generation for each event
  outboxEnqueued, \* TRUE iff batch has an active handoff in outbox (im_reply or defer_prompt)
  doneCount,      \* bound generation bumps
  reopenCount     \* bound unsent defer-prompt reopen cycles

vars == <<evClass, boundary, state, acked, batchId, batchOwner, gen,
          outboxEnqueued, doneCount, reopenCount>>

Init ==
  /\ evClass \in [Events -> Classes]
  /\ evClass[1] = "human"
  /\ boundary \in [Events -> BOOLEAN]
  /\ state = [e \in Events |-> "unpersisted"]
  /\ acked = [e \in Events |-> FALSE]
  /\ batchId = [e \in Events |-> 0]
  /\ batchOwner = [e \in Events |-> FALSE]
  /\ gen = [e \in Events |-> 0]
  /\ outboxEnqueued = [b \in Events |-> FALSE]
  /\ doneCount = 0
  /\ reopenCount = 0

\* Fast durable admission: persist event first, then ACK/advance cursor.
Admit(e) ==
  /\ state[e] = "unpersisted"
  /\ \A prev \in Events : prev < e => state[prev] # "unpersisted"
  /\ state' = [state EXCEPT ![e] = "pending"]
  /\ acked' = [acked EXCEPT ![e] = TRUE]
  /\ UNCHANGED <<evClass, boundary, batchId, batchOwner, gen,
                 outboxEnqueued, doneCount, reopenCount>>

\* Head of unsealed pending events.
PendingUnsealed == {e \in Events : state[e] = "pending" /\ batchId[e] = 0}

\* Can event e merge with head h into one batch?
BatchableWith(h, e) ==
  /\ e >= h
  /\ state[e] = "pending"
  /\ batchId[e] = 0
  /\ (e = h \/ (/\ ~boundary[h]
                /\ ~boundary[e]
                /\ evClass[e] = evClass[h]
                /\ evClass[h] = "human"
                /\ \A mid \in Events : (h < mid /\ mid < e) =>
                     (state[mid] = "pending" /\ batchId[mid] = 0 /\ ~boundary[mid] /\ evClass[mid] = "human")))

\* Atomically seal a contiguous compatible prefix and claim it with head h as sole batchOwner.
SealAndClaim ==
  /\ PendingUnsealed # {}
  /\ LET h == CHOOSE x \in PendingUnsealed : \A y \in PendingUnsealed : x <= y
     IN \E endEv \in Events :
          /\ endEv >= h
          /\ BatchableWith(h, endEv)
          /\ LET members == {e \in Events : e >= h /\ e <= endEv}
             IN /\ \A m \in members : BatchableWith(h, m)
                /\ state' = [e \in Events |-> IF e \in members THEN "claimed" ELSE state[e]]
                /\ batchId' = [e \in Events |-> IF e \in members THEN h ELSE batchId[e]]
                /\ batchOwner' = [e \in Events |-> IF e = h THEN TRUE ELSE batchOwner[e]]
                /\ UNCHANGED <<evClass, boundary, acked, gen,
                               outboxEnqueued, doneCount, reopenCount>>

\* Atomic generation bump (IM recovery or edit after unsent defer cancel).
BumpGeneration(b) ==
  /\ doneCount < 1
  /\ batchId[b] = b
  /\ batchOwner[b]
  /\ state[b] \in {"pending", "claimed"}
  /\ LET members == {e \in Events : batchId[e] = b}
     IN /\ gen' = [e \in Events |-> IF e \in members THEN gen[e] + 1 ELSE gen[e]]
        /\ doneCount' = doneCount + 1
        /\ UNCHANGED <<evClass, boundary, state, acked, batchId, batchOwner,
                       outboxEnqueued, reopenCount>>

\* Process crash before settlement hands off to outbox: batch returns to pending.
CrashRelease(b) ==
  /\ batchId[b] = b
  /\ batchOwner[b]
  /\ state[b] = "claimed"
  /\ LET members == {e \in Events : batchId[e] = b}
     IN /\ state' = [e \in Events |-> IF e \in members THEN "pending" ELSE state[e]]
        /\ UNCHANGED <<evClass, boundary, acked, batchId, batchOwner, gen,
                       outboxEnqueued, doneCount, reopenCount>>

\* Reclaim a previously sealed pending batch on recovery via its sole owner.
ReclaimSealed(b) ==
  /\ batchId[b] = b
  /\ batchOwner[b]
  /\ state[b] = "pending"
  /\ LET members == {e \in Events : batchId[e] = b}
     IN /\ state' = [e \in Events |-> IF e \in members THEN "claimed" ELSE state[e]]
        /\ UNCHANGED <<evClass, boundary, acked, batchId, batchOwner, gen,
                       outboxEnqueued, doneCount, reopenCount>>

\* Atomic settlement handoff: enqueue im_reply / defer_prompt in outbox and mark batch done in ONE tx.
HandoffToOutbox(b) ==
  /\ batchId[b] = b
  /\ batchOwner[b]
  /\ state[b] = "claimed"
  /\ LET members == {e \in Events : batchId[e] = b}
     IN /\ outboxEnqueued' = [outboxEnqueued EXCEPT ![b] = TRUE]
        /\ state' = [e \in Events |-> IF e \in members THEN "done" ELSE state[e]]
        /\ UNCHANGED <<evClass, boundary, acked, batchId, batchOwner, gen, doneCount, reopenCount>>

\* Cancelling an unsent defer_prompt on stop/edit atomically cancels the outbox prompt
\* and reopens the batch for immediate stop notice or edited generation handoff.
ReopenUnsentDefer(b) ==
  /\ reopenCount < 1
  /\ batchId[b] = b
  /\ batchOwner[b]
  /\ state[b] = "done"
  /\ outboxEnqueued[b]
  /\ LET members == {e \in Events : batchId[e] = b}
     IN /\ outboxEnqueued' = [outboxEnqueued EXCEPT ![b] = FALSE]
        /\ state' = [e \in Events |-> IF e \in members THEN "pending" ELSE state[e]]
        /\ reopenCount' = reopenCount + 1
        /\ UNCHANGED <<evClass, boundary, acked, batchId, batchOwner, gen, doneCount>>

Done ==
  /\ \A e \in Events : state[e] = "done"
  /\ UNCHANGED vars

Next ==
  \/ \E e \in Events : Admit(e)
  \/ SealAndClaim
  \/ \E b \in Events : BumpGeneration(b)
  \/ \E b \in Events : CrashRelease(b)
  \/ \E b \in Events : ReclaimSealed(b)
  \/ \E b \in Events : HandoffToOutbox(b)
  \/ \E b \in Events : ReopenUnsentDefer(b)
  \/ Done

Spec == Init /\ [][Next]_vars

\* --- Invariants ---

NoAckBeforeDurablePersist ==
  \A e \in Events : acked[e] => state[e] # "unpersisted"

SingleBatchOwnerPerBatch ==
  \A b \in Events :
    (\E e \in Events : batchId[e] = b) =>
      Cardinality({e \in Events : batchId[e] = b /\ batchOwner[e]}) = 1

NoCrossClassBatchMix ==
  \A e1, e2 \in Events :
    (batchId[e1] # 0 /\ batchId[e1] = batchId[e2]) => evClass[e1] = evClass[e2]

NoBoundaryEventMerged ==
  \A e1, e2 \in Events :
    (batchId[e1] # 0 /\ batchId[e1] = batchId[e2] /\ e1 # e2) =>
      (~boundary[e1] /\ ~boundary[e2] /\ evClass[e1] = "human")

UniformGenerationAcrossBatch ==
  \A e1, e2 \in Events :
    (batchId[e1] # 0 /\ batchId[e1] = batchId[e2]) => gen[e1] = gen[e2]

UniformStateAcrossBatch ==
  \A e1, e2 \in Events :
    (batchId[e1] # 0 /\ batchId[e1] = batchId[e2]) => state[e1] = state[e2]

DoneBatchHasOutboxHandoff ==
  \A b \in Events :
    (batchId[b] = b /\ batchOwner[b] /\ state[b] = "done") => outboxEnqueued[b]

=============================================================================
