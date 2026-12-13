ALTER TABLE "chapter_review_sessions" ADD COLUMN "chapter_id" TEXT;

CREATE INDEX "chapter_review_sessions_identity_idx"
    ON "chapter_review_sessions"("project_id", "chapter_id", "user_id", "updated_at");
