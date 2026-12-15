# SysML delta for the desk (not applied)

Origin: Data v0.2 (#7) added two vocabulary entries, `pm.cmrr_current` and `pm.shunt_offset_current`, and edited the old repo copy of the model directly. The SysMLEdge desk `datumleaf` (imported from c242e0a) does not have them, and PRs never edit `sysml-models/`. The Keeper stages this delta on the desk; after the owner's Save, an export PR refreshes `sysml-models/`.

Until then `validateVocab` (`src/core/validate.ts`, `PENDING_DESK_LITERALS`) tolerates exactly these two literals with a warning. Remove that entry once the export contains them.

```diff
     enum def PowerMonitorParameter {
         bus_voltage_range; common_mode_range; shunt_full_scale_range;
         shunt_offset_voltage; shunt_offset_drift; shunt_gain_error; shunt_gain_drift;
         shunt_offset_psrr; bus_offset_drift; vbus_input_impedance;
+        cmrr_current; shunt_offset_current;
     }
```

The literals must stay equal to the `pm` names in `vocab/parameters.json`.

Also on the desk: the file header comment still says "SOURCE OF TRUTH for the model". Reword it (the desk is the working truth, `sysml-models/` the export backup), then re-export.
