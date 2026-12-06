// New member → next spare card → Airtable mirror, against a real Postgres: DATABASE_URL=... npm test
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const enabled = !!process.env.DATABASE_URL;

describe.skipIf(!enabled)("Chargebee webhook gives new members the next spare card", async () => {
  process.env.CHARGEBEE_WEBHOOK_USER = "cb";
  process.env.CHARGEBEE_WEBHOOK_PASSWORD = "pw";
  process.env.MAKE_AIRTABLE_HOOK_URL = "https://make.test/hook";
  process.env.MAKE_AIRTABLE_SECRET = "s3cret";
  const { db } = await import("@/lib/db");
  const { POST } = await import("@/app/api/webhooks/chargebee/route");
  const sql = db();
  const sent: { recordId?: string; fields: Record<string, string>; newMember?: { cardNumber: number | null; sparesLeft: number } }[] = [];
  let n = 0;
  const nextNewId = "recNEWAIRTABLE001";

  const auth = "Basic " + Buffer.from("cb:pw").toString("base64");
  const hook = (event: object) =>
    POST(new Request("http://x/api/webhooks/chargebee", { method: "POST", headers: { authorization: auth }, body: JSON.stringify(event) }));
  const subEvent = (cus: string, email: string, type = "subscription_created", status = "active") => ({
    id: `ev_${cus}_${type}`, event_type: type,
    content: {
      customer: { id: cus, first_name: "Test", last_name: cus, email },
      subscription: { id: `sub_${cus}`, customer_id: cus, status, billing_period_unit: "year", started_at: 1790000000,
        subscription_items: [{ item_price_id: "Prologue-Society---Founding-Membership-GBP-Yearly", item_type: "plan" }] },
    },
  });

  beforeAll(async () => {
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.secret).toBe("s3cret");
      sent.push(body);
      return new Response(JSON.stringify({ id: body.recordId ?? (body.fields.chargebeeCustomerId === "cus_t4" ? nextNewId : `recOTHERAIRTABL${String(++n).padStart(2, "0")}`) }), { status: 200 });
    });
    await sql`delete from member_tokens where token like 'recSPARE%'`;
    await sql`delete from members where chargebee_customer_id like 'cus_t%' or email like '%@cards.test'`;
    await sql`insert into member_tokens (token, member_id, label, card_number) values
      ('recSPARETEST00002', null, 'Spare card 02', 902), ('recSPARETEST00001', null, 'Spare card 01', 901)`;
  });
  beforeEach(() => { sent.length = 0; });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await sql`delete from member_tokens where token like 'recSPARE%'`;
    await sql`delete from members where chargebee_customer_id like 'cus_t%' or email like '%@cards.test'`;
    await sql.end();
  });

  it("creates the member on the lowest spare, takes its number, and turns the placeholder into their Airtable row", async () => {
    const res = await (await hook(subEvent("cus_t1", "One@Cards.test"))).json();
    expect(res.card).toBe(901);
    const [m] = await sql`select member_number, airtable_record_id, email from members where chargebee_customer_id = 'cus_t1'`;
    expect(m).toMatchObject({ member_number: 901, airtable_record_id: "recSPARETEST00001", email: "one@cards.test" });
    const [t] = await sql`select member_id, label from member_tokens where token = 'recSPARETEST00001'`;
    expect(t.member_id).not.toBeNull();
    expect(t.label).toBe("Test cus_t1");
    expect(sent).toHaveLength(1);
    expect(sent[0].recordId).toBe("recSPARETEST00001");
    expect(sent[0].fields).toMatchObject({ fullName: "Test cus_t1", status: "Active", tier: "Founding", billing: "Annual", chargebeeCustomerId: "cus_t1" });
    expect(sent[0].fields.notes).toContain("hand out printed card 901");
    expect(sent[0].newMember).toMatchObject({ cardNumber: 901 });
  });

  it("later events for the same customer update and re-mirror, without taking another card", async () => {
    await hook(subEvent("cus_t1", "one@cards.test", "subscription_cancelled", "cancelled"));
    const [m] = await sql`select subscription_status, member_number from members where chargebee_customer_id = 'cus_t1'`;
    expect(m).toMatchObject({ subscription_status: "cancelled", member_number: 901 });
    const [spare] = await sql`select member_id from member_tokens where token = 'recSPARETEST00002'`;
    expect(spare.member_id).toBeNull();
    expect(sent[0]).toMatchObject({ recordId: "recSPARETEST00001", fields: { status: "Cancelled" } });
    expect(sent[0].fields.notes).toBeUndefined();
    expect(sent[0].newMember).toBeUndefined(); // no "new member" email for updates
  });

  it("links a member added by hand (same email, no Chargebee ID) instead of duplicating", async () => {
    await sql`insert into members (first_name, last_name, email) values ('Hand', 'Added', 'hand@cards.test')`;
    const res = await (await hook(subEvent("cus_t2", "hand@cards.test"))).json();
    expect(res.linked).toBeTruthy();
    const rows = await sql`select chargebee_customer_id from members where email = 'hand@cards.test'`;
    expect(rows).toEqual([{ chargebee_customer_id: "cus_t2" }]);
  });

  it("two events for one new customer at once give out exactly one card", async () => {
    await Promise.all([hook(subEvent("cus_t3", "three@cards.test")), hook(subEvent("cus_t3", "three@cards.test", "subscription_activated"))]);
    const cards = await sql`select t.token from member_tokens t join members m on m.id = t.member_id where m.chargebee_customer_id = 'cus_t3'`;
    expect(cards).toEqual([{ token: "recSPARETEST00002" }]);
  });

  it("with no spares left the member is still created, and Airtable gets a new row", async () => {
    await sql`update member_tokens set revoked_at = now() where member_id is null and revoked_at is null and token not like 'recSPARE%'`;
    const res = await (await hook(subEvent("cus_t4", "four@cards.test"))).json();
    expect(res.card).toBeNull();
    expect(sent[0].recordId).toBeUndefined();
    expect(sent[0].newMember).toMatchObject({ cardNumber: null, sparesLeft: 0 });
    const [m] = await sql`select airtable_record_id from members where chargebee_customer_id = 'cus_t4'`;
    expect(m.airtable_record_id).toBe(nextNewId);
  });

  it("a second Chargebee customer sharing an email (a couple) still works, email stays on the first", async () => {
    const r1 = await hook({ ...subEvent("cus_t5", "couple@cards.test"), id: "e5" });
    expect(r1.status).toBe(200);
    const r2 = await hook({ ...subEvent("cus_t6", "couple@cards.test"), id: "e6" });
    expect(r2.status).toBe(200);
    const r3 = await hook({ ...subEvent("cus_t6", "couple@cards.test", "subscription_renewed"), id: "e7" });
    expect(r3.status).toBe(200);
    const rows = await sql`select chargebee_customer_id, email from members where chargebee_customer_id in ('cus_t5','cus_t6') order by 1`;
    expect(rows).toEqual([{ chargebee_customer_id: "cus_t5", email: "couple@cards.test" }, { chargebee_customer_id: "cus_t6", email: null }]);
  });

  it("rejects a request without the Chargebee password", async () => {
    const res = await POST(new Request("http://x", { method: "POST", body: "{}" }));
    expect(res.status).toBe(401);
  });
});
