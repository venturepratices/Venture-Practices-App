-- CreateTable
CREATE TABLE "TeamMemberGmailConnection" (
    "id" TEXT NOT NULL,
    "teamMemberId" TEXT NOT NULL,
    "googleEmail" TEXT,
    "encryptedAccessToken" TEXT NOT NULL,
    "encryptedRefreshToken" TEXT NOT NULL,
    "accessTokenExpiresAt" TIMESTAMP(3) NOT NULL,
    "scopes" TEXT NOT NULL,
    "connectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastReadAt" TIMESTAMP(3),
    "lastReadError" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TeamMemberGmailConnection_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TeamMemberGmailConnection_teamMemberId_key" ON "TeamMemberGmailConnection"("teamMemberId");

-- AddForeignKey
ALTER TABLE "TeamMemberGmailConnection" ADD CONSTRAINT "TeamMemberGmailConnection_teamMemberId_fkey" FOREIGN KEY ("teamMemberId") REFERENCES "TeamMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;
