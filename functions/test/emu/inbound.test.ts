import { beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS, type Contact, type Enrollment } from "@crm/shared";
import { db } from "../../src/services/firestore";
import { handleInbound, type InboundEvent } from "../../src/services/inbound";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
const NOW = new Date("2026-12-10T15:00:00Z"); // Thursday 12:00 BRT

const contact = (over: Partial<Contact> = {}): Contact =>
  ({
    companyDomain: "exemplo.com.br",
    firstName: "Alice",
    lastName: "X",
    title: "",
    email: "alice@exemplo.com.br",
    emailStatus: null,
    linkedinSlug: "alice-x",
    country: "Brazil",
    apolloPersonId: null,
    apolloPersonIds: [],
    hubspotId: null,
    ownerEmail: "a@startrh.io",
    status: "novo",
    cadenceBlocked: null,
    source: "apollo",
    notes: "",
    linkedinProviderId: "ACoAA1",
    activeEnrollmentId: "e1",
    phone: null,
    phoneRequestedAt: null,
    createdAt: Timestamp.fromDate(NOW),
    ...over,
  }) as Contact;

const enrollment = (over: Partial<Enrollment> = {}): Enrollment =>
  ({
    contactId: "c1",
    companyDomain: "exemplo.com.br",
    ownerEmail: "a@startrh.io",
    cadenceId: "cad1",
    cadenceName: "Varejo",
    version: 1,
    stepIndex: 1,
    status: "active",
    pauseReason: null,
    resumeAt: null,
    oooResumes: 0,
    nextRunAt: Timestamp.fromDate(NOW),
    endReason: null,
    enrolledBy: "a@startrh.io",
    createdAt: Timestamp.fromDate(NOW),
    updatedAt: Timestamp.fromDate(NOW),
    ...over,
  }) as Enrollment;

const evt = (over: Partial<InboundEvent> = {}): InboundEvent => ({
  channel: "email",
  accountId: "acc1",
  inboundId: "m1",
  fromIdentifier: "Alice@Exemplo.com.br",
  text: "Olá",
  subject: "Re: Oi",
  senderIsAccountOwner: false,
  ...over,
});

const mk = (category: string, returnDate: string | null = null) => {
  const classify = vi.fn(async () => ({ category, returnDate }) as never);
  const onQualifiedEngagement = vi.fn(async () => {});
  const phone = { apollo: { requestPhone: vi.fn() }, token: "t" };
  return { classify, onQualifiedEngagement, phone, deps: { classifier: { classify }, onQualifiedEngagement, phone } };
};
const count = async (col: string) => (await db.collection(col).get()).size;

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"] });
  await db.doc("companies/exemplo.com.br").set({ activeCadenceCount: 1, allContactsDisqualified: false });
  await db.doc("contacts/c1").set(contact());
  await db.doc("enrollments/e1").set(enrollment());
});

describe("handleInbound", () => {
  it("negative email reply stops the enrollment, disqualifies the contact and writes doNotContact, no alert", async () => {
    const m = mk("negativa");
    await handleInbound(evt({ text: "Não tenho interesse" }), m.deps, NOW);
    const e = (await db.doc("enrollments/e1").get()).data()!;
    expect(e.status).toBe("stopped");
    expect(e.endReason).toBe("negativa");
    const c = (await db.doc("contacts/c1").get()).data()!;
    expect(c.status).toBe("desqualificado");
    expect(c.cadenceBlocked).toBe("nao_contatar");
    const dnc = await db.doc("doNotContact/email:alice@exemplo.com.br").get();
    expect(dnc.data()?.reason).toBe("negativa");
    expect((await db.doc("doNotContact/linkedin:alice-x").get()).exists).toBe(true);
    expect((await db.doc("companies/exemplo.com.br").get()).data()?.allContactsDisqualified).toBe(true);
    expect(await count("replyAlerts")).toBe(0);
    expect(m.onQualifiedEngagement).not.toHaveBeenCalled();
    const descs = (await db.collection("interactions").get()).docs.map((d) => d.data().description);
    expect(descs).toContain("Respondeu por e-mail");
    expect(descs).toContain("Desqualificado por resposta negativa");
  });

  it("real LinkedIn reply creates a pending alert with a deadline, stops the enrollment and asks for the phone", async () => {
    const m = mk("real");
    await handleInbound(
      evt({ channel: "linkedin", fromIdentifier: "ACoAA1", chatId: "chat1", subject: undefined, text: "Vamos conversar" }),
      m.deps,
      NOW,
    );
    expect((await db.doc("enrollments/e1").get()).data()?.status).toBe("stopped");
    const alerts = (await db.collection("replyAlerts").get()).docs.map((d) => d.data());
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ status: "pending", ownerEmail: "a@startrh.io", channel: "linkedin", chatId: "chat1", category: "real", enrollmentId: "e1" });
    // 4 business hours from Thu 12:00 BRT = 16:00 BRT = 19:00Z
    expect((alerts[0].deadlineAt as Timestamp).toDate()).toEqual(new Date("2026-12-10T19:00:00Z"));
    expect(m.onQualifiedEngagement).toHaveBeenCalledWith("c1", "reply", NOW, m.phone);
    const notes = (await db.collection("notifications").get()).docs.map((d) => d.data());
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ to: "a@startrh.io", kind: "reply_received", read: false });
    const kinds = (await db.collection("interactions").get()).docs.map((d) => d.data().kind);
    expect(kinds).toContain("linkedin_replied");
  });

  it("own outbound echo is not treated as a reply", async () => {
    const m = mk("real");
    await handleInbound(evt({ senderIsAccountOwner: true }), m.deps, NOW);
    expect(m.classify).not.toHaveBeenCalled();
    expect((await db.doc("enrollments/e1").get()).data()?.status).toBe("active");
    expect(await count("replyAlerts")).toBe(0);
    expect(await count("interactions")).toBe(0);
    expect(await count("inbound")).toBe(0);
  });

  it("unknown sender is ignored", async () => {
    const m = mk("real");
    await handleInbound(evt({ fromIdentifier: "ninguem@outro.com" }), m.deps, NOW);
    expect(m.classify).not.toHaveBeenCalled();
    expect(await count("inbound")).toBe(0);
  });

  it("a contact with no enrollment: only a 'Mensagem recebida' interaction, no Gemini, phone, alert or disqualification", async () => {
    await db.doc("enrollments/e1").delete();
    await db.doc("contacts/c1").update({ activeEnrollmentId: null, source: "hubspot" });
    const m = mk("negativa");
    await handleInbound(evt({ text: "Por favor parem de mandar boletos" }), m.deps, NOW);
    await handleInbound(evt({ text: "Por favor parem de mandar boletos" }), m.deps, NOW); // redelivery
    await handleInbound(evt({ channel: "linkedin", inboundId: "m2", fromIdentifier: "ACoAA1", chatId: "ch" }), m.deps, NOW);
    expect(m.classify).not.toHaveBeenCalled();
    expect(m.onQualifiedEngagement).not.toHaveBeenCalled();
    expect(await count("replyAlerts")).toBe(0);
    expect(await count("notifications")).toBe(0);
    expect(await count("doNotContact")).toBe(0);
    expect((await db.doc("contacts/c1").get()).data()).toMatchObject({ status: "novo", cadenceBlocked: null });
    const ints = (await db.collection("interactions").get()).docs.map((d) => d.data());
    expect(ints.map((i) => i.description).sort()).toEqual(["Mensagem recebida pelo LinkedIn", "Mensagem recebida por e-mail"]);
    expect(ints[0]).toMatchObject({ kind: "message_received", contactId: "c1", ownerEmail: "a@startrh.io", enrollmentId: null });
    expect((await db.collection("inbound").get()).docs.map((d) => d.data().status)).toEqual(["done", "done"]);
  });

  it("an enrollment that ended over 90 days ago does not make the message a lead reply", async () => {
    const old = Timestamp.fromDate(new Date(NOW.getTime() - 91 * 86_400_000));
    await db.doc("enrollments/e1").update({ status: "stopped", endReason: "manual", updatedAt: old });
    await db.doc("contacts/c1").update({ activeEnrollmentId: null });
    const m = mk("real");
    await handleInbound(evt(), m.deps, NOW);
    expect(m.classify).not.toHaveBeenCalled();
    expect(await count("replyAlerts")).toBe(0);
    const kinds = (await db.collection("interactions").get()).docs.map((d) => d.data().kind);
    expect(kinds).toEqual(["message_received"]);
  });

  it("a recently stopped or completed enrollment: the message is processed as a lead reply", async () => {
    for (const [status, endReason] of [["stopped", "manual"], ["completed", "concluida"]]) {
      await fetch(CLEAR_URL, { method: "DELETE" });
      await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"] });
      await db.doc("contacts/c1").set(contact({ activeEnrollmentId: null }));
      const recent = Timestamp.fromDate(new Date(NOW.getTime() - 10 * 86_400_000));
      await db.doc("enrollments/e1").set(enrollment({ status: status as Enrollment["status"], endReason: endReason as Enrollment["endReason"], nextRunAt: null, updatedAt: recent }));
      const m = mk("real");
      await handleInbound(evt(), m.deps, NOW);
      expect(m.classify).toHaveBeenCalledTimes(1);
      expect(m.onQualifiedEngagement).toHaveBeenCalledTimes(1);
      const alerts = (await db.collection("replyAlerts").get()).docs.map((d) => d.data());
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ status: "pending", enrollmentId: null });
    }
  });

  it("a paused enrollment: the message is processed as a lead reply", async () => {
    await db.doc("enrollments/e1").update({ status: "paused", pauseReason: "manual", nextRunAt: null });
    const m = mk("real");
    await handleInbound(evt(), m.deps, NOW);
    expect(m.classify).toHaveBeenCalledTimes(1);
    expect(await count("replyAlerts")).toBe(1);
  });

  it("duplicate webhook delivery is processed once", async () => {
    const m = mk("real");
    await handleInbound(evt(), m.deps, NOW);
    await handleInbound(evt(), m.deps, NOW);
    expect(await count("replyAlerts")).toBe(1);
    expect(await count("notifications")).toBe(1);
    expect(m.onQualifiedEngagement).toHaveBeenCalledTimes(1);
    expect(m.classify).toHaveBeenCalledTimes(1);
    const replied = (await db.collection("interactions").where("kind", "==", "email_replied").get()).size;
    expect(replied).toBe(1);
  });

  it("out of office with a return date pauses until that day at 09:00", async () => {
    const m = mk("ausencia", "2027-01-12");
    await handleInbound(evt({ text: "Estou de férias" }), m.deps, NOW);
    const e = (await db.doc("enrollments/e1").get()).data()!;
    expect(e.status).toBe("paused");
    expect(e.pauseReason).toBe("ausencia");
    expect((e.resumeAt as Timestamp).toDate()).toEqual(new Date("2027-01-12T12:00:00Z"));
    expect(e.oooResumes).toBe(1);
    expect(await count("replyAlerts")).toBe(0);
    expect(m.onQualifiedEngagement).not.toHaveBeenCalled();
  });

  it("the third out-of-office pauses without a date and notifies the owner", async () => {
    await db.doc("enrollments/e1").update({ oooResumes: 2 });
    const m = mk("ausencia", "2027-01-12");
    await handleInbound(evt(), m.deps, NOW);
    const e = (await db.doc("enrollments/e1").get()).data()!;
    expect(e).toMatchObject({ status: "paused", pauseReason: "ausencia_limite", resumeAt: null });
    const notes = (await db.collection("notifications").get()).docs.map((d) => d.data());
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ to: "a@startrh.io", kind: "ooo_limit" });
  });

  it("matches the sender by linkedinProviderId and treats incerta as real", async () => {
    const m = mk("incerta");
    await handleInbound(evt({ channel: "linkedin", fromIdentifier: "ACoAA1" }), m.deps, NOW);
    expect((await db.collection("replyAlerts").get()).docs[0].data().category).toBe("incerta");
    expect(m.onQualifiedEngagement).toHaveBeenCalledTimes(1);
  });

  it("a retry after a mid-processing failure reuses the classification and adds no duplicates", async () => {
    const m = mk("real");
    m.onQualifiedEngagement.mockRejectedValueOnce(new Error("apollo down"));
    await expect(handleInbound(evt(), m.deps, NOW)).rejects.toThrow("apollo down");
    expect((await db.doc("enrollments/e1").get()).data()?.status).toBe("stopped"); // first write already applied
    await handleInbound(evt(), m.deps, new Date(NOW.getTime() + 60_000));
    expect(m.classify).toHaveBeenCalledTimes(1);
    expect((await db.collection("interactions").where("kind", "==", "email_replied").get()).size).toBe(1);
    expect((await db.collection("interactions").where("kind", "==", "cadence_stopped").get()).size).toBe(1);
    const alerts = (await db.collection("replyAlerts").get()).docs.map((d) => d.data());
    expect(alerts).toHaveLength(1);
    expect(alerts[0].enrollmentId).toBe("e1");
    expect(await count("notifications")).toBe(1);
    expect((await db.doc("inbound/email_m1").get()).data()?.status).toBe("done");
    await handleInbound(evt(), m.deps, NOW); // done: a further redelivery does nothing
    expect(m.onQualifiedEngagement).toHaveBeenCalledTimes(2);
  });

  it("a retry after a failed disqualification adds one interaction set", async () => {
    const m = mk("negativa");
    // fail after contact/DNC/stop were written, while recording the interaction
    await db.doc("interactions/inb_email_m1_replied").set({ stale: true }); // pre-existing id is skipped, not duplicated
    await handleInbound(evt(), m.deps, NOW);
    expect(await count("interactions")).toBe(3); // stale + cadence_stopped + contact_disqualified
    expect(m.classify).toHaveBeenCalledTimes(1);
  });

  it("an existing doNotContact entry is not overwritten", async () => {
    await db.doc("doNotContact/email:alice@exemplo.com.br").set({
      key: "email:alice@exemplo.com.br", reason: "descadastro", createdAt: Timestamp.fromDate(new Date("2026-01-01T00:00:00Z")),
    });
    await handleInbound(evt(), mk("negativa").deps, NOW);
    expect((await db.doc("doNotContact/email:alice@exemplo.com.br").get()).data()?.reason).toBe("descadastro");
    expect((await db.doc("doNotContact/linkedin:alice-x").get()).data()?.reason).toBe("negativa");
  });

  it("a stuck processing marker (crash before any write) is picked up by the redelivery", async () => {
    await db.doc("inbound/email_m1").set({ status: "processing", channel: "email", accountId: "acc1", contactId: "c1", at: Timestamp.fromDate(NOW) });
    const m = mk("real");
    await handleInbound(evt(), m.deps, NOW);
    expect(await count("replyAlerts")).toBe(1);
  });

  it("pause and oooResumes increment land together", async () => {
    await handleInbound(evt(), mk("ausencia", "2027-01-12").deps, NOW);
    const e = (await db.doc("enrollments/e1").get()).data()!;
    expect([e.status, e.oooResumes]).toEqual(["paused", 1]);
  });
});
