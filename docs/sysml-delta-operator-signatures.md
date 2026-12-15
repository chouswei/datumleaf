# SysML delta for the desk (not applied)

`sysml-models/models/datumleaf.sysml` is an export backup; the SysMLEdge desk is the source of truth. This PR does **not** edit it. The Keeper stages the delta below on the desk. No code check compares these elements against the repo copy, so CI does not depend on the delta being applied.

Element names follow the existing model's style (attributes on the event parts, `part def` for registry entries). Adjust names to the desk's current spelling when staging.

```diff
 part def EditEvent {                  // and the same two attributes on AuditEvent
     attribute seq : Integer;
     attribute prev_hash : String;
     attribute hash : String;          // sha256 over the event including signature
+    attribute key_id : String [0..1];     // hex sha256 of the signing public key; absent only on legacy events
+    attribute signature : String [0..1];  // base64 ed25519 over canonical JSON of the event without hash and signature
 }

 part def Principal {
     attribute operator_id : String;
-    attribute credential : String;        // self-declared
+    attribute credential : String;        // derived: "key:" + key_id of the signing key
     attribute run_id : String;
 }

+part def OperatorKey {                // one entry of config/operators.json
+    attribute operator_id : String;
+    attribute public_key : String;    // ed25519, raw 32 bytes base64 or SPKI PEM
+    attribute created : String;       // date-time
+    attribute revoked_at : String [0..1];
+}
+
+part def LegacyCutoff {               // config/operators.json -> legacy
+    attribute until_seq : Integer;    // unsigned events with seq <= until_seq by operator_id are accepted
+    attribute operator_id : String;   // as extracted-origin only, never an independent check
+}
```

Rules to state next to the model (requirement or constraint text): an event is valid only if its `key_id` names a registered `OperatorKey` not revoked at the event's `ts`, the signature verifies, and `principal.operator_id` equals the key's `operator_id`; two keys of one operator are not independent; a legacy unsigned event never counts as an independent check.

## Resolve events (after #5 merged)

`resolve_dispute` (merged in #5) appends a `resolve` event through the same signing path as every other write (`applyPlan` signs each event with the operator's key), so `key_id` and `signature` apply to `ResolveEvent` exactly as to `AuditEvent`. No extra model element is needed beyond adding `key_id : String [0..1]` and `signature : String [0..1]` to `ResolveEvent` as well, if the desk models it separately from `AuditEvent`. Rule: a `resolve` event is never accepted unsigned (a legacy unsigned event cannot resolve), whatever the cutoff. `docs/sysml-delta-resolve-dispute.md` is unchanged.
