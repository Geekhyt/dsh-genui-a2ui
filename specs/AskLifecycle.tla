---- MODULE AskLifecycle ----
EXTENDS Naturals, FiniteSets

CONSTANTS Calls, MaxPending

VARIABLES
  callState,
  callGen,
  activePending,
  uiState,
  inFlight,
  settledCount,
  settledWithSecret,
  redactedOnSettle,
  staleAccepted,
  hasTimeout,
  sessionAlive

vars ==
  <<callState, callGen, activePending, uiState, inFlight, settledCount, settledWithSecret, redactedOnSettle, staleAccepted, hasTimeout, sessionAlive>>

TerminalStates == {"answered", "skipped", "timed_out", "aborted", "disposed"}
CallStates == {"idle", "waiting"} \cup TerminalStates
UiStates == {"hidden", "open", "submitting", "done"}
ReplyKinds == {"answer", "skip"}
Gens == 1..2

ReplyMessages ==
  [callId: Calls, gen: Gens, kind: {"answer"}, hasSecret: BOOLEAN]
  \cup [callId: Calls, gen: Gens, kind: {"skip"}, hasSecret: {FALSE}]

HasInFlightFor(c) == \E m \in inFlight : m.callId = c
HasInFlightForGen(c, g) == \E m \in inFlight : m.callId = c /\ m.gen = g

TypeOK ==
  /\ callState \in [Calls -> CallStates]
  /\ callGen \in [Calls -> 0..2]
  /\ activePending \subseteq Calls
  /\ uiState \in [Calls -> UiStates]
  /\ inFlight \subseteq ReplyMessages
  /\ settledCount \in [Calls -> [Gens -> 0..2]]
  /\ settledWithSecret \subseteq Calls
  /\ redactedOnSettle \subseteq Calls
  /\ staleAccepted \in BOOLEAN
  /\ hasTimeout \in [Calls -> BOOLEAN]
  /\ sessionAlive \in BOOLEAN

Init ==
  /\ callState = [c \in Calls |-> "idle"]
  /\ callGen = [c \in Calls |-> 0]
  /\ activePending = {}
  /\ uiState = [c \in Calls |-> "hidden"]
  /\ inFlight = {}
  /\ settledCount = [c \in Calls |-> [g \in Gens |-> 0]]
  /\ settledWithSecret = {}
  /\ redactedOnSettle = {}
  /\ staleAccepted = FALSE
  /\ hasTimeout = [c \in Calls |-> TRUE]
  /\ sessionAlive = TRUE

StartAsk(c, bounded) ==
  /\ sessionAlive
  /\ callState[c] = "idle"
  /\ Cardinality(activePending) < MaxPending
  /\ callState' = [callState EXCEPT ![c] = "waiting"]
  /\ callGen' = [callGen EXCEPT ![c] = 1]
  /\ activePending' = activePending \cup {c}
  /\ uiState' = [uiState EXCEPT ![c] = "open"]
  /\ hasTimeout' = [hasTimeout EXCEPT ![c] = bounded]
  /\ UNCHANGED <<inFlight, settledCount, settledWithSecret, redactedOnSettle, staleAccepted, sessionAlive>>

SupersedeDuplicateCall(c) ==
  /\ sessionAlive
  /\ c \in activePending
  /\ callState[c] = "waiting"
  /\ callGen[c] = 1
  /\ \A d \in Calls : callGen[d] < 2
  /\ callGen' = [callGen EXCEPT ![c] = 2]
  /\ uiState' = [uiState EXCEPT ![c] = "open"]
  /\ settledCount' = [settledCount EXCEPT ![c][1] = @ + 1]
  /\ UNCHANGED <<callState, activePending, inFlight, settledWithSecret, redactedOnSettle, staleAccepted, hasTimeout, sessionAlive>>

UserSubmit(c, kind, hasSecret) ==
  /\ sessionAlive
  /\ uiState[c] = "open"
  /\ callGen[c] \in Gens
  /\ (kind = "skip" => ~hasSecret)
  /\ ~HasInFlightForGen(c, callGen[c])
  /\ uiState' = [uiState EXCEPT ![c] = "submitting"]
  /\ inFlight' = inFlight \cup {[callId |-> c, gen |-> callGen[c], kind |-> kind, hasSecret |-> hasSecret]}
  /\ UNCHANGED <<callState, callGen, activePending, settledCount, settledWithSecret, redactedOnSettle, staleAccepted, hasTimeout, sessionAlive>>

DispatchFailRollback(m) ==
  /\ m \in inFlight
  /\ inFlight' = inFlight \ {m}
  /\ uiState' =
       IF m.gen = callGen[m.callId] /\ uiState[m.callId] = "submitting" /\ callState[m.callId] = "waiting"
       THEN [uiState EXCEPT ![m.callId] = "open"]
       ELSE uiState
  /\ UNCHANGED <<callState, callGen, activePending, settledCount, settledWithSecret, redactedOnSettle, staleAccepted, hasTimeout, sessionAlive>>

ServerSettle(m) ==
  /\ m \in inFlight
  /\ inFlight' = inFlight \ {m}
  /\ IF m.callId \in activePending /\ m.gen = callGen[m.callId]
     THEN /\ callState' =
               [callState EXCEPT ![m.callId] = IF m.kind = "skip" THEN "skipped" ELSE "answered"]
          /\ activePending' = activePending \ {m.callId}
          /\ settledCount' = [settledCount EXCEPT ![m.callId][m.gen] = @ + 1]
          /\ settledWithSecret' =
               IF m.hasSecret THEN settledWithSecret \cup {m.callId} ELSE settledWithSecret
          /\ redactedOnSettle' =
               IF m.hasSecret THEN redactedOnSettle \cup {m.callId} ELSE redactedOnSettle
          /\ staleAccepted' = IF m.gen # callGen[m.callId] THEN TRUE ELSE staleAccepted
          /\ UNCHANGED <<uiState>>
     ELSE /\ UNCHANGED <<callState, activePending, settledCount, settledWithSecret, redactedOnSettle, staleAccepted, uiState>>
  /\ UNCHANGED <<callGen, hasTimeout, sessionAlive>>

TimeoutFire(c) ==
  /\ c \in activePending
  /\ hasTimeout[c]
  /\ callState' = [callState EXCEPT ![c] = "timed_out"]
  /\ activePending' = activePending \ {c}
  /\ settledCount' = [settledCount EXCEPT ![c][callGen[c]] = @ + 1]
  /\ UNCHANGED <<callGen, uiState, inFlight, settledWithSecret, redactedOnSettle, staleAccepted, hasTimeout, sessionAlive>>

AbortCall(c) ==
  /\ c \in activePending
  /\ callState' = [callState EXCEPT ![c] = "aborted"]
  /\ activePending' = activePending \ {c}
  /\ settledCount' = [settledCount EXCEPT ![c][callGen[c]] = @ + 1]
  /\ UNCHANGED <<callGen, uiState, inFlight, settledWithSecret, redactedOnSettle, staleAccepted, hasTimeout, sessionAlive>>

DisposeSession ==
  /\ sessionAlive
  /\ sessionAlive' = FALSE
  /\ callState' =
       [c \in Calls |-> IF c \in activePending THEN "disposed" ELSE callState[c]]
  /\ settledCount' =
       [c \in Calls |-> IF c \in activePending THEN [settledCount[c] EXCEPT ![callGen[c]] = @ + 1] ELSE settledCount[c]]
  /\ activePending' = {}
  /\ UNCHANGED <<callGen, uiState, inFlight, settledWithSecret, redactedOnSettle, staleAccepted, hasTimeout>>

SyncUiTerminal(c) ==
  /\ callState[c] \in TerminalStates
  /\ uiState[c] # "done"
  /\ uiState' = [uiState EXCEPT ![c] = "done"]
  /\ UNCHANGED <<callState, callGen, activePending, inFlight, settledCount, settledWithSecret, redactedOnSettle, staleAccepted, hasTimeout, sessionAlive>>

StutterDone ==
  /\ ~sessionAlive
  /\ inFlight = {}
  /\ \A c \in Calls : callState[c] \in TerminalStates => uiState[c] = "done"
  /\ UNCHANGED vars

Next ==
  \/ \E c \in Calls, b \in BOOLEAN : StartAsk(c, b)
  \/ \E c \in Calls : SupersedeDuplicateCall(c)
  \/ \E c \in Calls, k \in ReplyKinds, s \in BOOLEAN : UserSubmit(c, k, s)
  \/ \E m \in inFlight : DispatchFailRollback(m)
  \/ \E m \in inFlight : ServerSettle(m)
  \/ \E c \in Calls : TimeoutFire(c)
  \/ \E c \in Calls : AbortCall(c)
  \/ DisposeSession
  \/ \E c \in Calls : SyncUiTerminal(c)
  \/ StutterDone

Fairness ==
  /\ \A c \in Calls : WF_vars(TimeoutFire(c))
  /\ \A c \in Calls : WF_vars(SyncUiTerminal(c))
  /\ \A m \in ReplyMessages : WF_vars(ServerSettle(m))

Spec == Init /\ [][Next]_vars /\ Fairness

AtMostOnceSettlement ==
  \A c \in Calls, g \in Gens : settledCount[c][g] <= 1

NoStaleGenerationSettle ==
  ~staleAccepted

ActivePendingMatchesWaiting ==
  \A c \in Calls : (c \in activePending) <=> (callState[c] = "waiting")

PendingWithinCapacity ==
  Cardinality(activePending) <= MaxPending

IndefiniteAskNeverTimesOut ==
  \A c \in Calls : ~hasTimeout[c] => callState[c] # "timed_out"

NoDanglingPendingAfterDispose ==
  ~sessionAlive => activePending = {}

NoSecretLeak ==
  settledWithSecret \subseteq redactedOnSettle

NoReopenAfterSettle ==
  \A c \in Calls :
    callState[c] \in {"answered", "skipped"} => uiState[c] \in {"submitting", "done"}

NoStuckSubmittingWhileWaiting ==
  \A c \in Calls :
    (uiState[c] = "submitting" /\ callState[c] = "waiting") => HasInFlightForGen(c, callGen[c])

BoundedWaitingEventuallyResolves ==
  \A c \in Calls : []((callState[c] = "waiting" /\ hasTimeout[c]) => <>(callState[c] # "waiting"))

InFlightMessageEventuallyDrains ==
  \A c \in Calls : [](HasInFlightFor(c) => <>(~HasInFlightFor(c)))

UiNeverStuckSubmitting ==
  \A c \in Calls : [](uiState[c] = "submitting" => <>(uiState[c] # "submitting"))

====
