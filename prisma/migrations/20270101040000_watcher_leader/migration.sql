-- Single scan leader per shard: DB lease row that expires on its own.
CREATE TABLE "WatcherLeader" (
    "id" TEXT NOT NULL,
    "holder" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WatcherLeader_pkey" PRIMARY KEY ("id")
);
