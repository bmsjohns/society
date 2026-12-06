import "server-only";
import type postgres from "postgres";
import { HttpError } from "./auth";

type Tx = postgres.TransactionSql;

export type CardGiven = {
  token: string; cardNumber: number | null; memberNumber: number; firstName: string; replaced: number;
  /** The spare's Airtable placeholder ("Unassigned card 07"), if the card code is one. */
  placeholderRecordId: string | null;
  /** True when the placeholder now *is* the member's Airtable record (they had none before). */
  placeholderBecameMember: boolean;
};

const isRecordId = (t: string) => /^rec[A-Za-z0-9]{14}$/.test(t);

/**
 * Give a spare printed card to a member. Their other cards stop working, they take the member number
 * printed on the card, and if they have no Airtable record yet the spare's placeholder becomes theirs.
 */
export async function giveCard(tx: Tx, token: string, memberId: string): Promise<CardGiven> {
  const [card] = await tx`select token, member_id, revoked_at, card_number, label from member_tokens where token = ${token} for update`;
  if (!card || card.revoked_at) throw new HttpError(404, "Card not found");
  if (card.member_id) throw new HttpError(409, "This card already belongs to a member");
  const [m] = await tx`select id, first_name, full_name, member_number, airtable_record_id from members where id = ${memberId} for update`;
  if (!m) throw new HttpError(404, "Member not found");

  const replaced = await tx`update member_tokens set revoked_at = now(), revoked_reason = ${`Replaced by ${card.label ?? "spare card"}`}
    where member_id = ${memberId} and kind = 'card' and revoked_at is null returning token`;
  await tx`update member_tokens set member_id = ${memberId}, label = ${m.full_name} where token = ${token}`;

  let memberNumber: number = m.member_number;
  if (card.card_number && card.card_number !== m.member_number) {
    const [taken] = await tx`select 1 from members where member_number = ${card.card_number}`;
    if (!taken) {
      await tx`update members set member_number = ${card.card_number} where id = ${memberId}`;
      memberNumber = card.card_number;
    }
  }
  const placeholderRecordId = isRecordId(token) ? token : null;
  const placeholderBecameMember = !!placeholderRecordId && !m.airtable_record_id;
  if (placeholderBecameMember) {
    await tx`update members set airtable_record_id = ${placeholderRecordId} where id = ${memberId}`;
  }
  return {
    token, cardNumber: card.card_number, memberNumber, firstName: m.first_name, replaced: replaced.length,
    placeholderRecordId, placeholderBecameMember,
  };
}

/** The lowest-numbered spare card nobody has, locked for this transaction. Null when they've run out. */
export async function nextSpare(tx: Tx): Promise<string | null> {
  const [row] = await tx`select token from member_tokens
    where member_id is null and revoked_at is null and kind = 'card'
    order by card_number nulls last, token limit 1 for update skip locked`;
  return row?.token ?? null;
}

export async function sparesLeft(sql: postgres.Sql): Promise<number> {
  const [r] = await sql`select count(*)::int as n from member_tokens where member_id is null and revoked_at is null and kind = 'card'`;
  return r.n;
}
