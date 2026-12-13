/*
 * Datumleaf data model, SysML v2 textual notation. SOURCE OF TRUTH for the model;
 * schema/*.json and vocab/*.json implement it and `npm run validate` checks the enum literals.
 *
 * NOT RUN THROUGH A SYSML PARSER OR VALIDATOR: no SysML v2 toolchain is available in this build.
 * Syntax follows the SysML v2 textual notation by hand. A SysMLEdge Keeper should run validateModel on it.
 * Names that collide with SysML keywords (variant, state, ...) are avoided on purpose.
 *
 * Conventions:
 *  - The enum literals of the *Parameter enums equal the `name` part of the ids in vocab/parameters.json
 *    (id = <domain>.<name>; domains vref, adc, pm, common).
 *  - VerificationState, LimitKind and Statistic equal the enums in schema/common.schema.json.
 */
package Datumleaf {
    private import ScalarValues::*;
    private import ISQ::*;
    private import SI::*;

    /* ---------- evidence levels and kinds ---------- */

    /*
     * States are evidence levels, not guarantees. The manufacturer's datasheet governs.
     * Disputes are an overlay, not a state (SCOPE 8.1): SpecRecord.disputed is true while the record version has an
     * open dissenting check or an open dispute. The evidence state (extracted, checked, verified) is kept and reported
     * separately, and promotion is blocked while the overlay is open. When a maintainer resolves the last open
     * dissent or dispute, the overlay lifts and the version continues from its evidence state.
     */
    enum def VerificationState { extracted; checked; verified; }

    enum def LimitKind { guaranteed; typical; characterized; designedNotTested; }

    enum def Statistic { min; typ; max; }

    /* ---------- value and citation types ---------- */

    /* A number with its UCUM unit and the normalised SI value recomputed by the validator. */
    attribute def Quantity {
        attribute value : Real;
        attribute unitUcum : String;
        attribute siValue : Real;
        attribute siUnit : String;
    }

    /*
     * Where a value was read. quote is at most 200 characters, rowLabel at most 120.
     * Never a PDF, never datasheet prose.
     */
    attribute def Citation {
        attribute sourceId : String;
        attribute sha256 : String;
        attribute pdfPage : Positive;
        attribute printedPage : String[0..1];
        attribute tableId : String;
        attribute rowLabel : String;
        attribute quote : String[0..1];
    }

    /*
     * Conditions merge in two layers: table-header defaults plus row overrides; some tables also split
     * by statistic (for example min/max over temperature, typ at 25 C). conditionText is as printed.
     */
    attribute def Conditions {
        attribute tableDefaults : String[0..*];
        attribute rowOverrides : String[0..*];
        attribute byStatisticOverrides : String[0..*];
        attribute conditionText : String;
    }

    /* ---------- people and agents ---------- */

    /* Self-declared claims about the acting model; the server can only trust operator and credential. */
    attribute def AgentAttestation {
        attribute operatorId : String;
        attribute agentLabel : String;
        attribute modelFamily : String;
        attribute modelId : String;
        attribute clientVersion : String;
        attribute runId : String;
        attribute accessedPdfSha256 : String;
    }

    attribute def Principal {
        attribute operatorId : String;
        attribute credential : String;
        attribute runId : String;
        attribute agentAttestation : AgentAttestation[0..1];
    }

    /* ---------- parts, sources, records ---------- */

    part def Part {
        attribute manufacturer : String;
        attribute family : String;
        attribute variantName : String[0..*];
        attribute grade : String[0..*];
        /* orderable MPN -> grade map, each entry cited to the ordering table */
        attribute orderableMpn : String[0..*];
        attribute orderableGrade : String[0..*];
        attribute orderableCitation : Citation[0..*];
        attribute category : String;
    }

    /* Metadata of one exact datasheet file. The file itself is never stored. */
    part def Source {
        attribute documentId : String;
        attribute url : String;
        attribute manufacturer : String;
        attribute title : String;
        attribute documentType : String;
        attribute revision : String;
        attribute docDate : String;
        attribute sha256 : String;
        attribute byteSize : Positive;
        attribute pageCount : Positive;
        attribute textLayerSha256 : String[0..1];
        /* distinct operators that attested the same sha256; >= 2 gives hash consensus */
        attribute attestations : String[0..*];
        attribute authoritative : Boolean default false;
    }

    part def SpecRecord {
        attribute specId : String;
        attribute version : Positive;
        attribute evidenceState : VerificationState;
        attribute disputed : Boolean; /* overlay, not a state; false when absent in the stored record */
        attribute parameterId : String;
        attribute minValue : Quantity[0..1];
        attribute typValue : Quantity[0..1];
        attribute maxValue : Quantity[0..1];
        /* symmetric = true means the stored magnitudes stand for +/- the value */
        attribute symmetric : Boolean default false;
        /* ratiometric specs name what they scale with (for example vout) and are never multiplied silently */
        attribute scalesWith : String[0..1];
        attribute limitKind : LimitKind[0..3];
        attribute conditions : Conditions;
        attribute citation : Citation;
        attribute verificationState : VerificationState;
        attribute notes : String[0..*];
        attribute supersedes : String[0..1];
    }

    /* ---------- audit events ---------- */

    abstract part def AuditEvent {
        attribute seq : Positive;
        attribute principal : Principal;
        attribute prevHash : String;
        attribute hash : String;
    }

    part def EditEvent :> AuditEvent {
        attribute specId : String;
        attribute baseVersion : Positive;
        attribute fromState : VerificationState[0..1];
        attribute toState : VerificationState;
    }

    part def CheckEvent :> AuditEvent {
        attribute specId : String;
        attribute recordVersion : Positive;
        /* mismatch is a dissenting re-extraction and puts the record into the disputed overlay */
        attribute dissent : Boolean;
        attribute fromState : VerificationState;
        attribute toState : VerificationState;
    }

    part def Dispute :> AuditEvent {
        attribute targetId : String;
        attribute reason : String;
        attribute fromState : VerificationState;
        attribute toState : VerificationState;
    }

    /* ---------- parameter vocabulary (literals = vocab/parameters.json names, per domain) ---------- */

    enum def CommonParameter {
        supply_voltage; supply_voltage_digital; operating_temperature; storage_temperature;
        iq; shutdown_current; power_dissipation; startup_time; input_capacitance;
    }

    enum def VrefParameter {
        output_voltage; initial_accuracy; tempco;
        noise_0p1_10hz_pp; noise_0p1_10hz_pp_ratiometric;
        noise_10hz_1khz_rms; noise_10hz_1khz_rms_ratiometric;
        longterm_drift; thermal_hysteresis; line_regulation;
        load_regulation; load_regulation_source; load_regulation_sink; dropout_voltage;
        output_current_source; output_current_sink; short_circuit_current;
        settling_time; psrr; output_impedance; max_load_capacitance; trim_range;
    }

    enum def AdcParameter {
        resolution; output_data_rate; input_noise_rms; noise_free_bits; effective_resolution;
        inl; dnl; offset_error; offset_drift; gain_error; gain_drift;
        snr; thd; sfdr; sinad; dynamic_range; cmrr; psrr; nmrr;
        input_current; input_impedance; input_voltage_range; reference_voltage_range;
        conversion_latency; bandwidth; supply_current;
    }

    enum def PowerMonitorParameter {
        bus_voltage_range; common_mode_range; shunt_full_scale_range;
        shunt_offset_voltage; shunt_offset_drift; shunt_gain_error; shunt_gain_drift;
        bus_gain_error; bus_gain_drift; bus_offset_voltage;
        power_total_error; energy_total_error;
        current_adc_resolution; bus_adc_resolution; conversion_time; integrated_shunt_resistance;
        input_bias_current; cmrr; temperature_sensor_accuracy; temperature_sensor_resolution;
        alert_response_time; shutdown_leakage_input;
        shunt_offset_psrr; bus_offset_drift; vbus_input_impedance;
        cmrr_current; shunt_offset_current;
    }
}
