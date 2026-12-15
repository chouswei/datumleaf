export type State = 'extracted' | 'checked' | 'verified';
export type Statistic = 'min' | 'typ' | 'max';

export interface Quantity {
  value: number;
  unit_ucum: string;
  si_value: number;
  si_unit: string;
}

export interface AgentAttestation {
  operator_id: string;
  agent_label: string;
  model_family: string;
  model_id: string;
  client_version: string;
  run_id: string;
  accessed_pdf_sha256: string;
}

export interface Principal {
  operator_id: string;
  credential: string;
  run_id: string;
  agent_attestation?: AgentAttestation;
}

export interface Citation {
  source_id: string;
  sha256: string;
  pdf_page: number;
  printed_page?: string | number | null;
  table_id: string;
  row_label: string;
  quote?: string;
}

export interface Values {
  min: Quantity | null;
  typ: Quantity | null;
  max: Quantity | null;
  symmetric: boolean;
  measure?: 'rms' | 'pp';
  scales_with?: string;
  limit_kind: Partial<Record<Statistic, string>>;
}

export interface Conditions {
  table_defaults: Record<string, any>;
  row: Record<string, any>;
  by_statistic_overrides: Record<string, any>;
  condition_text: string;
}

export interface SpecRecord {
  spec_id: string;
  version: number;
  state: State;
  /** overlay, not a state: true while a dissenting check or dispute is open; absent means false */
  disputed?: boolean;
  grade: string | null;
  parameter: { id: string; symbol_in_datasheet?: string; name_in_datasheet?: string };
  values: Values;
  conditions: Conditions;
  citation: Citation;
  provenance: { extracted_by: Principal };
  notes: string[];
  supersedes: string | null;
}

export interface Orderable {
  mpn: string;
  grade: string | null;
  variant?: string;
  citation: Citation;
}

export interface PartFile {
  schema_version: '0.1';
  part: {
    id: string;
    manufacturer: string;
    manufacturer_slug: string;
    family: string;
    variants?: string[];
    category: 'vref' | 'adc' | 'power_monitor';
    coverage: 'no_source' | 'partial' | 'complete';
    grades: { id: string; name: string }[];
    orderables: Orderable[];
  };
  records: SpecRecord[];
}

export interface Source {
  document_id: string;
  url: string;
  manufacturer: string;
  title: string;
  document_type: 'datasheet' | 'errata' | 'app_note' | 'other';
  revision: string;
  doc_date: string;
  sha256: string;
  byte_size: number;
  page_count: number;
  text_layer_sha256?: string;
  retrieved_at?: string;
  status?: 'current' | 'possibly_superseded';
  attestations: { operator_id: string; at: string }[];
  authoritative: boolean;
}

export type EventType =
  | 'add_source' | 'attest_source' | 'add_part' | 'create' | 'edit'
  | 'check' | 'verify' | 'dispute' | 'resolve' | 'revert'
  | 'snapshot_marker' | 'rebuild_marker';

export interface HistoryEvent {
  seq: number;
  ts: string;
  type: EventType;
  principal: Principal;
  idempotency_key?: string;
  payload: any;
  prev_hash: string;
  /** ed25519 key (sha256 of the raw public key, hex) that signed this event; absent only on legacy events */
  key_id?: string;
  /** base64 ed25519 signature over signingText(event); absent only on legacy events */
  signature?: string;
  hash: string;
}

export interface UnitDef {
  code: string;
  dimension: string;
  si_factor: number;
  si_offset?: number;
  si_unit: string;
  description: string;
}

export interface ParamDef {
  id: string;
  domain: 'vref' | 'adc' | 'pm' | 'common';
  name: string;
  dimension: string;
  preferred_unit: string;
  allowed_units: string[];
  aliases: string[];
  statistics: Statistic[];
  description: string;
  symmetric_allowed?: boolean;
  measures?: ('rms' | 'pp')[];
  scales_with?: string;
}

export interface Policy {
  promotion: { verified_path_a: { checks_required: number; distinct_operators: number; distinct_model_families: number } };
  limits: { quote_max: number; row_label_max: number; si_relative_tolerance: number };
}

export interface Trust {
  maintainers: string[];
  trusted_operators: string[];
}

export interface HostLists {
  distributor_blocklist: string[];
  manufacturer_allowlist: string[];
}

export interface Issue {
  severity: 'error' | 'warning';
  file: string;
  spec_id?: string;
  message: string;
}
