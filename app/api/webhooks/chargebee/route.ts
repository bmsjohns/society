import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { mirrorMember } from "@/lib/airtable-mirror";
import { giveCard, nextSpare, sparesLeft } from "@/lib/cards";
import { CbEvent, MemberPatch, patchFromEvent } from "@/lib/chargebee";
import { db } from "@/lib/db";
import { fmtDayMonth } from "@/lib/time";

// Chargebee → Settings → Webhooks: URL https://scan.prologuebooks.co.uk/api/webhooks/chargebee with Basic auth
// set to CHARGEBEE_WEBHOOK_USER / CHARGEBEE_WEBHOOK_PASSWORD. This is the only route members come in by:
// the scan app is the master copy and mirrors every change to Airtable (lib/airtable-mirror.ts).
// A new member is given the lowest-numbered spare printed card straight away.

const list = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

function authorised(req: Request) {
  const user = process.env.CHARGEBEE_WEBHOOK_USER;
  const pass = process.env.CHARGEBEE_WEBHOOK_PASSWORD;
  if (!user || !pass) return false;
  const expected = Buffer.from(`Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`);
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const COLS: (keyof MemberPatch)[] = [
  "first_name", "last_name", "email", "phone", "chargebee_subscription_id", "chargebee_plan", "tier", "billing",
  "subscription_status", "next_renewal", "cancelled_at", "payment_failed_at", "grace_until",
];

export async function POST(req: Request) {
  if (!authorised(req)) return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  const event = (await req.json()) as CbEvent;
  const patch = patchFromEvent(event, {
    now: new Date(),
    graceDays: Number(process.env.GRACE_DAYS ?? 14),
    foundingPlanIds: list(process.env.CHARGEBEE_FOUNDING_PLAN_IDS),
    societyPlanIds: list(process.env.CHARGEBEE_SOCIETY_PLAN_IDS),
  });
  if (!patch) return NextResponse.json({ ignored: true });

  const sql = db();
  const set = Object.fromEntries(COLS.filter((c) => patch[c] !== undefined).map((c) => [c, patch[c]]));
  if (set.email) set.email = String(set.email).trim().toLowerCase();

  // Emails are unique in the app, but Chargebee lets two people share one (e.g. a couple).
  // If someone else already has it, keep it on them and leave this member's email alone.
  const dropSharedEmail = async (selfId: string | null) => {
    if (!set.email) return;
    const [other] = await sql`select id from members where lower(email) = ${set.email}
      and (${selfId}::uuid is null or id <> ${selfId}::uuid) and chargebee_customer_id is distinct from ${patch.chargebee_customer_id} limit 1`;
    if (other) delete set.email;
  };

  // 1. Known Chargebee customer: update.
  const [existing] = await sql`select id from members where chargebee_customer_id = ${patch.chargebee_customer_id}`;
  if (existing) {
    await dropSharedEmail(existing.id);
    if (Object.keys(set).length) await sql`update members set ${sql(set as never)} where id = ${existing.id}`;
    await mirrorMember(existing.id);
    return NextResponse.json({ updated: existing.id });
  }
  // Only a subscription event creates a member (a bare customer_created may never subscribe).
  if (!event.content.subscription) return NextResponse.json({ ignored: true });

  // 2. Someone added by hand before Chargebee knew them (same email, no Chargebee ID): link, don't duplicate.
  if (set.email) {
    const [manual] = await sql`select id from members where lower(email) = ${set.email} and chargebee_customer_id is null limit 1`;
    if (manual) {
      await sql`update members set ${sql({ ...set, chargebee_customer_id: patch.chargebee_customer_id } as never)} where id = ${manual.id}`;
      await mirrorMember(manual.id);
      return NextResponse.json({ linked: manual.id });
    }
  }

  // 3. New member: create them and give them the next spare card in one go.
  await dropSharedEmail(null);
  const row = { ...set, chargebee_customer_id: patch.chargebee_customer_id, join_date: patch.join_date ?? null };
  const result = await sql.begin(async (tx) => {
    const [created] = await tx`insert into members ${tx(row as never)}
      on conflict (chargebee_customer_id) do nothing returning id`;
    if (!created) return null; // another event for the same customer got there first
    const spare = await nextSpare(tx);
    const card = spare ? await giveCard(tx, spare, created.id) : null;
    return { id: created.id as string, card };
  });
  if (!result) return NextResponse.json({ created: null });

  const today = fmtDayMonth(new Date());
  const notes = result.card
    ? `Joined ${today}. Card ${result.card.cardNumber} given automatically: hand out printed card ${result.card.cardNumber}.`
    : `Joined ${today}. No spare cards were left, so no card yet. Order more cards.`;
  const left = await sparesLeft(sql);
  if (left < 5) console.warn(`[cards] only ${left} spare cards left`);
  await mirrorMember(result.id, { notes }, sql, { joined: today, cardNumber: result.card?.cardNumber ?? null, sparesLeft: left });
  return NextResponse.json({ created: result.id, card: result.card?.cardNumber ?? null, sparesLeft: left });
}
