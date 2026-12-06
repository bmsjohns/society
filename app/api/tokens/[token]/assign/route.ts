import { NextResponse } from "next/server";
import { z } from "zod";
import { requireManager, route } from "@/lib/auth";
import { mirrorMember, sendToAirtable } from "@/lib/airtable-mirror";
import { giveCard } from "@/lib/cards";
import { db } from "@/lib/db";

const Body = z.object({ memberId: z.string().uuid() });

/**
 * Give a spare printed card to a member (a replacement for a lost card, or a member who joined
 * without one). Their other cards stop working, and they take the member number printed on the spare.
 * New members from Chargebee get the next spare automatically (see the Chargebee webhook).
 */
export const POST = route(async (req: Request, { params }: { params: Promise<{ token: string }> }) => {
  await requireManager();
  const { token } = await params;
  const { memberId } = Body.parse(await req.json());
  const given = await db().begin((tx) => giveCard(tx, token, memberId));

  if (given.placeholderBecameMember) {
    await mirrorMember(memberId, { notes: `Given spare card ${given.cardNumber ?? ""} in the scan app.`.replace("  ", " ") });
  } else if (given.placeholderRecordId) {
    // They already have an Airtable record: label the spare's placeholder so nobody hands it out again.
    const [m] = await db()`select full_name from members where id = ${memberId}`;
    await sendToAirtable(given.placeholderRecordId, {
      fullName: `Replacement card for ${m?.full_name ?? "a member"}`,
      notes: `Spare card ${given.cardNumber ?? ""} given to ${m?.full_name ?? "a member"} as a replacement. Their main record is the one with their name.`,
    });
  }
  return NextResponse.json({ firstName: given.firstName, memberNumber: given.memberNumber, replaced: given.replaced });
});
