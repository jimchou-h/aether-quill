ALTER TABLE "documents" ADD COLUMN "index_attempt_id" TEXT;
ALTER TABLE "documents" ADD COLUMN "index_attempt_version" INTEGER;
ALTER TABLE "documents" ADD COLUMN "published_index_attempt_id" TEXT;
ALTER TABLE "documents" ADD COLUMN "versioned_indexing" BOOLEAN NOT NULL DEFAULT false;
