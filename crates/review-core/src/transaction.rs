//! Immediate top-level transactions with nested savepoints for atomic batches.
use rusqlite::Connection;
use std::ops::Deref;

pub struct ScopedTransaction<'a> {
    db: &'a Connection,
    nested: bool,
    finished: bool,
}
impl<'a> ScopedTransaction<'a> {
    pub fn begin(db: &'a Connection) -> rusqlite::Result<Self> {
        let nested = !db.is_autocommit();
        db.execute_batch(if nested {
            "SAVEPOINT cospace_operation"
        } else {
            "BEGIN IMMEDIATE"
        })?;
        Ok(Self {
            db,
            nested,
            finished: false,
        })
    }
    pub fn commit(mut self) -> rusqlite::Result<()> {
        self.db.execute_batch(if self.nested {
            "RELEASE SAVEPOINT cospace_operation"
        } else {
            "COMMIT"
        })?;
        self.finished = true;
        Ok(())
    }
}
impl Deref for ScopedTransaction<'_> {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        self.db
    }
}
impl Drop for ScopedTransaction<'_> {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self.db.execute_batch(if self.nested {
                "ROLLBACK TO SAVEPOINT cospace_operation; RELEASE SAVEPOINT cospace_operation"
            } else {
                "ROLLBACK"
            });
        }
    }
}
