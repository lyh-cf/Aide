------------------------- MODULE OutboxDispatch -------------------------
EXTENDS Naturals, FiniteSets, Sequences, TLC

CONSTANT Lanes
\* Detailed run: two background rows (1,2) and one on-time foreground im_reply/defer_prompt row (3) in one lane.
\* Capacity run: five distinct Telegram recipients and an independent Feishu lane.
IM == IF Lanes THEN 1..6 ELSE 1..3
Surface(i) == IF i = 6 THEN "feishu" ELSE "telegram"
Lane(i) == <<Surface(i), IF Lanes THEN i ELSE 1>>
Timed(i) == ~Lanes /\ i = 3
Prompt(i) == ~Lanes /\ i = 3
\* A confirmed prefix of two text chunks and an attachment (or its warning).
Parts(i) == IF ~Lanes /\ i = 1 THEN 3 ELSE 1
Busy == {"claimed","wire","accepted","confirm","finish","retryWrite"}
Live == Busy \cup {"pending","retry"}
Backoff == <<30,60,120,240,300>>
Blank == [phase |-> "pending", ack |-> 0, attempts |-> 0, delay |-> 0, token |-> 0]
VARIABLES rows, created, quiet, elapsed, digest, projections, webSent,
          paired, epoch, stale, down, uncertain, violations
vars == <<rows,created,quiet,elapsed,digest,projections,webSent,
          paired,epoch,stale,down,uncertain,violations>>
web == <<created,quiet,elapsed,digest,projections,webSent>>
control == <<paired,epoch,stale,down,uncertain>>
Check(ok, name) == IF ok THEN violations ELSE violations \cup {name}
Active == {i \in IM : rows[i].phase \in Busy}
Workers(s) == {i \in Active : Surface(i) = s}
Free(i) == \A j \in Active : Lane(j) # Lane(i)
Before(i) == {j \in IM : j < i /\ Lane(j) = Lane(i) /\ rows[j].phase \in Live}
CanPass(i,j) == quiet /\ Timed(i) /\ ~Timed(j) /\ rows[j].phase \notin Busy
\* Free excludes every busy predecessor. FIFO independently orders unsent rows.
Ordered(i) == \A j \in Before(i) \ Active : CanPass(i,j)
Own(i) == ~down /\ paired /\ rows[i].token = epoch /\ i \in Active
Ready(i) == rows[i].phase \in {"pending","retry"} /\ rows[i].delay = 0
Allowed(i) == ~quiet \/ Timed(i)
Init ==
  /\ rows = [i \in IM |-> Blank]
  /\ created = FALSE /\ quiet = FALSE /\ elapsed = 0 /\ digest = 1
  /\ projections = {} /\ webSent = {}
  /\ paired = TRUE /\ epoch = 1 /\ stale = {} /\ down = FALSE
  /\ uncertain = FALSE /\ violations = {}

\* Atomic insertion of all targets. Duplicate insertion and an aborted
\* transaction are stutters. No remote effect belongs to this transaction.
EnqueueInTx ==
  /\ ~created /\ created' = TRUE
  /\ UNCHANGED <<rows,quiet,elapsed,digest,projections,webSent,control,violations>>

\* First two Web rows share an owner. Row 3 has the same owner in another
\* topic. Row 4 has an action. Row 5 is a timed reminder.
W == 1..5
Topic(w) == IF w = 3 THEN 2 ELSE 1
Owner(w) == IF w = 5 THEN "timer" ELSE "task"
Due == IF ~created THEN {} ELSE
  {w \in W \ webSent : w = 5 \/ (~quiet /\ elapsed >= digest)}
DispatchWeb(manual) ==
  LET batch == IF manual THEN W \ webSent ELSE Due
      groups == {g \in {{1,2},{3},{4},{5}} : g \subseteq batch}
  IN /\ created /\ ~down /\ batch # {}
     /\ projections' = projections \cup groups
     /\ webSent' = webSent \cup batch
     /\ violations' = Check(manual \/ ~quiet \/ batch \subseteq {5}, "dnd")
     /\ UNCHANGED <<rows,created,quiet,elapsed,digest,control>>

Configure ==
  /\ ~Lanes /\ ~down /\ created
  /\ quiet' \in BOOLEAN /\ digest' \in {0,1}
  /\ UNCHANGED <<rows,created,elapsed,projections,webSent,control,violations>>
Tick ==
  /\ created /\ ~down
  /\ elapsed' = 1
  /\ rows' = [i \in IM |-> [rows[i] EXCEPT !.delay = 0]]
  /\ UNCHANGED <<created,quiet,digest,projections,webSent,control,violations>>

Claim(i) ==
  /\ created /\ ~down /\ paired /\ Ready(i)
  /\ Free(i)
  /\ Cardinality(Workers(Surface(i))) < 4
  /\ Allowed(i)
  /\ Ordered(i)
  /\ rows' = [rows EXCEPT ![i].phase = "claimed", ![i].token = epoch]
  /\ violations' = IF ~Allowed(i) THEN violations \cup {"dnd"}
                   ELSE Check(Ordered(i), "fifo")
  /\ UNCHANGED <<web,control>>

BeginPart(i,p) ==
  /\ Own(i) /\ rows[i].phase = "claimed" /\ p \in 1..Parts(i)
  /\ p = rows[i].ack + 1
  /\ rows' = [rows EXCEPT ![i].phase = "wire"]
  /\ violations' = Check(p > rows[i].ack, "duplicate")
  /\ UNCHANGED <<web,control>>

Advance(i,src,dst) ==
  /\ Own(i) /\ rows[i].phase = src
  /\ rows' = [rows EXCEPT ![i].phase = dst]
  /\ UNCHANGED <<web,control,violations>>
RemoteAccept(i) == Advance(i,"wire","accepted")
ConfirmWriteFail(i) == Advance(i,"accepted","confirm")
FinishWriteFail(i) ==
  /\ rows[i].ack = Parts(i)
  /\ Advance(i,"claimed","finish")
ConfirmPart(i) ==
  /\ Own(i) /\ rows[i].phase = "accepted"
  /\ rows' = [rows EXCEPT ![i].ack = @ + 1, ![i].phase = "claimed"]
  /\ UNCHANGED <<web,control,violations>>

Finish(i) ==
  /\ Own(i) /\ rows[i].phase = "claimed" /\ rows[i].ack = Parts(i)
  /\ rows' = [rows EXCEPT ![i].phase = "sent", ![i].token = 0]
  /\ UNCHANGED <<web,control,violations>>
Failed(r,permanent) ==
  LET attempt == r.attempts + 1
      stop == permanent \/ attempt >= 6
  IN [r EXCEPT !.phase = IF stop THEN "failed" ELSE "retry",
       !.attempts = attempt, !.delay = IF stop THEN 0 ELSE Backoff[attempt], !.token = 0]
\* The first message exercises all six backoff steps. Successors cover
\* ordering and interruption without multiplying independent retry counters.
NetworkFailure(i) ==
  /\ i = 1
  /\ Own(i) /\ rows[i].phase = "wire"
  /\ \/ \E permanent \in BOOLEAN : rows' = [rows EXCEPT ![i] = Failed(@,permanent)]
     \/ rows' = [rows EXCEPT ![i].phase = "retryWrite"]
  /\ UNCHANGED <<web,control,violations>>
ReplayLocal(i) ==
  LET r == rows[i]
      next == CASE r.phase = "confirm" -> [r EXCEPT !.ack = @ + 1, !.phase = "retry", !.token = 0]
                [] r.phase = "finish" -> [r EXCEPT !.phase = "sent", !.token = 0]
                [] OTHER -> Failed(r,FALSE)
  IN /\ Own(i) /\ r.phase \in {"confirm","finish","retryWrite"}
     /\ rows' = [rows EXCEPT ![i] = next]
     /\ violations' = Check(next.phase \notin Busy /\ (r.phase # "confirm" \/ next.ack > r.ack), "replay")
     /\ UNCHANGED <<web,control>>

\* Remote acceptance without durable confirmation can be repeated on a hard
\* crash. The volatile replay buffer is lost. Confirmed prefixes are retained.
LostWindow == \E i \in Active : rows[i].phase \in {"accepted","confirm"}
Crash ==
  /\ ~down /\ Active # {}
  /\ down' = TRUE /\ uncertain' = (uncertain \/ LostWindow)
  /\ UNCHANGED <<rows,web,paired,epoch,stale,violations>>
Release(i) == IF i \in Active THEN [rows[i] EXCEPT !.phase = "retry", !.token = 0] ELSE rows[i]
\* A restore selects a normalized copy as the next database. Only a
\* process restart or backup loses the volatile replay buffer. A takeover
\* on the same connection retains it. Non-owner recover is a stutter.
Unsettled == {i \in Active : rows[i].phase \in {"confirm","finish","retryWrite"}}
Normalize(released) ==
  /\ rows' = [i \in IM |-> IF i \in released THEN Release(i) ELSE rows[i]]
  /\ violations' = Check(\A i \in IM : rows'[i].ack = rows[i].ack /\ rows'[i].attempts = rows[i].attempts
          /\ rows'[i].delay = rows[i].delay /\ (i \in released => rows'[i].token = 0), "recovery")
  /\ down' = FALSE
  /\ uncertain' = (uncertain \/ (\E i \in released : rows[i].phase \in {"accepted","confirm"}))
  /\ stale' = stale \cup released
  /\ UNCHANGED <<web,paired,epoch>>
Recover == down /\ Normalize(Active)
BackupRestore == ~down /\ Active # {} /\ Normalize(Active)
Takeover == ~down /\ Active # {} /\ Normalize(Active \ Unsettled)
Interrupt == ~down /\ Active # {} /\ Unsettled = {} /\ Normalize(Active)
Invalidate(reason) ==
  /\ created /\ paired /\ ~down
  /\ stale' = stale \cup Active
  /\ rows' = [i \in IM |-> IF rows[i].phase \in Live
                THEN [rows[i] EXCEPT !.phase = reason, !.token = 0] ELSE rows[i]]
  /\ UNCHANGED <<web,epoch,down,uncertain,violations>>
Revoke == paired' = FALSE /\ Invalidate("revoked")
DeleteOwner == UNCHANGED paired /\ Invalidate("deleted")
RePair ==
  /\ ~paired /\ epoch = 1
  /\ paired' = TRUE /\ epoch' = 2
  /\ UNCHANGED <<rows,web,stale,down,uncertain,violations>>
\* Only equality with the live UUID matters. Retired tokens never alias
\* a freshly allocated claim, even for the same recipient and pairing epoch.
AcceptCallback(i,token) == Own(i) /\ token = rows[i].token
LateCallback(i) ==
  /\ ~down /\ i \in stale
  /\ rows' = IF AcceptCallback(i,0) THEN [rows EXCEPT ![i].phase = "retry"] ELSE rows
  /\ violations' = Check(rows' = rows,"fence")
  /\ UNCHANGED <<web,control>>

CancelPendingPrompt(i) ==
  /\ ~Lanes /\ ~down /\ created /\ Prompt(i)
  /\ rows[i].phase \in {"pending","retry","claimed"} /\ rows[i].ack = 0
  /\ stale' = IF i \in Active THEN stale \cup {i} ELSE stale
  /\ rows' = [rows EXCEPT ![i].phase = "cancelled", ![i].token = 0]
  /\ UNCHANGED <<web,paired,epoch,down,uncertain,violations>>

\* Lanes configuration abstracts a successful remote call into a single
\* transition after claim. It retains every possible busy recipient subset.
LaneDone(i) ==
  /\ Own(i)
  /\ rows' = [rows EXCEPT ![i].phase = "sent", ![i].token = 0, ![i].ack = 1]
  /\ UNCHANGED <<web,control,violations>>
Detail(i) ==
  \/ \E p \in 1..Parts(i) : BeginPart(i,p)
  \/ RemoteAccept(i) \/ ConfirmPart(i) \/ Finish(i)
  \/ ConfirmWriteFail(i) \/ FinishWriteFail(i) \/ ReplayLocal(i)
  \/ NetworkFailure(i) \/ LateCallback(i) \/ CancelPendingPrompt(i)
Next ==
  \/ EnqueueInTx \/ Configure \/ Tick \/ DispatchWeb(FALSE) \/ DispatchWeb(TRUE)
  \/ \E i \in IM : Claim(i) \/ (IF Lanes THEN LaneDone(i) ELSE Detail(i))
  \/ ~Lanes /\ (Crash \/ Recover \/ BackupRestore \/ Takeover \/ Interrupt \/ Revoke \/ DeleteOwner \/ RePair)
  \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars /\ WF_vars(DispatchWeb(FALSE))

LaneExclusive ==
  /\ \A s \in {"telegram","feishu"} : Cardinality(Workers(s)) <= 4
  /\ \A i,j \in Active : Lane(i) = Lane(j) => i = j
PerRecipientFifo == "fifo" \notin violations
NoDuplicateConfirmedParts ==
  /\ "duplicate" \notin violations
  /\ \A i \in IM : rows[i].ack <= Parts(i) /\ (rows[i].phase = "sent" => rows[i].ack = Parts(i))
UnsettledLocksLane ==
  /\ "replay" \notin violations
  /\ \A i \in IM : rows[i].phase \in {"confirm","finish","retryWrite"} =>
       rows[i].token = epoch /\ ~Free(i)
DndHonoredExceptOnTime == "dnd" \notin violations
AtomicWebProjection ==
  /\ UNION projections = webSent
  /\ \A w \in webSent : Cardinality({g \in projections : w \in g}) = 1
  /\ \A g \in projections : (4 \in g => g = {4}) /\
       (\A a,b \in g : Topic(a) = Topic(b) /\ Owner(a) = Owner(b))
RevocationFence ==
  /\ "fence" \notin violations
  /\ \A i \in Active : paired /\ rows[i].token = epoch
  /\ \A i \in IM : epoch = 2 => rows[i].phase \notin Live
RecoveryPreservesProgress == "recovery" \notin violations
NoStalePromptAfterCancel == \A i \in IM : rows[i].phase = "cancelled" => rows[i].ack = 0
WebNeverBlockedByIm == (~down /\ Due # {}) => ENABLED DispatchWeb(FALSE)
WebEventuallyProjected == (created /\ elapsed = 1) ~> (webSent = W)
=============================================================================
