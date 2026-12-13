CREATE TABLE "structured_parse_tasks" (
    "project_id" TEXT NOT NULL,
    "chapter_no" INTEGER NOT NULL,
    "target" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "attempt_id" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "error_message" TEXT,
    CONSTRAINT "structured_parse_tasks_pkey" PRIMARY KEY ("project_id", "chapter_no", "target"),
    CONSTRAINT "structured_parse_tasks_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
