CREATE TABLE schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE persona (
    persona_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    namespace TEXT NOT NULL,
    bio TEXT NOT NULL DEFAULT '',
    settings_json TEXT NOT NULL DEFAULT '{}',
    persona_entity_id TEXT REFERENCES entity(entity_id),
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE conversation (
    conversation_id TEXT PRIMARY KEY,
    owner_persona_id TEXT NOT NULL REFERENCES persona(persona_id),
    namespace TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    access_scope TEXT NOT NULL DEFAULT 'private'
        CHECK (access_scope IN ('private', 'shared', 'public')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE entity (
    entity_id TEXT PRIMARY KEY,
    canonical TEXT NOT NULL,
    canonical_norm TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    namespace TEXT NOT NULL,
    anchor_src TEXT NOT NULL CHECK (anchor_src IN ('preindex', 'fallback', 'first_seen')),
    anchor_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    is_persona_entity INTEGER NOT NULL DEFAULT 0 CHECK (is_persona_entity IN (0, 1)),
    created_at INTEGER NOT NULL
);

CREATE TABLE raw_message (
    l1_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversation(conversation_id),
    owner_persona_id TEXT NOT NULL REFERENCES persona(persona_id),
    namespace TEXT NOT NULL,
    speaker_persona_id TEXT NOT NULL REFERENCES persona(persona_id),
    access_scope TEXT NOT NULL CHECK (access_scope IN ('private', 'shared', 'public')),
    seq INTEGER NOT NULL,
    ts_ms INTEGER NOT NULL,
    role TEXT NOT NULL,
    raw_text TEXT NOT NULL,
    native_hash TEXT NOT NULL,
    native_key TEXT NOT NULL,
    source_id TEXT NOT NULL,
    ingested_at INTEGER NOT NULL,
    UNIQUE (conversation_id, source_id, native_key),
    UNIQUE (conversation_id, seq)
);

CREATE TABLE raw_block (
    block_id TEXT PRIMARY KEY,
    l1_id TEXT NOT NULL REFERENCES raw_message(l1_id),
    block_no INTEGER NOT NULL,
    kind TEXT NOT NULL,
    is_visible INTEGER NOT NULL CHECK (is_visible IN (0, 1)),
    text TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    UNIQUE (l1_id, block_no)
);

CREATE TABLE clean_slice (
    l2_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversation(conversation_id),
    owner_persona_id TEXT NOT NULL REFERENCES persona(persona_id),
    namespace TEXT NOT NULL,
    access_scope TEXT NOT NULL CHECK (access_scope IN ('private', 'shared', 'public')),
    text TEXT NOT NULL CHECK (length(trim(text)) > 0),
    chunk_hash TEXT NOT NULL,
    transform_version TEXT NOT NULL,
    ts_start INTEGER NOT NULL,
    ts_end INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE slice_member (
    l2_id TEXT NOT NULL REFERENCES clean_slice(l2_id),
    ordinal INTEGER NOT NULL,
    l1_id TEXT NOT NULL REFERENCES raw_message(l1_id),
    block_no INTEGER,
    char_from INTEGER,
    char_to INTEGER,
    PRIMARY KEY (l2_id, ordinal),
    FOREIGN KEY (l1_id, block_no) REFERENCES raw_block(l1_id, block_no)
);

CREATE TABLE raw_message_entity (
    l1_id TEXT NOT NULL REFERENCES raw_message(l1_id),
    entity_id TEXT NOT NULL REFERENCES entity(entity_id),
    PRIMARY KEY (l1_id, entity_id)
);

CREATE TABLE entity_alias (
    alias_id TEXT PRIMARY KEY,
    alias TEXT NOT NULL,
    normalized_alias TEXT NOT NULL,
    entity_id TEXT NOT NULL REFERENCES entity(entity_id),
    namespace TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'rejected', 'dismissed')),
    confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1)
);

CREATE TABLE event (
    event_id TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    event_ts INTEGER NOT NULL,
    ts_start INTEGER,
    ts_end INTEGER,
    owner_persona_id TEXT NOT NULL REFERENCES persona(persona_id),
    namespace TEXT NOT NULL,
    access_scope TEXT NOT NULL CHECK (access_scope IN ('private', 'shared', 'public')),
    primary_entity_id TEXT NOT NULL REFERENCES entity(entity_id),
    condition_text TEXT NOT NULL CHECK (length(trim(condition_text)) > 0),
    process_text TEXT NOT NULL DEFAULT '',
    decision TEXT NOT NULL CHECK (length(trim(decision)) > 0),
    essence TEXT NOT NULL CHECK (length(trim(essence)) > 0),
    event_type TEXT NOT NULL CHECK (event_type IN ('history', 'state')),
    slot_key TEXT,
    event_kind TEXT NOT NULL DEFAULT 'atomic' CHECK (event_kind IN ('atomic', 'milestone')),
    timeline_state TEXT NOT NULL DEFAULT 'active' CHECK (timeline_state IN ('active', 'folded')),
    folded_into_event_id TEXT REFERENCES event(event_id),
    record_state TEXT NOT NULL CHECK (record_state IN ('current', 'superseded')),
    supersedes_event_id TEXT REFERENCES event(event_id),
    confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    created_at INTEGER NOT NULL
);

CREATE TABLE event_entity (
    event_id TEXT NOT NULL REFERENCES event(event_id),
    entity_id TEXT NOT NULL REFERENCES entity(entity_id),
    role TEXT NOT NULL CHECK (role IN ('subject', 'object', 'participant', 'mention')),
    confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    PRIMARY KEY (event_id, entity_id, role)
);

CREATE TABLE event_source_ref (
    event_id TEXT NOT NULL REFERENCES event(event_id),
    layer TEXT NOT NULL CHECK (layer IN ('L1', 'L2')),
    source_id TEXT NOT NULL,
    ref TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (event_id, layer, source_id)
);

CREATE TABLE event_fold (
    milestone_event_id TEXT NOT NULL REFERENCES event(event_id),
    member_event_id TEXT NOT NULL UNIQUE REFERENCES event(event_id),
    ordinal INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (milestone_event_id, member_event_id)
);

CREATE TABLE event_embedding (
    event_id TEXT PRIMARY KEY REFERENCES event(event_id),
    model TEXT NOT NULL,
    dimension INTEGER NOT NULL CHECK (dimension > 0),
    vector BLOB NOT NULL,
    content_hash TEXT NOT NULL,
    embedded_at INTEGER NOT NULL
);

CREATE TABLE norm_mapping (
    mapping_id TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    canonical_entity_id TEXT NOT NULL REFERENCES entity(entity_id),
    canonical_origin TEXT NOT NULL CHECK (canonical_origin IN ('existing', 'new')),
    rationale_json TEXT NOT NULL,
    similarity REAL,
    band TEXT NOT NULL CHECK (band IN ('normalize', 'exempt')),
    confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'rejected')),
    supersedes_mapping_id TEXT REFERENCES norm_mapping(mapping_id),
    created_by TEXT NOT NULL,
    owner_persona_id TEXT NOT NULL REFERENCES persona(persona_id),
    namespace TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE norm_mapping_member (
    mapping_id TEXT NOT NULL REFERENCES norm_mapping(mapping_id),
    source_fingerprint_id TEXT NOT NULL REFERENCES entity(entity_id),
    is_canonical_self INTEGER NOT NULL CHECK (is_canonical_self IN (0, 1)),
    rank INTEGER NOT NULL,
    PRIMARY KEY (mapping_id, source_fingerprint_id)
);

CREATE INDEX idx_raw_message_conversation ON raw_message(conversation_id, seq);

CREATE INDEX idx_raw_block_visible ON raw_block(l1_id, is_visible, block_no);

CREATE INDEX idx_clean_slice_owner ON clean_slice(owner_persona_id, namespace, ts_end DESC);

CREATE INDEX idx_slice_member_l1 ON slice_member(l1_id);

CREATE INDEX idx_raw_message_entity ON raw_message_entity(entity_id, l1_id);

CREATE INDEX idx_entity_name ON entity(namespace, canonical_norm);

CREATE INDEX idx_alias_name ON entity_alias(namespace, normalized_alias);

CREATE INDEX idx_alias_entity ON entity_alias(entity_id);

CREATE INDEX idx_event_owner_time ON event(owner_persona_id, namespace, event_ts DESC);

CREATE INDEX idx_event_slot ON event(primary_entity_id, owner_persona_id, slot_key, record_state);

CREATE INDEX idx_event_timeline ON event(primary_entity_id, timeline_state, record_state, event_ts DESC);

CREATE INDEX idx_event_fold_parent ON event_fold(milestone_event_id, ordinal);

CREATE INDEX idx_event_embedding_model ON event_embedding(model, dimension);

CREATE INDEX idx_event_entity_trace ON event_entity(entity_id, event_id);

CREATE INDEX idx_norm_resolve ON norm_mapping_member(source_fingerprint_id, mapping_id);

CREATE INDEX idx_norm_canonical ON norm_mapping(canonical_entity_id, status);

CREATE TRIGGER entity_anchor_immutable
BEFORE UPDATE OF entity_id, canonical, canonical_norm, entity_type, namespace,
    anchor_src, anchor_hash, is_persona_entity ON entity
BEGIN
    SELECT RAISE(ABORT, 'entity identity and anchor are immutable');
END;

CREATE TRIGGER event_core_immutable
BEFORE UPDATE OF event_id, request_hash, event_ts, ts_start, ts_end,
    owner_persona_id, namespace, access_scope, primary_entity_id,
    condition_text, process_text, decision, essence, event_type, slot_key ON event
BEGIN
    SELECT RAISE(ABORT, 'event core is immutable');
END;

CREATE TRIGGER event_entity_no_update
BEFORE UPDATE ON event_entity
BEGIN
    SELECT RAISE(ABORT, 'event entity references are immutable');
END;

CREATE TRIGGER event_entity_no_delete
BEFORE DELETE ON event_entity
BEGIN
    SELECT RAISE(ABORT, 'event entity references are immutable');
END;

CREATE TRIGGER event_kind_immutable
BEFORE UPDATE OF event_kind ON event
BEGIN
    SELECT RAISE(ABORT, 'event kind is immutable');
END;

CREATE TRIGGER event_fold_once
BEFORE UPDATE OF timeline_state, folded_into_event_id ON event
WHEN OLD.timeline_state != 'active' OR NEW.timeline_state != 'folded'
    OR NEW.folded_into_event_id IS NULL
BEGIN
    SELECT RAISE(ABORT, 'an active event can only be folded once');
END;

CREATE TRIGGER event_fold_no_update
BEFORE UPDATE ON event_fold
BEGIN
    SELECT RAISE(ABORT, 'fold relations are immutable');
END;

CREATE TRIGGER event_fold_no_delete
BEFORE DELETE ON event_fold
BEGIN
    SELECT RAISE(ABORT, 'fold relations are immutable');
END;

CREATE TRIGGER norm_mapping_core_immutable
BEFORE UPDATE OF mapping_id, request_hash, canonical_entity_id, canonical_origin, rationale_json,
    similarity, band, confidence, supersedes_mapping_id, created_by,
    owner_persona_id, namespace, created_at ON norm_mapping
BEGIN
    SELECT RAISE(ABORT, 'normalization mapping core is immutable');
END;

CREATE TRIGGER norm_mapping_no_delete
BEFORE DELETE ON norm_mapping
BEGIN
    SELECT RAISE(ABORT, 'normalization history is append-only');
END;

CREATE TRIGGER norm_member_no_update
BEFORE UPDATE ON norm_mapping_member
BEGIN
    SELECT RAISE(ABORT, 'normalization members are immutable');
END;

CREATE TRIGGER norm_member_no_delete
BEFORE DELETE ON norm_mapping_member
BEGIN
    SELECT RAISE(ABORT, 'normalization members are immutable');
END;

CREATE TABLE l1_watermark (
  session_id  TEXT PRIMARY KEY,
  through_seq INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE l1_turn (
  session_id TEXT NOT NULL,
  turn       INTEGER NOT NULL,
  start_seq  INTEGER NOT NULL,
  end_seq    INTEGER NOT NULL,
  reason     TEXT,
  PRIMARY KEY (session_id, turn)
);

CREATE TABLE l1_anchor (
  session_id   TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  event_type   TEXT NOT NULL,
  role         TEXT NOT NULL CHECK (role IN ('user','assistant','tool','system','developer')),
  ts           INTEGER NOT NULL,
  turn_id      INTEGER,
  surface_state TEXT NOT NULL DEFAULT 'current'
               CHECK (surface_state IN ('current','shadowed','log-only')),
  evt_hash     TEXT,
  PRIMARY KEY (session_id, seq)
);

CREATE TABLE l2_slice (
  l2_id              TEXT PRIMARY KEY,
  session_id         TEXT NOT NULL,
  owner_persona_id   TEXT NOT NULL,
  namespace          TEXT NOT NULL,
  access_scope       TEXT NOT NULL DEFAULT 'shared'
                     CHECK (access_scope IN ('private','shared','public')),
  text               TEXT NOT NULL CHECK (length(trim(text)) > 0),
  chunk_hash         TEXT,
  doc_len            INTEGER NOT NULL,
  projection_version INTEGER NOT NULL DEFAULT 1,
  transform_version  INTEGER NOT NULL DEFAULT 1,
  role               TEXT NOT NULL CHECK (role IN ('user','assistant')),
  status             TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active','merged','archived','forgotten')),
  forgotten_at       INTEGER,
  ts_start           INTEGER NOT NULL,
  ts_end             INTEGER NOT NULL,
  created_at         INTEGER NOT NULL
);

CREATE INDEX idx_l2_session ON l2_slice(session_id, ts_start);

CREATE INDEX idx_l2_owner   ON l2_slice(namespace, owner_persona_id, access_scope, ts_start);

CREATE INDEX idx_l2_status  ON l2_slice(status);

CREATE TABLE l2_slice_member (
  l2_id      TEXT NOT NULL,
  ordinal    INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  seq_from   INTEGER NOT NULL,
  seq_to     INTEGER NOT NULL,
  char_from  INTEGER,
  char_to    INTEGER,
  PRIMARY KEY (l2_id, ordinal)
);

CREATE UNIQUE INDEX ux_l2_member_span ON l2_slice_member(session_id, seq_from, seq_to, ordinal, l2_id);

CREATE INDEX idx_l2_member_rev ON l2_slice_member(session_id, seq_from);

CREATE TABLE l2_postings (
  token TEXT NOT NULL,
  l2_id TEXT NOT NULL,
  tf    INTEGER NOT NULL,
  PRIMARY KEY (token, l2_id)
);

CREATE INDEX idx_post_by_l2 ON l2_postings(l2_id);

CREATE TABLE l2_token_stat (
  token TEXT PRIMARY KEY,
  df    INTEGER NOT NULL
);

CREATE INDEX idx_token_df ON l2_token_stat(df);

CREATE TABLE memory_meta (
  k TEXT PRIMARY KEY,
  v INTEGER NOT NULL
);

CREATE TABLE tombstone (
  target_table TEXT NOT NULL,
  target_id    TEXT NOT NULL,
  forgotten_at INTEGER NOT NULL,
  reason       TEXT,
  PRIMARY KEY (target_table, target_id)
);
