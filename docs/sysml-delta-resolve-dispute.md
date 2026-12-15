# SysML delta for the desk (not applied)

PR: Dispute clear, `resolve_dispute`. The repo copy `sysml-models/models/datumleaf.sysml` is NOT edited here; the SysMLEdge desk is the source of truth and the Keeper stages this delta there. Until it is applied, the vocab check in `src/core/validate.ts` tolerates a missing `ResolutionKind` enum; once applied, the enum must equal `RESOLUTION_KINDS` in `src/core/promotion.ts`.

```diff
@@ -171,6 +171,22 @@ package Datumleaf {
         attribute toState : VerificationState;
     }
 
+    /* How a maintainer closed a dissenting check or dispute; equals RESOLUTION_KINDS in src/core/promotion.ts. */
+    enum def ResolutionKind { dissent_withdrawn; dispute_rejected; dispute_upheld_value_corrected; other; }
+
+    /*
+     * Maintainer-only (operator in config/trust.json maintainers). Closes one open dissenting check or dispute
+     * (ref = seq of that event). It never changes the evidence state; the disputed overlay lifts only when no other
+     * open dissent or dispute remains.
+     */
+    part def ResolveEvent :> AuditEvent {
+        attribute specId : String;
+        attribute recordVersion : Positive;
+        attribute ref : Positive;
+        attribute outcome : ResolutionKind;
+        attribute reason : String; /* 1 to 500 characters */
+    }
+
     /* ---------- parameter vocabulary (literals = vocab/parameters.json names, per domain) ---------- */
 
     enum def CommonParameter {
```
