---- MODULE OverlayEscapeStack ----
EXTENDS Naturals, Sequences, FiniteSets

VARIABLES
  stack,
  globalListenerAttached,
  focusOwner,
  hostOverlayOpen,
  focusInUnmanagedHost,
  formValid,
  triggerVisible

vars ==
  <<stack, globalListenerAttached, focusOwner, hostOverlayOpen, focusInUnmanagedHost, formValid, triggerVisible>>

Layers == {"modal", "popover", "fullscreen"}
FocusTargets == {"page", "host"} \cup Layers

SeqContains(seq, elem) == \E i \in 1..Len(seq) : seq[i] = elem

RemoveFromSeq(seq, elem) ==
  SelectSeq(seq, LAMBDA x : x # elem)

TopOrPage(seq) ==
  IF Len(seq) = 0 THEN "page" ELSE seq[Len(seq)]

TypeOK ==
  /\ stack \in Seq(Layers)
  /\ Len(stack) <= Cardinality(Layers)
  /\ globalListenerAttached \in BOOLEAN
  /\ focusOwner \in FocusTargets
  /\ hostOverlayOpen \in BOOLEAN
  /\ focusInUnmanagedHost \in BOOLEAN
  /\ formValid \in BOOLEAN
  /\ triggerVisible \in BOOLEAN

Init ==
  /\ stack = <<>>
  /\ globalListenerAttached = FALSE
  /\ focusOwner = "page"
  /\ hostOverlayOpen = FALSE
  /\ focusInUnmanagedHost = FALSE
  /\ formValid = FALSE
  /\ triggerVisible = TRUE

OpenHostOverlay ==
  /\ ~hostOverlayOpen
  /\ hostOverlayOpen' = TRUE
  /\ focusInUnmanagedHost' = TRUE
  /\ focusOwner' = "host"
  /\ UNCHANGED <<stack, globalListenerAttached, formValid, triggerVisible>>

FocusUnmanagedHost ==
  /\ hostOverlayOpen
  /\ ~focusInUnmanagedHost
  /\ focusInUnmanagedHost' = TRUE
  /\ focusOwner' = "host"
  /\ UNCHANGED <<stack, globalListenerAttached, hostOverlayOpen, formValid, triggerVisible>>

CloseHostOverlay ==
  /\ hostOverlayOpen
  /\ hostOverlayOpen' = FALSE
  /\ focusInUnmanagedHost' = FALSE
  /\ focusOwner' = TopOrPage(stack)
  /\ UNCHANGED <<stack, globalListenerAttached, formValid, triggerVisible>>

OpenModal ==
  /\ ~SeqContains(stack, "modal")
  /\ LET next == Append(stack, "modal")
     IN /\ stack' = next
        /\ globalListenerAttached' = TRUE
        /\ focusInUnmanagedHost' = FALSE
        /\ focusOwner' = TopOrPage(next)
        /\ UNCHANGED <<hostOverlayOpen, formValid, triggerVisible>>

OpenPopover ==
  /\ triggerVisible
  /\ ~SeqContains(stack, "popover")
  /\ LET next == Append(stack, "popover")
     IN /\ stack' = next
        /\ globalListenerAttached' = TRUE
        /\ focusInUnmanagedHost' = FALSE
        /\ focusOwner' = TopOrPage(next)
        /\ UNCHANGED <<hostOverlayOpen, formValid, triggerVisible>>

OpenFullscreen ==
  /\ ~SeqContains(stack, "fullscreen")
  /\ LET next == Append(stack, "fullscreen")
     IN /\ stack' = next
        /\ globalListenerAttached' = TRUE
        /\ focusInUnmanagedHost' = FALSE
        /\ focusOwner' = TopOrPage(next)
        /\ UNCHANGED <<hostOverlayOpen, formValid, triggerVisible>>

PressEscapeInManaged ==
  /\ ~focusInUnmanagedHost
  /\ Len(stack) > 0
  /\ LET next == SubSeq(stack, 1, Len(stack) - 1)
     IN /\ stack' = next
        /\ globalListenerAttached' = (Len(next) > 0)
        /\ focusOwner' = TopOrPage(next)
        /\ UNCHANGED <<hostOverlayOpen, focusInUnmanagedHost, formValid, triggerVisible>>

PressEscapeInUnmanagedHost ==
  /\ focusInUnmanagedHost
  /\ hostOverlayOpen
  /\ hostOverlayOpen' = FALSE
  /\ focusInUnmanagedHost' = FALSE
  /\ focusOwner' = TopOrPage(stack)
  /\ UNCHANGED <<stack, globalListenerAttached, formValid, triggerVisible>>

TabInModalWithPortalPopover ==
  /\ ~focusInUnmanagedHost
  /\ SeqContains(stack, "modal")
  /\ Len(stack) > 0
  /\ stack[Len(stack)] = "popover"
  /\ focusOwner = "popover"
  /\ focusOwner' = "popover"
  /\ UNCHANGED <<stack, globalListenerAttached, hostOverlayOpen, focusInUnmanagedHost, formValid, triggerVisible>>

TriggerLocalFunctionAction ==
  /\ ~focusInUnmanagedHost
  /\ SeqContains(stack, "modal")
  /\ UNCHANGED <<stack, globalListenerAttached, focusOwner, hostOverlayOpen, focusInUnmanagedHost, formValid, triggerVisible>>

SubmitInModal ==
  /\ ~focusInUnmanagedHost
  /\ Len(stack) > 0
  /\ stack[Len(stack)] = "modal"
  /\ IF formValid
     THEN LET next == SubSeq(stack, 1, Len(stack) - 1)
          IN /\ stack' = next
             /\ globalListenerAttached' = (Len(next) > 0)
             /\ focusOwner' = TopOrPage(next)
     ELSE UNCHANGED <<stack, globalListenerAttached, focusOwner>>
  /\ UNCHANGED <<hostOverlayOpen, focusInUnmanagedHost, formValid, triggerVisible>>

ScrollTriggerOutOfView ==
  /\ triggerVisible
  /\ triggerVisible' = FALSE
  /\ LET next == RemoveFromSeq(stack, "popover")
     IN /\ stack' = next
        /\ globalListenerAttached' = (Len(next) > 0)
        /\ focusOwner' = IF focusInUnmanagedHost THEN "host" ELSE TopOrPage(next)
        /\ UNCHANGED <<hostOverlayOpen, focusInUnmanagedHost, formValid>>

ScrollTriggerIntoView ==
  /\ ~triggerVisible
  /\ triggerVisible' = TRUE
  /\ UNCHANGED <<stack, globalListenerAttached, focusOwner, hostOverlayOpen, focusInUnmanagedHost, formValid>>

ToggleFormValid ==
  /\ formValid' = ~formValid
  /\ UNCHANGED <<stack, globalListenerAttached, focusOwner, hostOverlayOpen, focusInUnmanagedHost, triggerVisible>>

Next ==
  \/ OpenHostOverlay
  \/ FocusUnmanagedHost
  \/ CloseHostOverlay
  \/ OpenModal
  \/ OpenPopover
  \/ OpenFullscreen
  \/ PressEscapeInManaged
  \/ PressEscapeInUnmanagedHost
  \/ TabInModalWithPortalPopover
  \/ TriggerLocalFunctionAction
  \/ SubmitInModal
  \/ ScrollTriggerOutOfView
  \/ ScrollTriggerIntoView
  \/ ToggleFormValid

Fairness ==
  /\ SF_vars(PressEscapeInManaged)
  /\ WF_vars(PressEscapeInUnmanagedHost)

Spec == Init /\ [][Next]_vars /\ Fairness

NoDuplicateLayers ==
  \A i, j \in 1..Len(stack) : i # j => stack[i] # stack[j]

ListenerMatchesNonEmptyStack ==
  globalListenerAttached <=> (Len(stack) > 0)

UnmanagedHostFocusRequiresOpenHost ==
  focusInUnmanagedHost => hostOverlayOpen

FocusMatchesTopLayer ==
  IF focusInUnmanagedHost THEN focusOwner = "host" ELSE focusOwner = TopOrPage(stack)

HostOverlayDoesNotBlockNestedManaged ==
  (hostOverlayOpen /\ ~focusInUnmanagedHost /\ Len(stack) > 0) => focusOwner = stack[Len(stack)]

HiddenTriggerNeverHoldsPopover ==
  ~triggerVisible => ~SeqContains(stack, "popover")

EscapeCanAlwaysDrain ==
  [](Len(stack) = Cardinality(Layers) => <>(Len(stack) < Cardinality(Layers)))

====
