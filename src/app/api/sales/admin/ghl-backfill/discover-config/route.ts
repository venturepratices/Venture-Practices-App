import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAdmin, toErrorResponse } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { fetchGhlPipelines, ghlConfigured, ghlErrorResponse, NOT_CONFIGURED } from "@/lib/sales/ghl-admin";
import { failResponse, readJson } from "@/lib/sales/http";
import { saveSyncConfig } from "@/lib/sales/sync-health";

export const maxDuration = 60;

const bodySchema = z.strictObject({ confirm: z.boolean().optional() });

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * Admin: read HighLevel's pipelines and match them to ours by name. Without
 * `confirm` it only returns the proposed pipeline and stage maps; with
 * `confirm: true` it saves them. Names that do not match are listed, not guessed.
 */
export async function POST(request: Request) {
  try {
    await requireAdmin();
    const body = await readJson(request, bodySchema);
    if (!body.ok) return failResponse(body);
    if (!ghlConfigured()) return NextResponse.json({ error: NOT_CONFIGURED }, { status: 503 });

    const [ghlPipelines, ours] = await Promise.all([
      fetchGhlPipelines(),
      prisma.salesPipeline.findMany({
        where: { archivedAt: null },
        orderBy: { position: "asc" },
        select: { key: true, name: true, stages: { where: { archivedAt: null }, select: { key: true, name: true } } },
      }),
    ]);

    const pipelineMap: Record<string, { ghlPipelineId: string }> = {};
    const stageMap: Record<string, { ghlStageId: string }> = {};
    const unmatchedPipelines: string[] = [];
    const unmatchedStages: string[] = [];
    const preview: { pipeline: string; ghlPipeline: string; stages: { name: string; matched: boolean }[] }[] = [];

    for (const pipeline of ours) {
      const match = ghlPipelines.find((g) => norm(g.name) === norm(pipeline.name));
      if (!match) {
        unmatchedPipelines.push(pipeline.name);
        continue;
      }
      pipelineMap[pipeline.key] = { ghlPipelineId: match.id };
      const stages = pipeline.stages.map((stage) => {
        const ghlStage = match.stages.find((s) => norm(s.name) === norm(stage.name));
        if (ghlStage) stageMap[`${pipeline.key}:${stage.key}`] = { ghlStageId: ghlStage.id };
        else unmatchedStages.push(`${pipeline.name} / ${stage.name}`);
        return { name: stage.name, matched: Boolean(ghlStage) };
      });
      preview.push({ pipeline: pipeline.name, ghlPipeline: match.name, stages });
    }

    const saved = body.data.confirm === true;
    if (saved) await saveSyncConfig({ pipelineMap, stageMap });

    return NextResponse.json({ ok: true, saved, preview, unmatchedPipelines, unmatchedStages });
  } catch (error) {
    const ghl = ghlErrorResponse(error);
    if (ghl) return NextResponse.json({ error: ghl.error }, { status: ghl.status });
    return toErrorResponse(error);
  }
}
