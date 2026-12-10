ALTER TABLE "chapters" ADD COLUMN "chapter_history_id" TEXT, ADD COLUMN "saved_versions" JSONB;
CREATE UNIQUE INDEX "chapters_chapter_history_id_key" ON "chapters"("chapter_history_id");
