import "dotenv/config";
import { prisma } from "@/lib/prisma";

// Read-only. Counts how many deals store each answer to "How would you like to
// start?", and says which answers the delivery_fields migration renames. Run it
// before deploying to see what the rename touches. It changes nothing and prints
// no connection details. Run with: npx tsx scripts/report-start-values.ts
const FIELD_KEY = "how-would-you-like-to-start";
const RENAMES: Record<string, string> = {
  "Full program": "Build My Annual Plan",
  "90-day trial": "Start My 90-Day Trial",
};

async function main() {
  const field = await prisma.salesCustomField.findUnique({
    where: { key: FIELD_KEY },
    select: { id: true, options: true },
  });
  if (!field) {
    console.log(`No "${FIELD_KEY}" field exists yet, so there is nothing to rename.`);
    return;
  }
  console.log(`Options now: ${field.options.join(" | ")}`);

  const groups = await prisma.salesCustomFieldValue.groupBy({
    by: ["value"],
    where: { fieldId: field.id, dealId: { not: null } },
    _count: { _all: true },
  });
  if (groups.length === 0) {
    console.log("No deal has an answer stored. The migration renames nothing.");
    return;
  }

  let renamed = 0;
  for (const group of groups.sort((a, b) => b._count._all - a._count._all)) {
    const to = RENAMES[group.value];
    if (to) renamed += group._count._all;
    console.log(`${String(group._count._all).padStart(5)}  ${group.value}${to ? `  -> will become "${to}"` : ""}`);
  }
  console.log(`The migration renames ${renamed} stored answer(s). Other answers stay as they are.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
