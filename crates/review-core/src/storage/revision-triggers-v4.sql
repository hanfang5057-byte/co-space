CREATE TRIGGER review_documents_revision AFTER UPDATE OF content,version,updated_at ON review_documents
      WHEN OLD.content IS NOT NEW.content OR OLD.version IS NOT NEW.version OR OLD.updated_at IS NOT NEW.updated_at
      BEGIN UPDATE review_documents SET ui_revision=ui_revision+1 WHERE id=NEW.id; END;
    CREATE TRIGGER review_suggestions_revision_insert AFTER INSERT ON review_suggestions BEGIN UPDATE review_documents SET ui_revision=ui_revision+1 WHERE id=NEW.doc_id; END;
    CREATE TRIGGER review_suggestions_revision_update AFTER UPDATE ON review_suggestions
      WHEN OLD.status IS NOT NEW.status OR OLD.base_version IS NOT NEW.base_version OR OLD.from_pos IS NOT NEW.from_pos OR OLD.to_pos IS NOT NEW.to_pos OR OLD.expected IS NOT NEW.expected OR OLD.replacement IS NOT NEW.replacement OR OLD.author IS NOT NEW.author OR OLD.explanation IS NOT NEW.explanation
      BEGIN UPDATE review_documents SET ui_revision=ui_revision+1 WHERE id=NEW.doc_id; END;
    CREATE TRIGGER review_suggestions_revision_delete AFTER DELETE ON review_suggestions BEGIN UPDATE review_documents SET ui_revision=ui_revision+1 WHERE id=OLD.doc_id; END;
    CREATE TRIGGER space_comments_revision_insert AFTER INSERT ON space_comments BEGIN UPDATE review_documents SET ui_revision=ui_revision+1 WHERE id=NEW.doc_id; END;
    CREATE TRIGGER space_comments_revision_update AFTER UPDATE ON space_comments
      WHEN OLD.status IS NOT NEW.status OR OLD.request_id IS NOT NEW.request_id OR OLD.from_pos IS NOT NEW.from_pos OR OLD.to_pos IS NOT NEW.to_pos OR OLD.doc_version IS NOT NEW.doc_version
      BEGIN UPDATE review_documents SET ui_revision=ui_revision+1 WHERE id=NEW.doc_id; END;
    CREATE TRIGGER space_comments_revision_delete AFTER DELETE ON space_comments BEGIN UPDATE review_documents SET ui_revision=ui_revision+1 WHERE id=OLD.doc_id; END;
    CREATE TRIGGER comment_results_revision_insert AFTER INSERT ON space_comment_results BEGIN UPDATE review_documents SET ui_revision=ui_revision+1 WHERE id=NEW.doc_id; END;
    CREATE TRIGGER comment_results_revision_update AFTER UPDATE ON space_comment_results
      WHEN OLD.suggestion_ids IS NOT NEW.suggestion_ids OR OLD.status IS NOT NEW.status OR OLD.reason IS NOT NEW.reason
      BEGIN UPDATE review_documents SET ui_revision=ui_revision+1 WHERE id=NEW.doc_id; END;
    CREATE TRIGGER comment_results_revision_delete AFTER DELETE ON space_comment_results BEGIN UPDATE review_documents SET ui_revision=ui_revision+1 WHERE id=OLD.doc_id; END;
