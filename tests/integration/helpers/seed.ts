import type { Prisma, PrismaClient } from "../../../src/generated/prisma/client";
import type { buildBlobFixtures } from "./blob-fixtures";

/**
 * Seeds the source database of the round-trip test through Prisma: at least one
 * row in every table the backup covers, with the awkward values a real database
 * holds sooner or later (emoji, right-to-left text, quotes, backslashes, newlines,
 * an empty string, a 1 MB text, the epoch, the year 2099, null and populated JSON,
 * empty and filled arrays, a threaded reply, a converted lead).
 *
 * Everything here is made up. The "tokens", "hashes" and "keys" are fake strings.
 */

const EPOCH = new Date(0);
const FAR = new Date("2099-12-31T23:59:59.999Z");
const t = (iso: string) => new Date(iso);

const ADMIN_EMAIL = "ada.admin@roundtrip-secret.example";
const MEMBER_EMAIL = "zoe.muller@roundtrip-secret.example";
const MEMBER_NAME = "Zo\u00eb M\u00fcller \u65e5\u672c\u8a9e \u0627\u0644\u0639\u0631\u0628\u064a\u0629 \ud83d\ude80";
const ACCESS_TOKEN = "ya29.ROUNDTRIP-ACCESS-TOKEN-SECRET";
const PHONE = "+1 (555) 010-7788";
const SALES_NOTE = "confidential pricing: $48,200 per year ROUNDTRIP";
const TRANSCRIPT_SENTINEL = "ROUNDTRIP transcript sentinel sentence about quarterly pricing";

const FAKE_HASH = "$2b$10$roundtripfakehashroundtripfakehashroundtripfakehash0";
const UNICODE = "Caf\u00e9 \u00fcber na\u00efve \u65e5\u672c\u8a9e \u05e2\u05d1\u05e8\u05d9\u05ea \ud83d\ude80 \ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67\u200d\ud83d\udc66 e\u0301 \u202eevil\u202c";
const QUOTES = `He said "hi", it's a \\backslash\\ path C:\\temp\\new\nline two\r\nline three\ttabbed 100% _ ; '); DROP TABLE "Task"; --`;

/** A text of 1 MiB (in bytes), made of several unicode scripts so it is not trivially compressible. */
function oneMegabyte(): string {
  const unit = `${TRANSCRIPT_SENTINEL}. Na\u00efve caf\u00e9 \u65e5\u672c\u8a9e \ud83d\ude80 line\n`;
  const parts: string[] = [];
  let bytes = 0;
  for (let i = 0; bytes < 1024 * 1024; i++) {
    const piece = `${i}:${unit}`;
    parts.push(piece);
    bytes += Buffer.byteLength(piece, "utf8");
  }
  return parts.join("");
}

export type SeedFacts = {
  /** Real values from the seed that must never be readable in an encrypted backup. */
  secretNeedles: string[];
  /** Tables (snapshot keys) the seed leaves empty on purpose; every other table has rows. */
  unseededTables: string[];
};

export async function seedSourceDatabase(db: PrismaClient, blobs: ReturnType<typeof buildBlobFixtures>): Promise<SeedFacts> {
  const big = blobs.byPathname(blobs.paths.big);
  const empty = blobs.byPathname(blobs.paths.empty);
  const one = blobs.byPathname(blobs.paths.one);

  // -- People and clients ---------------------------------------------------
  await db.teamMember.createMany({
    data: [
      {
        id: "tm-admin",
        name: "Ada Admin",
        email: ADMIN_EMAIL,
        passwordHash: FAKE_HASH,
        isAdmin: true,
        allClientsAccess: true,
        canUseSales: true,
        salesSeesAllDeals: true,
        slackUserId: "U0ROUNDTRIP1",
        ghlUserId: "ghl-user-1",
        notificationPreferences: { slack: { assigned: true, digest: ["mon", "fri"] }, quiet: { from: "2026-01-01T08:00:00Z" } },
        salesDefaultView: { pipeline: "roundtrip-sales", columns: ["title", "value"] },
        salesSavedViews: [{ name: "Big deals", filter: { minValueCents: 100000 } }],
        createdAt: EPOCH,
        updatedAt: FAR,
      },
      {
        id: "tm-member",
        name: MEMBER_NAME,
        email: MEMBER_EMAIL,
        passwordHash: FAKE_HASH,
        mustChangePassword: true,
        canUseSales: true,
        createdAt: t("2026-01-15T08:30:00.123Z"),
        updatedAt: t("2026-11-30T23:59:59.999Z"),
      },
      { id: "tm-sales", name: "Sam Sales", email: "sam.sales@roundtrip-secret.example", passwordHash: FAKE_HASH, canUseSales: true, salesSeesAllDeals: true },
    ] satisfies Prisma.TeamMemberCreateManyInput[],
  });

  await db.client.createMany({
    data: [
      {
        id: "cl-acme",
        name: 'Acme "Quotes" & Sons \\ Co',
        status: "ACTIVE",
        contactName: "Wile E. Coyote",
        contactEmail: "wile@acme-roundtrip.example",
        contactPhone: PHONE,
        secondaryContactName: UNICODE,
        website: "https://acme-roundtrip.example",
        address: "1 Road Runner Way\nSuite 2",
        about: UNICODE,
        source: "",
        slackChannelId: "C0ROUNDTRIP",
        accountManagerId: "tm-admin",
        createdAt: EPOCH,
        updatedAt: FAR,
      },
      { id: "cl-beta", name: "Beta Onboarding", status: "ONBOARDING", createdAt: t("2026-06-01T12:00:00.000Z"), updatedAt: t("2026-06-01T12:00:00.000Z") },
    ] satisfies Prisma.ClientCreateManyInput[],
  });
  await db.clientAccess.createMany({ data: [{ id: "ca-1", teamMemberId: "tm-member", clientId: "cl-acme" }] });
  await db.account.createMany({
    data: [
      {
        id: "acc-1",
        userId: "tm-admin",
        type: "oauth",
        provider: "google",
        providerAccountId: "google-sub-123",
        access_token: ACCESS_TOKEN,
        refresh_token: "1//roundtrip-refresh",
        expires_at: 2147483647,
        token_type: "Bearer",
        scope: "openid email",
        id_token: "eyJ.fake.jwt",
      },
    ],
  });
  await db.session.createMany({
    data: [
      { id: "sess-1", sessionToken: "session-token-roundtrip-1", userId: "tm-admin", expires: FAR },
      { id: "sess-2", sessionToken: "session-token-roundtrip-2", userId: "tm-member", expires: FAR },
    ],
  });
  await db.verificationToken.createMany({ data: [{ identifier: "ada.admin@roundtrip-secret.example", token: "verification-token-roundtrip", expires: FAR }] });
  await db.clientIntake.createMany({
    data: [{ id: "ci-1", clientId: "cl-acme", targetAudience: UNICODE, offerDetails: QUOTES, brandGuidelinesUrl: "https://example.test/brand", additionalNotes: "", submittedAt: FAR }],
  });
  await db.clientUser.createMany({
    data: [{ id: "cu-1", clientId: "cl-acme", name: "Client Person", email: "client.person@acme-roundtrip.example", passwordHash: FAKE_HASH, mustChangePassword: true }],
  });
  await db.clientLink.createMany({ data: [{ id: "cli-1", clientId: "cl-acme", url: "https://example.test/a?b=1&c=%20d", label: "Brand \"kit\"" }] });
  await db.clientCredential.createMany({
    data: [{ id: "cc-1", clientId: "cl-acme", label: "CRM login", encryptedPassword: "enc:v1:ROUNDTRIP-FAKE-CIPHERTEXT", url: "https://crm.example.test", username: "wile" }],
  });
  await db.clientHighLevelConnection.createMany({
    data: [{ id: "chl-1", clientId: "cl-acme", locationId: "loc-123", encryptedToken: "enc:v1:FAKE-TOKEN", webhookSecret: "whsec_roundtrip_fake", lastSyncAt: FAR }],
  });
  await db.conversationMessage.createMany({
    data: [
      {
        id: "cm-1",
        clientId: "cl-acme",
        ghlMessageId: "ghl-msg-1",
        ghlContactId: "ghl-contact-1",
        channel: "SMS",
        direction: "inbound",
        body: UNICODE,
        ghlTimestamp: t("2026-11-05T17:45:00.500Z"),
        ghlConversationId: "ghl-conv-1",
        contactName: "Wile",
        subject: "",
      },
    ],
  });
  await db.clientNote.createMany({
    data: [
      { id: "cn-1", clientId: "cl-acme", body: QUOTES, authorId: "tm-admin" },
      { id: "cn-2", clientId: "cl-acme", body: "" },
      { id: "cn-3", clientId: "cl-acme", body: "2026-12-03T10:00:00+02:00" },
    ],
  });
  await db.planningFolder.createMany({ data: [{ id: "pf-1", clientId: "cl-acme", name: "Q1 ideas", color: "#abcdef" }] });
  await db.planningItem.createMany({
    data: [{ id: "pi-1", clientId: "cl-acme", title: "Spring mailer", description: UNICODE, status: "STRATEGY", folderId: "pf-1", createdById: "tm-member", convertedTaskId: "t-1" }],
  });
  await db.planningItemLink.createMany({ data: [{ id: "pil-1", planningItemId: "pi-1", url: "https://example.test/plan", label: "Plan" }] });
  await db.orderTemplate.createMany({ data: [{ id: "ot-1", name: "Direct mail order", customFields: [{ key: "qty", label: "Quantity", type: "NUMBER" }] }] });
  await db.clientOrder.createMany({
    data: [
      {
        id: "co-1",
        clientId: "cl-acme",
        type: "ORDER",
        sequenceNumber: 1,
        services: [{ name: "Direct mail", status: "ACTIVE" }],
        title: "First order",
        adBudgetCents: 2_000_000_000,
        notes: QUOTES,
        customFieldValues: { qty: 5000, note: null },
        sourceTemplateName: "Direct mail order",
        createdById: "tm-admin",
      },
      { id: "co-2", clientId: "cl-acme", type: "CHANGE_ORDER", sequenceNumber: 2, services: [], rootOrderId: "co-1", parentOrderId: "co-1" },
    ],
  });
  await db.meetingNote.createMany({
    data: [
      {
        id: "mn-1",
        clientId: "cl-acme",
        title: "Kickoff \ud83d\ude80",
        meetingDate: t("2026-10-01T15:00:00.000Z"),
        transcript: oneMegabyte(),
        authorId: "tm-admin",
        summary: "",
        source: "FATHOM_WEBHOOK",
      },
    ],
  });
  await db.landingPage.createMany({
    data: [{ id: "lp-1", clientId: "cl-acme", status: "LIVE", ghlPageUrl: "https://pages.example.test/acme", templateVersion: "v3", sourcePath: "a/b/c", notes: UNICODE }],
  });

  // -- Assets, with a threaded reply -----------------------------------------
  await db.assetFolder.createMany({ data: [{ id: "af-1", clientId: "cl-acme", name: "Logos", color: "#112233" }] });
  await db.asset.createMany({
    data: [
      { id: "as-1", clientId: "cl-acme", title: UNICODE, description: QUOTES, status: "IN_REVIEW", dueDate: FAR, folderId: "af-1", createdById: "tm-member" },
      { id: "as-2", clientId: "cl-acme", title: "No folder" },
    ],
  });
  await db.assetVersion.createMany({
    data: [
      { id: "av-1", assetId: "as-1", versionNumber: 1, kind: "IMAGE", blobUrl: blobs.assetUrl, mimeType: "image/png", sizeBytes: 65536, uploadedById: "tm-member", uploadedAt: EPOCH },
      { id: "av-2", assetId: "as-1", versionNumber: 2, kind: "WEBSITE", externalUrl: "https://example.test/site", uploadedAt: FAR },
    ],
  });
  await db.assetReviewer.createMany({
    data: [
      { id: "ar-1", assetId: "as-1", teamMemberId: "tm-member" },
      { id: "ar-2", assetId: "as-1", guestEmail: "guest@external-roundtrip.example", guestName: "Gina Guest" },
      { id: "ar-3", assetId: "as-1", clientUserId: "cu-1" },
    ],
  });
  await db.assetDecision.createMany({ data: [{ id: "ad-1", versionId: "av-1", reviewerId: "ar-1", decision: "APPROVED_WITH_CHANGES", note: QUOTES }] });
  for (const comment of [
    { id: "ac-1", versionId: "av-1", reviewerId: "ar-1", body: QUOTES, pinX: 12.5, pinY: 33.333333333333336, annotation: { type: "rect", points: [[0, 0], [1, 1]] }, timecodeMs: 1234, page: 2 },
    { id: "ac-2", versionId: "av-1", reviewerId: "ar-2", body: "Reply \ud83d\ude42", parentId: "ac-1", resolvedAt: FAR },
    { id: "ac-3", versionId: "av-1", reviewerId: "ar-1", body: "Reply to the reply", parentId: "ac-2" },
  ] satisfies Prisma.AssetCommentCreateManyInput[]) {
    await db.assetComment.createMany({ data: [comment] });
  }
  await db.assetShareLink.createMany({
    data: [{ id: "asl-1", assetId: "as-1", token: "share-token-roundtrip", passwordHash: FAKE_HASH, expiresAt: FAR, failedPasswordAttempts: 2, lockedUntil: EPOCH, createdById: "tm-admin" }],
  });

  // -- Templates, campaigns, workflows -----------------------------------------
  await db.programTemplate.createMany({ data: [{ id: "pt-1", name: "Direct Mail Program", isActive: true }] });
  await db.stageTemplate.createMany({ data: [{ id: "stg-1", templateId: "pt-1", stage: "PLANNING", sequenceNumber: 1 }] });
  await db.taskTemplate.createMany({
    data: [{ id: "tt-1", stageTemplateId: "stg-1", title: "Kick off", roleTag: "ACCOUNT_MANAGER", sequenceNumber: 1, description: UNICODE, daysBeforeMailDate: -14 }],
  });
  await db.campaign.createMany({
    data: [
      {
        id: "camp-1",
        clientId: "cl-acme",
        sequenceNumber: 1,
        name: "Spring \"mailer\"",
        mailDate: FAR,
        creativeDueDate: EPOCH,
        approvalDueDate: t("2026-12-01T00:00:00.000Z"),
        printDueDate: t("2026-12-02T00:00:00.000Z"),
        currentStage: "REVIEW",
        quantity: 5000,
        geography: "Zip 90210",
        budgetCents: 1_500_000,
        offer: "10% off",
        cta: "Call now",
        stagesSnapshot: [{ stage: "PLANNING", done: true }, { stage: "REVIEW", done: false }],
        proofAssetId: "as-1",
      },
      { id: "camp-2", clientId: "cl-acme", sequenceNumber: 2 },
    ],
  });
  await db.taskStatusOption.createMany({
    data: [{ id: "ts-custom", label: "Custom \ud83c\udfaf", tone: "violet", sequenceNumber: 99, color: "#123456", isComplete: false }],
  });
  await db.priorityLevelOption.createMany({ data: [{ id: "pl-custom", label: "Whenever", color: "#00ff00", sequenceNumber: 99, autoApplyDaysBeforeDue: 3 }] });
  await db.privateProject.createMany({ data: [{ id: "pp-1", label: "My stuff", ownerId: "tm-member" }] });
  await db.workflowTemplateFolder.createMany({ data: [{ id: "wtf-1", name: "Onboarding", color: "#334455" }] });
  await db.workflowTemplate.createMany({ data: [{ id: "wt-1", name: "Client onboarding", description: UNICODE, isActive: true, folderId: "wtf-1" }] });
  await db.workflowStageTemplate.createMany({ data: [{ id: "wst-1", workflowTemplateId: "wt-1", name: "Intake", sequenceNumber: 1, description: "" }] });
  await db.workflowTaskTemplate.createMany({
    data: [{ id: "wtt-1", workflowStageTemplateId: "wst-1", sequenceNumber: 1, title: "Send form", description: QUOTES, defaultStatus: "ACTIVE", defaultStatusId: "ACTIVE" }],
  });
  await db.workflowTaskTemplateLink.createMany({ data: [{ id: "wttl-1", workflowTaskTemplateId: "wtt-1", url: "https://example.test/form", label: "Form" }] });
  await db.workflowTaskTemplateAssignee.createMany({ data: [{ id: "wtta-1", workflowTaskTemplateId: "wtt-1", teamMemberId: "tm-member" }] });
  await db.workflowFolder.createMany({ data: [{ id: "wf-1", clientId: "cl-acme", name: "Acme flows", color: "#778899" }] });
  await db.workflowInstance.createMany({
    data: [
      {
        id: "wi-1",
        name: "Acme onboarding",
        stagesSnapshot: [{ number: 1, name: "Intake", tasks: [{ title: "Send form" }] }],
        workflowTemplateId: "wt-1",
        clientId: "cl-acme",
        status: "ACTIVE",
        currentStageNumber: 1,
        folderId: "wf-1",
        createdById: "tm-admin",
        completedAt: FAR,
      },
    ],
  });

  // -- Tasks and what hangs off them -------------------------------------------
  await db.task.createMany({
    data: [
      {
        id: "t-1",
        title: UNICODE,
        description: QUOTES,
        assigneeId: "tm-member",
        clientId: "cl-acme",
        occurrence: "PROJECT",
        status: "IN_PROGRESS",
        statusId: "IN_PROGRESS",
        priorityLevelId: "HIGH",
        deadline: FAR,
        campaignId: "camp-1",
        campaignStage: "REVIEW",
        templateTaskId: "tt-1",
        workflowInstanceId: "wi-1",
        workflowStageNumber: 1,
        workflowTaskTemplateId: "wtt-1",
        workflowTaskOrder: 1,
        kind: "DIRECT_MAIL",
        createdById: "tm-admin",
        createdAt: t("2026-02-03T04:05:06.007Z"),
        updatedAt: t("2026-11-30T23:59:59.999Z"),
      },
      {
        id: "t-2",
        title: "Private thing",
        description: "",
        occurrence: "RECURRING_CUSTOM",
        customRecurrenceInterval: 3,
        customRecurrenceUnit: "WEEK",
        statusId: "ts-custom",
        priorityLevelId: "pl-custom",
        deadline: EPOCH,
        isPrivate: true,
        privateProjectId: "pp-1",
        createdById: "tm-member",
        createdAt: EPOCH,
        updatedAt: FAR,
      },
      { id: "t-3", title: "Minimal" },
    ] satisfies Prisma.TaskCreateManyInput[],
  });
  await db.taskSubtask.createMany({
    data: [
      { id: "ts-1", taskId: "t-1", title: "First \u2705", sequenceNumber: 1, completed: true },
      { id: "ts-2", taskId: "t-1", title: "Second", sequenceNumber: 2 },
    ],
  });
  await db.taskAssignee.createMany({
    data: [
      { id: "ta-1", taskId: "t-1", teamMemberId: "tm-member" },
      { id: "ta-2", taskId: "t-1", teamMemberId: "tm-admin", createdAt: EPOCH },
    ],
  });
  await db.comment.createMany({
    data: [
      { id: "com-1", taskId: "t-1", body: QUOTES, authorId: "tm-member", createdAt: FAR },
      { id: "com-2", taskId: "t-1", body: "" },
      // Text that is exactly a timestamp is still text: a restore must not turn it into a date.
      { id: "com-3", taskId: "t-1", body: "2026-12-03T10:00:00.000Z" },
    ],
  });
  await db.taskLink.createMany({ data: [{ id: "tl-1", taskId: "t-1", url: "https://example.test/t?x=1&y=2", label: "Brief" }] });
  await db.activityLog.createMany({
    data: [
      {
        id: "act-1",
        entityType: "Task",
        entityId: "t-1",
        entityLabel: UNICODE,
        action: "UPDATED",
        description: QUOTES,
        actorId: "tm-admin",
        actorName: "Ada Admin",
        clientId: "cl-acme",
        details: { changes: [{ field: "status", from: "ACTIVE", to: "IN_PROGRESS" }], nested: { deep: [1, 2.5, { x: null, y: true }] }, empty: {}, none: [] },
        createdAt: EPOCH,
      },
      { id: "act-2", entityType: "Client", entityId: "cl-acme", entityLabel: "Acme", action: "CREATED", description: "Created" },
    ],
  });
  await db.notification.createMany({
    data: [
      {
        id: "not-1",
        recipientId: "tm-member",
        type: "MENTIONED",
        entityType: "Task",
        entityId: "t-1",
        entityLabel: UNICODE,
        message: QUOTES,
        linkPath: "/tasks/t-1",
        readAt: FAR,
        digestedAt: EPOCH,
      },
      { id: "not-2", recipientId: "tm-member", type: "ASSIGNED", entityType: "Task", entityId: "t-2", entityLabel: "Private thing", message: "You were assigned" },
    ],
  });

  // -- Archives, AI chat, EOS -----------------------------------------------------
  await db.archivedTask.createMany({
    data: [
      {
        id: "arc-t-1",
        originalTaskId: "gone-task-1",
        title: UNICODE,
        description: QUOTES,
        occurrence: "NON_RECURRING",
        status: "COMPLETE",
        taskCreatedAt: EPOCH,
        taskUpdatedAt: FAR,
        assigneeId: "tm-member",
        assigneeName: MEMBER_NAME,
        assignees: [{ id: "tm-member", name: MEMBER_NAME }],
        clientId: "cl-acme",
        clientName: "Acme",
        statusLabel: "Complete",
        deadline: FAR,
        deletedById: "tm-admin",
        comments: [{ body: QUOTES, at: "2026-05-05T05:05:05.005Z" }],
        links: [],
        subtasks: [{ title: "x", completed: false }],
      },
      { id: "arc-t-2", originalTaskId: "gone-task-2", title: "Bare", occurrence: "PROJECT", status: "ACTIVE", taskCreatedAt: t("2026-01-01T00:00:00.000Z"), taskUpdatedAt: t("2026-01-02T00:00:00.000Z") },
    ],
  });
  await db.archivedCampaign.createMany({
    data: [
      {
        id: "arc-c-1",
        originalCampaignId: "gone-camp-1",
        sequenceNumber: 9,
        currentStage: "MAILED",
        campaignCreatedAt: EPOCH,
        campaignUpdatedAt: FAR,
        clientId: "cl-acme",
        clientName: "Acme",
        name: "Old mailer",
        mailDate: FAR,
        quantity: 100,
        stagesSnapshot: [{ stage: "MAILED" }],
        deletedById: "tm-admin",
      },
    ],
  });
  await db.archivedWorkflowInstance.createMany({
    data: [
      {
        id: "arc-w-1",
        originalInstanceId: "gone-wi-1",
        name: "Old flow",
        status: "CANCELLED",
        stagesSnapshot: [{ number: 1 }],
        currentStageNumber: 1,
        instanceCreatedAt: EPOCH,
        instanceUpdatedAt: FAR,
        archivedTaskCount: 4,
        instanceCompletedAt: FAR,
        deletedById: "tm-admin",
      },
    ],
  });
  await db.archivedClientNote.createMany({
    data: [{ id: "arc-n-1", originalNoteId: "gone-note-1", body: QUOTES, noteCreatedAt: EPOCH, noteUpdatedAt: FAR, clientId: "cl-acme", clientName: "Acme", authorName: "Ada", deletedById: "tm-admin" }],
  });
  await db.archivedMeetingNote.createMany({
    data: [
      {
        id: "arc-m-1",
        originalNoteId: "gone-meeting-1",
        title: "Old call",
        meetingDate: EPOCH,
        transcript: UNICODE,
        source: "MANUAL",
        noteCreatedAt: EPOCH,
        noteUpdatedAt: FAR,
        clientId: "cl-acme",
        summary: "",
        deletedById: "tm-admin",
      },
    ],
  });
  await db.aiConversation.createMany({ data: [{ id: "aic-1", teamMemberId: "tm-member", title: UNICODE, viktorThreadId: "thread-1" }] });
  await db.aiMessage.createMany({
    data: [
      { id: "aim-1", conversationId: "aic-1", role: "user", body: QUOTES, attachmentsJson: [{ name: "a.png", size: 1 }] },
      { id: "aim-2", conversationId: "aic-1", role: "assistant", body: "Done \u2728" },
    ],
  });
  await db.issue.createMany({
    data: [
      { id: "iss-1", title: "Printer \"jam\"", description: UNICODE, kind: "PROBLEM", status: "OPEN", topRank: 1, clientId: "cl-acme", raisedById: "tm-member", convertedTaskId: "t-1", rockId: "rock-1" },
      { id: "iss-2", title: "Solved", status: "SOLVED", solvedAt: FAR, archivedAt: EPOCH },
    ],
  });
  await db.issueRecommendation.createMany({ data: [{ id: "ir-1", issueId: "iss-1", body: QUOTES, authorId: "tm-admin", isDecision: true }] });
  await db.rock.createMany({
    data: [{ id: "rock-1", title: "Ship backups", quarter: "2026-Q4", dueDate: FAR, doneDefinition: UNICODE, isCompany: true, status: "ON_TRACK", statusUpdatedAt: EPOCH, ownerId: "tm-admin", createdById: "tm-admin" }],
  });
  await db.teamMemberCalendarConnection.createMany({
    data: [{ id: "tmc-1", teamMemberId: "tm-member", encryptedAccessToken: "enc:v1:CAL-ACCESS", encryptedRefreshToken: "enc:v1:CAL-REFRESH", accessTokenExpiresAt: FAR, googleEmail: MEMBER_EMAIL, lastSyncError: "" }],
  });
  await db.teamMemberBusyBlock.createMany({ data: [{ id: "tmb-1", teamMemberId: "tm-member", startTime: t("2026-12-03T14:00:00.000Z"), endTime: t("2026-12-03T15:00:00.000Z") }] });
  await db.teamMemberGmailConnection.createMany({
    data: [{ id: "tmg-1", teamMemberId: "tm-admin", encryptedAccessToken: "enc:v1:GM-ACCESS", encryptedRefreshToken: "enc:v1:GM-REFRESH", accessTokenExpiresAt: FAR, scopes: "gmail.readonly gmail.metadata", googleEmail: ADMIN_EMAIL }],
  });

  // -- Sales -------------------------------------------------------------------------
  await db.salesPipeline.createMany({ data: [{ id: "spl-1", key: "roundtrip-sales", name: "Round trip sales", kind: "SALES", position: 100 }] });
  await db.salesStage.createMany({
    data: [
      { id: "sst-1", pipelineId: "spl-1", key: "rt-new", name: "New", position: 1, probability: 10, rottingDays: 7 },
      { id: "sst-2", pipelineId: "spl-1", key: "rt-won", name: "Won", position: 2, probability: 100, isWon: true, requiresValue: true },
      { id: "sst-3", pipelineId: "spl-1", key: "rt-lost", name: "Lost", position: 3, probability: 0, isLost: true, isNoShow: true, archivedAt: FAR },
    ],
  });
  await db.salesOrganization.createMany({
    data: [{ id: "so-1", name: `${UNICODE} GmbH`, ownerId: "tm-sales", address: "Hauptstra\u00dfe 1\n10115 Berlin", website: "https://org.example.test", phone: PHONE, zip: "10115", nameKey: "cafe uber", pipedriveId: 1001 }],
  });
  await db.salesPerson.createMany({
    data: [
      {
        id: "sp-1",
        name: MEMBER_NAME,
        ownerId: "tm-sales",
        organizationId: "so-1",
        email: "prospect.person@roundtrip-secret.example",
        phone: PHONE,
        role: "CEO",
        emailKey: "prospect.person@roundtrip-secret.example",
        phoneKey: "5550107788",
        nameKey: "zoe muller",
        pipedriveId: 2001,
        ghlContactId: "ghl-c-1",
      },
    ],
  });
  await db.salesDeal.createMany({
    data: [
      {
        id: "sd-1",
        title: `Deal ${UNICODE}`,
        pipelineId: "spl-1",
        stageId: "sst-2",
        ownerId: "tm-sales",
        stageEnteredAt: EPOCH,
        personId: "sp-1",
        organizationId: "so-1",
        valueCents: 2_000_000_000,
        mrrCents: 12345,
        status: "WON",
        source: "ads",
        wonAt: FAR,
        expectedCloseDate: FAR,
        pipedriveId: 3001,
        ghlOpportunityId: "ghl-opp-1",
        ghlContactId: "ghl-c-1",
      },
      {
        id: "sd-2",
        title: "Lost one",
        pipelineId: "spl-1",
        stageId: "sst-3",
        ownerId: "tm-sales",
        stageEnteredAt: t("2026-03-03T03:03:03.003Z"),
        status: "LOST",
        lostReason: "Price",
        lostComment: QUOTES,
        lostAt: t("2026-03-04T00:00:00.000Z"),
        archivedAt: FAR,
      },
    ] satisfies Prisma.SalesDealCreateManyInput[],
  });
  await db.salesLead.createMany({
    data: [
      { id: "sl-1", title: "Converted lead", ownerId: "tm-sales", source: "web", personId: "sp-1", organizationId: "so-1", status: "CONVERTED", convertedDealId: "sd-1", ghlContactId: "ghl-c-1", pipedriveId: "L-1" },
      { id: "sl-2", title: "Open lead", ownerId: "tm-sales", source: "" },
    ],
  });
  await db.salesActivity.createMany({
    data: [
      { id: "sac-1", type: "CALL", subject: "Call \ud83d\udcde", dueAt: FAR, ownerId: "tm-sales", createdBy: "tm-sales", hasTime: true, doneAt: EPOCH, dealId: "sd-1", personId: "sp-1", note: QUOTES, pipedriveId: 4001, ghlAppointmentId: "apt-1", ghlTaskId: "gtask-1" },
      { id: "sac-2", type: "MEETING", subject: "Meet", dueAt: t("2026-12-24T10:00:00.000Z"), ownerId: "tm-sales", createdBy: "system", leadId: "sl-2" },
    ],
  });
  await db.salesNote.createMany({
    data: [
      { id: "sn-1", body: SALES_NOTE, authorId: "tm-sales", dealId: "sd-1", pinned: true, pipedriveId: 5001, ghlNoteId: "gnote-1" },
      { id: "sn-2", body: UNICODE, authorId: "tm-sales", leadId: "sl-2", personId: "sp-1", organizationId: "so-1" },
    ],
  });
  await db.salesFile.createMany({
    data: [
      { id: "sf-1", name: "contract.pdf", blobPathname: blobs.paths.big, contentType: "application/pdf", sizeBytes: big.bytes.length, sha256: big.sha256, uploadedById: "tm-sales", finalConfirmedAt: FAR, dealId: "sd-1", stageName: "Won", pipedriveId: 6001 },
      { id: "sf-2", name: "empty.txt", blobPathname: blobs.paths.empty, contentType: "text/plain", sizeBytes: 0, sha256: empty.sha256, uploadedById: "tm-sales", finalConfirmedAt: EPOCH, personId: "sp-1", organizationId: "so-1" },
      { id: "sf-3", name: "one.bin", blobPathname: blobs.paths.one, contentType: "application/octet-stream", sizeBytes: 1, sha256: one.sha256, uploadedById: "tm-sales", finalConfirmedAt: FAR, leadId: "sl-2", orphan: true, sourceRef: "pipedrive:file:3" },
    ],
  });
  await db.salesCustomField.createMany({
    data: [
      { id: "scf-1", key: "rt_budget", label: "Budget", entity: "DEAL", fieldType: "SELECT", options: ["A", "B \ud83d\ude80", 'C "q"'], pipelineKeys: ["roundtrip-sales"], position: 1 },
      { id: "scf-2", key: "rt_score", label: "Score", entity: "LEAD", fieldType: "NUMBER", options: [], pipelineKeys: [], position: 2, archivedAt: EPOCH },
    ],
  });
  await db.salesCustomFieldValue.createMany({
    data: [
      { id: "scv-1", fieldId: "scf-1", dealId: "sd-1", value: "B \ud83d\ude80" },
      { id: "scv-2", fieldId: "scf-2", leadId: "sl-1", value: "42" },
    ],
  });
  await db.salesHistoryEntry.createMany({
    data: [
      {
        id: "she-1",
        kind: "EMAIL",
        occurredAt: FAR,
        direction: "INBOUND",
        title: UNICODE,
        body: QUOTES,
        toNames: ["a@roundtrip.example", "B \"quoted\" <b@roundtrip.example>"],
        pipedriveId: "h-1",
        fromName: "Wile",
        fromEmail: "wile@acme-roundtrip.example",
        source: "pipedrive",
        personId: "sp-1",
        dealId: "sd-1",
        organizationId: "so-1",
      },
      { id: "she-2", kind: "CALL", occurredAt: EPOCH, direction: "OUTBOUND", title: "Call", body: "", toNames: [], pipedriveId: "h-2", leadId: "sl-1" },
    ],
  });
  await db.salesTimelinePin.createMany({ data: [{ id: "stp-1", userId: "tm-sales", targetKind: "deal", targetId: "sd-1", eventKind: "note", eventId: "sn-1" }] });
  await db.salesAuditLog.createMany({
    data: [
      { id: "sal-1", at: EPOCH, actorType: "USER", actorId: "tm-sales", entityType: "SalesDeal", entityId: "sd-1", action: "create", after: { title: "Deal", valueCents: 1 }, requestId: "req-1", ipAddress: "203.0.113.7", userAgent: "Mozilla/5.0 (\u2728)" },
      { id: "sal-2", at: t("2026-04-05T06:07:08.009Z"), actorType: "BOT", botTokenId: "bt-1", entityType: "SalesDeal", entityId: "sd-1", action: "update", before: { valueCents: 1 }, after: { valueCents: 2, at: "2026-04-05T06:07:08Z" } },
      { id: "sal-3", at: FAR, actorType: "SYSTEM", entityType: "SalesLead", entityId: "sl-1", action: "convert" },
      { id: "sal-4", at: FAR, actorType: "WEBHOOK", entityType: "SalesDeal", entityId: "sd-1", action: "ghl-sync", before: { a: [1, 2, { b: null }] } },
    ],
  });
  await db.botToken.createMany({
    data: [
      {
        id: "bt-1",
        name: "Muse \ud83e\udd16",
        actingForId: "tm-sales",
        scopes: ["deals:read", "deals:write"],
        pipelineKeys: ["roundtrip-sales"],
        tokenHash: "hash-roundtrip-1",
        tokenLast4: "abcd",
        createdById: "tm-admin",
        enabled: true,
        ownDealsOnly: true,
        lastUsedAt: FAR,
        rotatedAt: EPOCH,
        expiresAt: FAR,
        lastUsedIp: "203.0.113.7",
        knownIps: ["203.0.113.7", "2001:db8::1"],
        expiryWarnedAt: EPOCH,
      },
      { id: "bt-2", name: "Plain bot", actingForId: "tm-admin", scopes: [], pipelineKeys: [], tokenHash: "hash-roundtrip-2", tokenLast4: "wxyz", createdById: "tm-admin", enabled: true, allPipelines: true },
    ] satisfies Prisma.BotTokenCreateManyInput[],
  });
  await db.salesSettings.upsert({
    where: { id: "singleton" },
    create: { id: "singleton", leadAssignMode: "SINGLE", roundRobinMemberIds: ["tm-sales", "tm-member"], singleAssigneeId: "tm-sales", rrCursor: 3, hotAutoDropDays: 45, hotVisibility: "everyone", hotMondayDigest: true, updatedAt: FAR },
    update: { leadAssignMode: "SINGLE", roundRobinMemberIds: ["tm-sales", "tm-member"], singleAssigneeId: "tm-sales", rrCursor: 3, hotAutoDropDays: 45, hotVisibility: "everyone", hotMondayDigest: true, updatedAt: FAR },
  });
  await db.hotListEntry.createMany({
    data: [
      { id: "hle-1", userId: "tm-sales", leadId: "sl-2", rank: 1, pinnedForWeekAt: FAR, note: UNICODE },
      { id: "hle-2", userId: "tm-sales", dealId: "sd-2", rank: 2, droppedAt: EPOCH },
    ],
  });
  await db.ghlSyncOutbox.createMany({
    data: [
      {
        id: "gso-1",
        kind: "deal.upsert",
        entityType: "SalesDeal",
        entityId: "sd-1",
        auditLogId: "sal-1",
        payload: { id: "sd-1", amount: 20000000.5, tags: ["a", "b"] },
        idempotencyKey: "idem-1",
        status: "failed",
        attempts: 3,
        nextAttemptAt: FAR,
        lastError: 'boom "quoted"\nsecond line',
        lastAttemptAt: EPOCH,
        ghlRequest: { method: "PUT", body: { name: UNICODE } },
        ghlResponse: { status: 500 },
      },
      { id: "gso-2", kind: "note.create", entityType: "SalesNote", entityId: "sn-1", payload: {}, idempotencyKey: "idem-2" },
    ],
  });
  const ghlConfig = {
    locationId: "loc-123",
    pipelineMap: { "roundtrip-sales": "ghl-pipe-1" },
    stageMap: { "rt-new": "ghl-stage-1", "rt-won": "ghl-stage-2" },
    lostReasonMap: {},
    customFieldMap: { rt_budget: "ghl-field-1" },
    tagForArchived: "sales-archived",
    pausedAt: FAR,
    updatedAt: EPOCH,
  };
  await db.ghlSyncConfig.upsert({ where: { id: "singleton" }, create: { id: "singleton", ...ghlConfig }, update: ghlConfig });

  return {
    secretNeedles: [
      ADMIN_EMAIL,
      MEMBER_EMAIL,
      MEMBER_NAME,
      ACCESS_TOKEN,
      TRANSCRIPT_SENTINEL,
      PHONE,
      SALES_NOTE,
      "prospect.person@roundtrip-secret.example",
      "enc:v1:ROUNDTRIP-FAKE-CIPHERTEXT",
    ],
    unseededTables: [],
  };
}
