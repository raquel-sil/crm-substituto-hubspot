import { beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS, type Contact } from "@crm/shared";
import { db } from "../../src/services/firestore";
import { handleApolloPhoneWebhook, onQualifiedEngagement } from "../../src/services/phone";
import { apolloPhoneWebhook } from "../../src/http/apolloPhoneWebhook";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
const NOW = new Date("2026-12-10T15:00:00Z");
const TOKEN = "tok3n";
const HOOK = "https://hook.test/apolloPhoneWebhook";

const contact = (over: Partial<Contact> = {}): Contact =>
  ({
    companyDomain: "exemplo.com.br",
    firstName: "Alice",
    lastName: "X",
    title: "",
    email: "alice@exemplo.com.br",
    emailStatus: null,
    linkedinSlug: null,
    country: "Brazil",
    apolloPersonId: "ap1",
    apolloPersonIds: ["ap1"],
    hubspotId: null,
    ownerEmail: "a@startrh.io",
    status: "novo",
    cadenceBlocked: null,
    source: "apollo",
    notes: "",
    linkedinProviderId: null,
    activeEnrollmentId: null,
    phone: null,
    phoneRequestedAt: null,
    createdAt: Timestamp.fromDate(NOW),
    ...over,
  }) as Contact;

const mk = () => {
  const requestPhone = vi.fn(async () => {});
  return { requestPhone, deps: { apollo: { requestPhone }, token: TOKEN, webhookBaseUrl: HOOK } };
};
const hookBody = (id: string, nums: Array<{ sanitized_number: string; type_cd: string }>) => ({
  status: "success",
  people: [{ id, status: "success", phone_numbers: nums }],
});
const send = (body: unknown, token: string = TOKEN) => handleApolloPhoneWebhook({ token, body }, TOKEN, NOW);
const interactions = async (kind: string) =>
  (await db.collection("interactions").where("kind", "==", kind).get()).docs.map((d) => d.data());
const phoneSpent = async () => (await db.doc("creditUsage/2026-12").get()).data()?.phoneSpent ?? 0;

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"] });
});

describe("onQualifiedEngagement", () => {
  it("two engagements in a row request the phone once and reserve one phone credit", async () => {
    await db.doc("contacts/c1").set(contact());
    const { requestPhone, deps } = mk();
    await Promise.all([
      onQualifiedEngagement("c1", "link_click", NOW, deps),
      onQualifiedEngagement("c1", "reply", NOW, deps),
    ]);
    await onQualifiedEngagement("c1", "reply", NOW, deps);
    expect(requestPhone).toHaveBeenCalledTimes(1);
    expect(requestPhone).toHaveBeenCalledWith(
      { apolloPersonId: "ap1", email: "alice@exemplo.com.br" },
      `${HOOK}?token=${TOKEN}`,
    );
    expect(await phoneSpent()).toBe(DEFAULT_SETTINGS.creditCost.phone);
    expect((await db.doc("contacts/c1").get()).data()!.phoneRequestedAt).not.toBeNull();
  }, 20_000); // first emulator call in the file is cold

  it("HubSpot contact without apolloPersonId uses the email", async () => {
    await db.doc("contacts/c2").set(contact({ apolloPersonId: null, apolloPersonIds: [] }));
    const { requestPhone, deps } = mk();
    await onQualifiedEngagement("c2", "invite_accepted", NOW, deps);
    expect(requestPhone).toHaveBeenCalledWith({ email: "alice@exemplo.com.br" }, `${HOOK}?token=${TOKEN}`);
  });

  it("does nothing without apolloPersonId and email, or with a phone already", async () => {
    await db.doc("contacts/c3").set(contact({ apolloPersonId: null, apolloPersonIds: [], email: null }));
    await db.doc("contacts/c4").set(contact({ phone: "+5511999990000" }));
    const { requestPhone, deps } = mk();
    await onQualifiedEngagement("c3", "reply", NOW, deps);
    await onQualifiedEngagement("c4", "reply", NOW, deps);
    expect(requestPhone).not.toHaveBeenCalled();
    expect(await phoneSpent()).toBe(0);
    expect((await db.doc("contacts/c3").get()).data()!.phoneRequestedAt).toBeNull();
  });

  it("cap reached: no request, one credit_100 notification per master", async () => {
    const cap = DEFAULT_SETTINGS.monthlyCreditCap;
    await db
      .doc("creditUsage/2026-12")
      .set({ month: "2026-12", emailSpent: cap, phoneSpent: 0, warned80: true, warned100: true });
    await db.doc("contacts/c1").set(contact());
    await db.doc("contacts/c5").set(contact({ apolloPersonId: "ap5", apolloPersonIds: ["ap5"] }));
    const { requestPhone, deps } = mk();
    await onQualifiedEngagement("c1", "reply", NOW, deps);
    await onQualifiedEngagement("c5", "reply", NOW, deps);
    expect(requestPhone).not.toHaveBeenCalled();
    const n = await db.collection("notifications").where("kind", "==", "credit_100").get();
    expect(n.docs.map((d) => d.data().to)).toEqual(["master@startrh.io"]);
  });
});

describe("onQualifiedEngagement recovery", () => {
  it("requestPhone failure clears the claim, stores the error, and a later engagement retries", async () => {
    await db.doc("contacts/c1").set(contact());
    const requestPhone = vi.fn(async () => {
      throw new Error("Apollo request to /people/match failed with HTTP 500");
    });
    const deps = { apollo: { requestPhone }, token: TOKEN, webhookBaseUrl: HOOK };
    await onQualifiedEngagement("c1", "reply", NOW, deps);
    const c = (await db.doc("contacts/c1").get()).data()!;
    expect(c.phoneRequestedAt).toBeNull();
    expect(c.phoneRequestError).toContain("HTTP 500");
    expect(c.phoneRequestErrorAt).not.toBeNull();
    await onQualifiedEngagement("c1", "link_click", NOW, deps);
    expect(requestPhone).toHaveBeenCalledTimes(2);
  });

  it("a reserveCredits failure after the claim clears it, stores the error and rethrows", async () => {
    await db.doc("contacts/c1").set(contact());
    const { requestPhone, deps } = mk();
    const orig = db.runTransaction.bind(db) as (fn: unknown, o?: unknown) => Promise<unknown>;
    let n = 0;
    const spy = vi
      .spyOn(db, "runTransaction")
      .mockImplementation(((fn: unknown, o?: unknown) =>
        ++n === 2 ? Promise.reject(new Error("10 ABORTED: ledger contention")) : orig(fn, o)) as never);
    try {
      await expect(onQualifiedEngagement("c1", "reply", NOW, deps)).rejects.toThrow("ledger contention");
    } finally {
      spy.mockRestore();
    }
    const c = (await db.doc("contacts/c1").get()).data()!;
    expect(c.phoneRequestedAt).toBeNull();
    expect(c.phoneRequestError).toContain("ledger contention");
    expect(c.phoneRequestErrorAt).not.toBeNull();
    expect(requestPhone).not.toHaveBeenCalled();
    await onQualifiedEngagement("c1", "reply", NOW, deps); // a later engagement retries
    expect(requestPhone).toHaveBeenCalledTimes(1);
  });

  it("a cap notification failure after the claim clears it, stores the error and rethrows", async () => {
    const cap = DEFAULT_SETTINGS.monthlyCreditCap;
    await db
      .doc("creditUsage/2026-12")
      .set({ month: "2026-12", emailSpent: cap, phoneSpent: 0, warned80: true, warned100: true });
    await db.doc("contacts/c1").set(contact());
    const { deps } = mk();
    const orig = db.doc.bind(db);
    const spy = vi.spyOn(db, "doc").mockImplementation((p: string) => {
      if (p.startsWith("notifications/credit_100")) throw new Error("notify boom");
      return orig(p);
    });
    try {
      await expect(onQualifiedEngagement("c1", "reply", NOW, deps)).rejects.toThrow("notify boom");
    } finally {
      spy.mockRestore();
    }
    const c = (await db.doc("contacts/c1").get()).data()!;
    expect(c.phoneRequestedAt).toBeNull();
    expect(c.phoneRequestError).toContain("notify boom");
  });

  it("cap denial clears the claim so a later engagement with the cap free retries", async () => {
    const cap = DEFAULT_SETTINGS.monthlyCreditCap;
    await db
      .doc("creditUsage/2026-12")
      .set({ month: "2026-12", emailSpent: cap, phoneSpent: 0, warned80: true, warned100: true });
    await db.doc("contacts/c1").set(contact());
    const { requestPhone, deps } = mk();
    await onQualifiedEngagement("c1", "reply", NOW, deps);
    expect((await db.doc("contacts/c1").get()).data()!.phoneRequestedAt).toBeNull();
    const nextMonth = new Date("2027-01-10T15:00:00Z");
    await onQualifiedEngagement("c1", "reply", nextMonth, deps);
    expect(requestPhone).toHaveBeenCalledTimes(1);
  });

  it("email-only contact: id from the match response is stored and the webhook round trip saves the phone", async () => {
    await db.doc("contacts/c2").set(contact({ apolloPersonId: null, apolloPersonIds: [] }));
    const requestPhone = vi.fn(async () => ({ personId: "apNew" }));
    await onQualifiedEngagement("c2", "reply", NOW, { apollo: { requestPhone }, token: TOKEN, webhookBaseUrl: HOOK });
    expect((await db.doc("contacts/c2").get()).data()!.apolloPersonIds).toEqual(["apNew"]);
    await send(hookBody("apNew", [{ sanitized_number: "+5511977776666", type_cd: "mobile" }]));
    expect((await db.doc("contacts/c2").get()).data()!.phone).toBe("+5511977776666");
  });
});

describe("apolloPhoneWebhook", () => {
  it("falls back to the person's e-mail when the id is unknown", async () => {
    await db.doc("contacts/c2").set(contact({ apolloPersonId: null, apolloPersonIds: [] }));
    const body = {
      people: [
        { id: "other", email: " Alice@Exemplo.com.br ", phone_numbers: [{ sanitized_number: "+5511955554444", type_cd: "mobile" }] },
      ],
    };
    await send(body);
    expect((await db.doc("contacts/c2").get()).data()!.phone).toBe("+5511955554444");
  });

  it("handles two people in one webhook", async () => {
    await db.doc("contacts/c1").set(contact());
    await db.doc("contacts/c5").set(contact({ apolloPersonId: "ap5", apolloPersonIds: ["ap5"], email: "b@x.com" }));
    await send({
      people: [
        { id: "ap1", phone_numbers: [{ sanitized_number: "+5511911111111", type_cd: "mobile" }] },
        { id: "ap5", phone_numbers: [] },
      ],
    });
    expect((await db.doc("contacts/c1").get()).data()!.phone).toBe("+5511911111111");
    expect(await interactions("phone_found")).toHaveLength(1);
    expect(await interactions("phone_not_found")).toHaveLength(1);
  });

  it("HTTP wrapper: extracts ?token= (403 wrong, 200 right) and rejects non-POST", async () => {
    process.env.APOLLO_WEBHOOK_TOKEN = TOKEN;
    await db.doc("contacts/c1").set(contact());
    const call = async (method: string, token: unknown) => {
      let status = 0;
      const res = { status: (n: number) => ((status = n), { send: () => {} }) };
      const req = {
        method,
        query: { token },
        body: hookBody("ap1", [{ sanitized_number: "+5511988887777", type_cd: "mobile" }]),
        headers: {},
      };
      await (apolloPhoneWebhook as unknown as (a: unknown, b: unknown) => Promise<void>)(req, res);
      return status;
    };
    expect(await call("GET", TOKEN)).toBe(405);
    expect(await call("POST", "bad")).toBe(403);
    expect(await call("POST", ["a", "b"])).toBe(403);
    expect((await db.doc("contacts/c1").get()).data()!.phone).toBeNull();
    expect(await call("POST", TOKEN)).toBe(200);
    expect((await db.doc("contacts/c1").get()).data()!.phone).toBe("+5511988887777");
  });

  it("wrong token is 403 and changes nothing", async () => {
    await db.doc("contacts/c1").set(contact());
    const r = await send(hookBody("ap1", [{ sanitized_number: "+5511988887777", type_cd: "mobile" }]), "bad");
    expect(r).toEqual({ status: 403 });
    expect((await db.doc("contacts/c1").get()).data()!.phone).toBeNull();
  });

  it("stores the mobile phone and the interaction", async () => {
    await db.doc("contacts/c1").set(contact());
    const r = await send(
      hookBody("ap1", [
        { sanitized_number: "+551133334444", type_cd: "work_direct" },
        { sanitized_number: "+5511988887777", type_cd: "mobile" },
      ]),
    );
    expect(r).toEqual({ status: 200 });
    expect((await db.doc("contacts/c1").get()).data()!.phone).toBe("+5511988887777");
    const i = await interactions("phone_found");
    expect(i).toHaveLength(1);
    expect(i[0].description).toBe("Telefone obtido pelo Apollo");
  });

  it("same webhook twice: one interaction, phone not overwritten", async () => {
    await db.doc("contacts/c1").set(contact());
    await send(hookBody("ap1", [{ sanitized_number: "+5511988887777", type_cd: "mobile" }]));
    await send(hookBody("ap1", [{ sanitized_number: "+5511900000000", type_cd: "mobile" }]));
    expect((await db.doc("contacts/c1").get()).data()!.phone).toBe("+5511988887777");
    expect(await interactions("phone_found")).toHaveLength(1);
  });

  it("no number records phone_not_found once", async () => {
    await db.doc("contacts/c1").set(contact());
    await send(hookBody("ap1", []));
    await send(hookBody("ap1", []));
    expect((await db.doc("contacts/c1").get()).data()!.phone).toBeNull();
    expect(await interactions("phone_not_found")).toHaveLength(1);
  });

  it("unknown person id is ignored with 200", async () => {
    expect(await send(hookBody("nobody", [{ sanitized_number: "+55", type_cd: "mobile" }]))).toEqual({
      status: 200,
    });
  });
});
