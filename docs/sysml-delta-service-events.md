# SysML delta for the desk (not applied)

Needs a desk delta and the owner's Save. This PR (#12, service event types) does **not** edit `sysml-models/`. The Keeper stages the delta below on the SysMLEdge desk `datumleaf`, then re-exports. No code check compares these elements with the repo copy, so CI does not depend on the delta being applied.

Element names follow the model's existing style (camelCase attributes, events as `part def ... :> AuditEvent`). Adjust them to the desk's current spelling when staging.

```diff
     /* ---------- audit events ---------- */

     abstract part def AuditEvent { ... }

+    /* Service events: signed only by a service key (config/operators.json service_keys).
+       They never change a record, its state or the disputed overlay. */
+    abstract part def ServiceEvent :> AuditEvent;
+
+    part def SnapshotMarker :> ServiceEvent {
+        attribute snapshotCommit : String;   // git commit on the snapshot branch (40 or 64 hex)
+        attribute lastSeq : Natural;         // last audit seq in the snapshot; earlier than this event
+        attribute lastHash : String;         // hash of the event at lastSeq
+        attribute parts : Natural;           // number of part files in the snapshot
+    }
+
+    part def RebuildMarker :> ServiceEvent {
+        attribute partId : String;
+        attribute fromSnapshotCommit : String;
+        attribute replayedFromSeq : Positive;  // inclusive
+        attribute replayedToSeq : Natural;     // inclusive; replayedFromSeq = replayedToSeq + 1 means nothing replayed
+        attribute reason : String;
+    }
```

If the desk models the operator registry (see `docs/sysml-delta-operator-signatures.md`), add the service role there:

```diff
+part def ServiceKeys {                // config/operators.json -> service_keys
+    attribute keyIds : String [0..*];  // each names a registered OperatorKey
+}
```

Rules to state next to the model (requirement or constraint text): a `ServiceEvent` is valid only when signed by a key listed in `ServiceKeys`; a key listed in `ServiceKeys` signs no other event; a `ServiceEvent` is never a legacy unsigned event; replay ignores service events for record state.
