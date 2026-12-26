-- DropIndex
-- Covered by the other indexes starting with userId; CONCURRENTLY avoids locking the Recording table and must be the only statement in this migration
DROP INDEX CONCURRENTLY IF EXISTS "Recording_userId_createdAt_idx";
