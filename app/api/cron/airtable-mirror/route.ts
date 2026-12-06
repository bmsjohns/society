import { NextResponse } from "next/server";
import { mirrorMember } from "@/lib/airtable-mirror";
import { db } from "@/lib/db";

export const maxDuration = 60;

/**
 * Daily safety net (vercel.json): re-sends to Airtable any member changed in the last day,
 * in case Make or Airtable was down when the change happened. Changes in the scan app always win.
 */
export async function GET(req: Request) {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  }
  const rows = await db()`select id from members where updated_at > now() - interval '26 hours' order by updated_at limit 40`;
  let ok = 0;
  for (const r of rows) if (await mirrorMember(r.id)) ok++;
  return NextResponse.json({ checked: rows.length, mirrored: ok });
}
