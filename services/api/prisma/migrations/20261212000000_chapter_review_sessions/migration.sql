CREATE TABLE "chapter_review_sessions" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "project_id" TEXT NOT NULL,
  "chapter_no" INTEGER NOT NULL,
  "user_id" TEXT NOT NULL,
  "revision" INTEGER NOT NULL,
  "status" TEXT NOT NULL,
  "base_updated_at" TIMESTAMP(3) NOT NULL,
  "base_content_hash" TEXT NOT NULL,
  "operation_id" TEXT NOT NULL,
  "snapshot_json" JSONB NOT NULL,
  "checkpoint_json" JSONB NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "chapter_review_sessions_scope_idx" ON "chapter_review_sessions"("project_id", "chapter_no", "user_id", "updated_at");
