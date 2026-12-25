-- CreateIndex
-- CONCURRENTLY avoids locking writes on the large Recording table; it must be the only statement in this migration
-- If this fails partway, drop the invalid index it leaves behind before retrying, IF NOT EXISTS would keep it as is
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Recording_userId_clientId_expiresAt_idx" ON "Recording"("userId", "clientId", "expiresAt");
