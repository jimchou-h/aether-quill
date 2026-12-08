-- Record which body version a saved summary was based on (discussion evidence freshness)
ALTER TABLE "chapters" ADD COLUMN "summary_content_version" TEXT;
