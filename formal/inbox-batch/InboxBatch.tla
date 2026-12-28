---------------------- MODULE InboxBatch ----------------------
(***************************************************************************)
(* Formal model of Aide v3 unified event_inbox batching, single batch      *)
(* owner, atomic RETURNING member verification, and crash-safe partial     *)
(* reply receipt recovery (apps/server/src/modules/inbox/index.ts and      *)
(* apps/server/src/modules/channels/index.ts).                             *)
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
  receipt1,       \* per-row receipt flag for reply part 1 (only owner tracks receipts)
  part1SentCount, \* how many times part 1 was sent to remote channel per batch
  part2SentCount, \* how many times part 2 was sent to remote channel per batch
  doneCount       \* bound generation bumps

vars == <<evClass, boundary, state, acked, batchId, batchOwner, gen,
          receipt1, part1SentCount, part2SentCount, doneCount>>

Init ==
  /\ evClass \in [Events -> Classes]
  /\ evClass[1] = "human"
  /\ boundary \in [Events -> BOOLEAN]
  /\ state = [e \in Events |-> "unpersisted"]
  /\ acked = [e \in Events |-> FALSE]
  /\ batchId = [e \in Events |-> 0]
  /\ batchOwner = [e \in Events |-> FALSE]
  /\ gen = [e \in Events |-> 0]
  /\ receipt1 = [e \in Events |-> FALSE]
  /\ part1SentCount = [b \in Events |-> 0]
  /\ part2SentCount = [b \in Events |-> 0]
  /\ doneCount = 0

\* Fast durable admission: persist event first, then ACK/advance cursor.
Admit(e) ==
  /\ state[e] = "unpersisted"
  /\ \A prev \in Events : prev < e => state[prev] # "unpersisted"
  /\ state' = [state EXCEPT ![e] = "pending"]
  /\ acked' = [acked EXCEPT ![e] = TRUE]
  /\ UNCHANGED <<evClass, boundary, batchId, batchOwner, gen,
                 receipt1, part1SentCount, part2SentCount, doneCount>>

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
                /\ UNCHANGED <<evClass, boundary, acked, gen, receipt1,
                               part1SentCount, part2SentCount, doneCount>>

\* Atomic generation bump (e.g., IM recovery): RETURNING verifies ALL batch members updated.
\* If any member were ignored, transaction rolls back (modeled as no-op or full atomic update).
BumpGeneration(b) ==
  /\ doneCount < 1
  /\ batchId[b] = b
  /\ batchOwner[b]
  /\ state[b] \in {"pending", "claimed"}
  /\ LET members == {e \in Events : batchId[e] = b}
     IN /\ gen' = [e \in Events |-> IF e \in members THEN gen[e] + 1 ELSE gen[e]]
        /\ doneCount' = doneCount + 1
        /\ UNCHANGED <<evClass, boundary, state, acked, batchId, batchOwner,
                       receipt1, part1SentCount, part2SentCount>>

\* Deliver part 1 of reply using owner row's receipt, then simulate crash before part 2.
DeliverPart1ThenCrash(b) ==
  /\ batchId[b] = b
  /\ batchOwner[b]
  /\ state[b] = "claimed"
  /\ ~receipt1[b]
  /\ LET members == {e \in Events : batchId[e] = b}
     IN /\ receipt1' = [receipt1 EXCEPT ![b] = TRUE]
        /\ part1SentCount' = [part1SentCount EXCEPT ![b] = @ + 1]
        /\ state' = [e \in Events |-> IF e \in members THEN "pending" ELSE state[e]]
        /\ UNCHANGED <<evClass, boundary, acked, batchId, batchOwner, gen,
                       part2SentCount, doneCount>>

\* Reclaim a previously sealed pending batch on recovery via its sole owner.
ReclaimSealed(b) ==
  /\ batchId[b] = b
  /\ batchOwner[b]
  /\ state[b] = "pending"
  /\ LET members == {e \in Events : batchId[e] = b}
     IN /\ state' = [e \in Events |-> IF e \in members THEN "claimed" ELSE state[e]]
        /\ UNCHANGED <<evClass, boundary, acked, batchId, batchOwner, gen,
                       receipt1, part1SentCount, part2SentCount, doneCount>>

\* Complete delivery using owner row's receipt: skip part 1 if already confirmed.
CompleteDelivery(b) ==
  /\ batchId[b] = b
  /\ batchOwner[b]
  /\ state[b] = "claimed"
  /\ LET members == {e \in Events : batchId[e] = b}
     IN /\ part1SentCount' = IF receipt1[b] THEN part1SentCount
                              ELSE [part1SentCount EXCEPT ![b] = @ + 1]
        /\ part2SentCount' = [part2SentCount EXCEPT ![b] = @ + 1]
        /\ receipt1' = [receipt1 EXCEPT ![b] = TRUE]
        /\ state' = [e \in Events |-> IF e \in members THEN "done" ELSE state[e]]
        /\ UNCHANGED <<evClass, boundary, acked, batchId, batchOwner, gen, doneCount>>

Done ==
  /\ \A e \in Events : state[e] = "done"
  /\ UNCHANGED vars

Next ==
  \/ \E e \in Events : Admit(e)
  \/ SealAndClaim
  \/ \E b \in Events : BumpGeneration(b)
  \/ \E b \in Events : DeliverPart1ThenCrash(b)
  \/ \E b \in Events : ReclaimSealed(b)
  \/ \E b \in Events : CompleteDelivery(b)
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

NoDuplicatePartDelivery ==
  \A b \in Events : part1SentCount[b] <= 1 /\ part2SentCount[b] <= 1

=============================================================================
