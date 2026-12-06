import "server-only";
import type postgres from "postgres";
import { db } from "./db";

// The scan app is the master copy of Society members. Every change is mirrored into the
// Prologue Society Airtable base (desk interface, letters, benefit ticks) through a Make
// webhook, "Prologue Society – scan app → Airtable members", which uses Make's Airtable
// connection so no Airtable key lives here. Make answers with the Airtable record ID.
//
// Env: MAKE_AIRTABLE_HOOK_URL, MAKE_AIRTABLE_SECRET (must match the filter in the scenario).

const STATUS: Record<string, string> = {
  active: "Active", in_trial: "In trial", non_renewing: "Non renewing", paused: "Paused", cancelled: "Cancelled",
};

export type AirtableFields = {
  fullName?: string; firstName?: string; lastName?: string; email?: string | null; phone?: string | null;
  tier?: string; billing?: string | null; status?: string | null; joinDate?: string | null; nextRenewal?: string | null;
  chargebeeCustomerId?: string | null; chargebeeSubscriptionId?: string | null; chargebeePlan?: string | null;
  notes?: string;
};

type MemberRow = {
  id: string; first_name: string; last_name: string; full_name: string | null; email: string | null; phone: string | null;
  tier: string; billing: string | null; subscription_status: string | null; join_date: string | null; next_renewal: string | null;
  chargebee_customer_id: string | null; chargebee_subscription_id: string | null; chargebee_plan: string | null;
  airtable_record_id: string | null;
};

export function fieldsFor(m: MemberRow): AirtableFields {
  return {
    fullName: m.full_name ?? `${m.first_name} ${m.last_name}`.trim(),
    firstName: m.first_name, lastName: m.last_name, email: m.email, phone: m.phone,
    tier: m.tier, billing: m.billing,
    status: m.subscription_status ? STATUS[m.subscription_status] ?? m.subscription_status : null,
    joinDate: m.join_date, nextRenewal: m.next_renewal,
    chargebeeCustomerId: m.chargebee_customer_id, chargebeeSubscriptionId: m.chargebee_subscription_id,
    chargebeePlan: m.chargebee_plan,
  };
}

/** Set only when someone has just joined: Make then emails the team (ben@, chloe@, ellie@). */
export type NewMemberNotice = { joined: string; cardNumber: number | null; sparesLeft: number };

/** Send one record to Make. Returns the Airtable record ID, or null if the mirror isn't configured or failed. */
export async function sendToAirtable(recordId: string | null, fields: AirtableFields, newMember?: NewMemberNotice): Promise<string | null> {
  const url = process.env.MAKE_AIRTABLE_HOOK_URL;
  const secret = process.env.MAKE_AIRTABLE_SECRET;
  if (!url || !secret) return null;
  // Make reads missing keys as "leave alone"; drop nulls so we never send the string "null".
  const clean = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null && v !== undefined && v !== ""));
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret, recordId: recordId ?? undefined, fields: clean, newMember }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 200)}`);
    const id = (() => { try { return JSON.parse(text).id as string; } catch { return null; } })();
    return id && /^rec[A-Za-z0-9]{14}$/.test(id) ? id : recordId;
  } catch (e) {
    console.error("[airtable-mirror] failed", recordId, (e as Error).message);
    return null;
  }
}

/** Mirror a member's current details to Airtable, remembering the record ID the first time. */
export async function mirrorMember(
  memberId: string, extra: Pick<AirtableFields, "notes"> = {}, sql: postgres.Sql = db(), newMember?: NewMemberNotice,
) {
  const [m] = await sql<MemberRow[]>`
    select id, first_name, last_name, full_name, email, phone, tier, billing, subscription_status, join_date, next_renewal,
      chargebee_customer_id, chargebee_subscription_id, chargebee_plan, airtable_record_id
    from members where id = ${memberId}`;
  if (!m) return null;
  // Nothing to match a brand new Airtable row on without a Chargebee ID; skip rather than duplicate.
  if (!m.airtable_record_id && !m.chargebee_customer_id) return null;
  const id = await sendToAirtable(m.airtable_record_id, { ...fieldsFor(m), ...extra }, newMember);
  if (id && id !== m.airtable_record_id) {
    // Guarded: if that Airtable row is already linked to someone else, keep going and say so.
    await sql`update members set airtable_record_id = ${id} where id = ${memberId} and airtable_record_id is null
      and not exists (select 1 from members o where o.airtable_record_id = ${id})`.then((r) => {
      if (!r.count) console.error("[airtable-mirror] record already linked to another member", id, memberId);
    });
  }
  return id;
}
