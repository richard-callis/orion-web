-- CreateTable
CREATE TABLE IF NOT EXISTS "note_graph_layout" (
    "noteId" TEXT NOT NULL,
    "x" DOUBLE PRECISION NOT NULL,
    "y" DOUBLE PRECISION NOT NULL,
    "layoutHash" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "note_graph_layout_pkey" PRIMARY KEY ("noteId")
);
