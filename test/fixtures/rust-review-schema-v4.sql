CREATE TABLE review_documents (
      id TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(typeof(version)='integer' AND version >= 0), content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
      ui_revision INTEGER NOT NULL DEFAULT 0 CHECK(typeof(ui_revision)='integer' AND ui_revision >= 0)
    );
    CREATE TABLE review_suggestions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id TEXT NOT NULL REFERENCES review_documents(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK(status IN ('pending','accepted','rejected','conflicted')),
      base_version INTEGER NOT NULL CHECK(typeof(base_version)='integer' AND base_version >= 0),
      from_pos INTEGER NOT NULL CHECK(typeof(from_pos)='integer' AND from_pos >= 0), to_pos INTEGER NOT NULL CHECK(typeof(to_pos)='integer' AND to_pos >= from_pos),
      expected TEXT NOT NULL, replacement TEXT NOT NULL,
      before_context TEXT NOT NULL, after_context TEXT NOT NULL,
      created_order INTEGER NOT NULL CHECK(typeof(created_order)='integer' AND created_order > 0), author TEXT NOT NULL DEFAULT 'Agent',
      created_at TEXT NOT NULL DEFAULT '', explanation TEXT NOT NULL DEFAULT '',
      UNIQUE(doc_id, created_order)
    );
    CREATE TABLE review_operations (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL);
    CREATE TABLE review_changes (
      doc_id TEXT NOT NULL REFERENCES review_documents(id) ON DELETE CASCADE,
      version INTEGER NOT NULL CHECK(typeof(version)='integer' AND version > 0), from_pos INTEGER NOT NULL CHECK(typeof(from_pos)='integer' AND from_pos >= 0),
      to_pos INTEGER NOT NULL CHECK(typeof(to_pos)='integer' AND to_pos >= from_pos), inserted_length INTEGER NOT NULL CHECK(typeof(inserted_length)='integer' AND inserted_length >= 0),
      suggestion_order INTEGER NOT NULL DEFAULT 0 CHECK(typeof(suggestion_order)='integer' AND suggestion_order >= 0), PRIMARY KEY(doc_id, version)
    );
    CREATE TABLE space_comments (
      id TEXT PRIMARY KEY, doc_id TEXT NOT NULL REFERENCES review_documents(id) ON DELETE CASCADE,
      quote TEXT NOT NULL CHECK(length(quote) > 0), body TEXT NOT NULL CHECK(length(body) > 0),
      from_pos INTEGER NOT NULL CHECK(typeof(from_pos)='integer' AND from_pos >= 0), to_pos INTEGER NOT NULL CHECK(typeof(to_pos)='integer' AND to_pos > from_pos),
      doc_version INTEGER NOT NULL CHECK(typeof(doc_version)='integer' AND doc_version >= 0),
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','sent','failed','unknown','processed')),
      request_id TEXT REFERENCES space_comment_sends(id) ON DELETE SET NULL,
      context_before TEXT NOT NULL DEFAULT '', context_after TEXT NOT NULL DEFAULT '', created_at TEXT,
      UNIQUE(id, doc_id)
    );
    CREATE TABLE space_comment_sends (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, session_id TEXT NOT NULL,
      doc_id TEXT NOT NULL REFERENCES review_documents(id) ON DELETE CASCADE,
      payload TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('sending','sent','failed','unknown')), error TEXT
    );
    CREATE TABLE space_comment_completions (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL,
      doc_id TEXT NOT NULL REFERENCES review_documents(id) ON DELETE CASCADE,
      result TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE space_comment_results (
      comment_id TEXT PRIMARY KEY, doc_id TEXT NOT NULL,
      suggestion_ids TEXT NOT NULL, operation_id TEXT NOT NULL, updated_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'processed' CHECK(status IN ('pending','processed','needs_clarification')),
      reason TEXT,
      FOREIGN KEY(comment_id, doc_id) REFERENCES space_comments(id, doc_id) ON DELETE CASCADE,
      FOREIGN KEY(doc_id) REFERENCES review_documents(id) ON DELETE CASCADE
    );
    CREATE TABLE collaboration_instructions (
      scope TEXT PRIMARY KEY, content TEXT NOT NULL, version INTEGER NOT NULL CHECK(typeof(version)='integer' AND version >= 0), updated_at TEXT NOT NULL
    );
    CREATE TABLE collaboration_operations (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL);
    CREATE TABLE space_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE cospace_data_layout (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL);
    CREATE TABLE cospace_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE INDEX review_suggestions_doc_status_order_idx ON review_suggestions(doc_id, status, created_order);
    CREATE INDEX review_suggestions_doc_order_idx ON review_suggestions(doc_id, created_order);
    CREATE INDEX space_comments_doc_status_idx ON space_comments(doc_id, status);
    CREATE INDEX space_comment_sends_doc_status_idx ON space_comment_sends(doc_id, status);
    CREATE INDEX space_comment_completions_doc_idx ON space_comment_completions(doc_id);
    CREATE INDEX space_comment_results_doc_idx ON space_comment_results(doc_id);
    CREATE INDEX space_comments_request_id_idx ON space_comments(request_id);
