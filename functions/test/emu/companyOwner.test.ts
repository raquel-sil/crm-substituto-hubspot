import { beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS } from "@crm/shared";
import { db } from "../../src/services/firestore";
import { setCompanyOwner } from "../../src/services/companyOwner";

vi.mock("../../src/services/companyOwner", async (orig) => {
  const m = await orig<typeof import("../../src/services/companyOwner")>();
  return { ...m, setCompanyOwner: vi.fn(m.setCompanyOwner) };
});
import { reassignCompanyImpl } from "../../src/admin/callables";
import { ingestPerson } from "../../src/services/ingest";
import type { ApolloClient } from "../../src/integrations/apollo";
import { setStepEnqueue } from "../../src/jobs/stepQueue";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
const NOW = new Date("2026-12-10T15:00:00Z");

const user = (email: string, activeLeadCount = 0) =>
  db.doc(`users/${email}`).set({
    email, active: true, inRotation: true, rotationWeight: 1, maxActiveLeads: 1000, activeLeadCount,
  });
const company = (domain: string, ownerEmail: string | null) =>
  db.doc(`companies/${domain}`).set({
    domain, ownerEmail, ownershipAnchorAt: Timestamp.fromDate(new Date("2026-12-01T00:00:00Z")),
    activeCadenceCount: 0, openDealCount: 0, allContactsDisqualified: false,
  });
const contact = (id: string, o: Record<string, unknown> = {}) =>
  db.doc(`contacts/${id}`).set({
    companyDomain: "acme.com", ownerEmail: "a@startrh.io", status: "novo", source: "apollo_auto", ...o,
  });
const owner = async (col: string, id: string) => (await db.doc(`${col}/${id}`).get()).data()!.ownerEmail;
const count = async (email: string) => (await db.doc(`users/${email}`).get()).data()!.activeLeadCount;

const enqueue = vi.fn(async (_p: unknown, _o: { scheduleTime: Date }) => {});
const enrollmentDoc = (o: Record<string, unknown> = {}) => ({
  contactId: "c1", companyDomain: "acme.com", ownerEmail: "a@startrh.io", cadenceId: "cad1", cadenceName: "Varejo",
  version: 1, stepIndex: 2, status: "active", pauseReason: null, resumeAt: null, oooResumes: 0, nextRunAt: null,
  endReason: null, enrolledBy: "a@startrh.io", createdAt: Timestamp.fromDate(NOW), updatedAt: Timestamp.fromDate(NOW), ...o,
});
const taskDoc = (o: Record<string, unknown> = {}) => ({
  ownerEmail: "a@startrh.io", contactId: "c1", companyDomain: "acme.com", enrollmentId: "e1", stepIndex: 2,
  kind: "call", instructions: "Ligar", dueAt: Timestamp.fromDate(NOW), status: "open", note: null, doneAt: null, ...o,
});
const alertDoc = (o: Record<string, unknown> = {}) => ({
  ownerEmail: "a@startrh.io", contactId: "c1", companyDomain: "acme.com", enrollmentId: "e1", channel: "email",
  accountId: "acc1", text: "Oi", subject: null, inboundId: "m1", chatId: null, category: "real", status: "pending",
  deadlineAt: Timestamp.fromDate(NOW), escalatedAt: null, handledBy: null, handledAt: null, createdAt: Timestamp.fromDate(NOW), ...o,
});

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  enqueue.mockClear();
  setStepEnqueue(enqueue);
  await db.doc("config/settings").set(DEFAULT_SETTINGS);
  await user("a@startrh.io", 2);
  await user("b@startrh.io", 0);
  await company("acme.com", "a@startrh.io");
});

describe("setCompanyOwner", () => {
  it("reassign a -> b moves qualified contacts, keeps disqualified, moves counters", async () => {
    await contact("c1");
    await contact("c2");
    await contact("c3", { status: "desqualificado" });
    await reassignCompanyImpl({ domain: "acme.com", newOwnerEmail: "b@startrh.io" }, NOW);
    expect(await owner("companies", "acme.com")).toBe("b@startrh.io");
    expect(await owner("contacts", "c1")).toBe("b@startrh.io");
    expect(await owner("contacts", "c2")).toBe("b@startrh.io");
    expect(await owner("contacts", "c3")).toBe("a@startrh.io");
    expect(await count("a@startrh.io")).toBe(0);
    expect(await count("b@startrh.io")).toBe(2);
  });

  it("release moves contacts to null and pauses active enrollments with sem_dono", async () => {
    await contact("c1");
    await db.doc("enrollments/e1").set({ contactId: "c1", status: "active", ownerEmail: "a@startrh.io" });
    await db.doc("enrollments/e2").set({ contactId: "c1", status: "paused", ownerEmail: "a@startrh.io", pauseReason: "reply" });
    await db.doc("enrollments/e3").set({ contactId: "c1", status: "done", ownerEmail: "a@startrh.io" });
    await setCompanyOwner("acme.com", null, NOW, "release");
    expect(await owner("contacts", "c1")).toBeNull();
    const e1 = (await db.doc("enrollments/e1").get()).data()!;
    expect(e1).toMatchObject({ status: "paused", pauseReason: "sem_dono", ownerEmail: null });
    expect((await db.doc("enrollments/e2").get()).data()).toMatchObject({ status: "paused", pauseReason: "reply", ownerEmail: null });
    expect((await db.doc("enrollments/e3").get()).data()!.ownerEmail).toBe("a@startrh.io");
    expect(await count("a@startrh.io")).toBe(1);
  });

  it("reassign moves the owner of active enrollments", async () => {
    await contact("c1");
    await db.doc("enrollments/e1").set({ contactId: "c1", status: "active", ownerEmail: "a@startrh.io" });
    await setCompanyOwner("acme.com", "b@startrh.io", NOW, "reassign");
    expect((await db.doc("enrollments/e1").get()).data()).toMatchObject({ status: "active", ownerEmail: "b@startrh.io" });
  });

  it("a handover moves the open tasks and pending (also escalated) alerts; closed ones stay", async () => {
    await contact("c1");
    await contact("c2", { status: "desqualificado" });
    await db.doc("sdrTasks/e1_2").set(taskDoc());
    await db.doc("sdrTasks/e1_1").set(taskDoc({ stepIndex: 1, status: "done" }));
    await db.doc("sdrTasks/x_0").set(taskDoc({ contactId: "c2", enrollmentId: "x", stepIndex: 0, status: "cancelled" }));
    await db.doc("replyAlerts/r1").set(alertDoc());
    await db.doc("replyAlerts/r2").set(alertDoc({ inboundId: "m2", escalatedAt: Timestamp.fromDate(NOW) }));
    await db.doc("replyAlerts/r3").set(alertDoc({ inboundId: "m3", status: "answered" }));
    await setCompanyOwner("acme.com", "b@startrh.io", NOW, "reassign");
    expect(await owner("sdrTasks", "e1_2")).toBe("b@startrh.io");
    expect(await owner("sdrTasks", "e1_1")).toBe("a@startrh.io");
    expect(await owner("sdrTasks", "x_0")).toBe("a@startrh.io");
    expect(await owner("replyAlerts", "r1")).toBe("b@startrh.io");
    expect(await owner("replyAlerts", "r2")).toBe("b@startrh.io");
    expect(await owner("replyAlerts", "r3")).toBe("a@startrh.io");
  });

  it("a release leaves tasks and alerts with the previous owner", async () => {
    await contact("c1");
    await db.doc("sdrTasks/e1_2").set(taskDoc());
    await db.doc("replyAlerts/r1").set(alertDoc());
    await setCompanyOwner("acme.com", null, NOW, "release");
    expect(await owner("sdrTasks", "e1_2")).toBe("a@startrh.io");
    expect(await owner("replyAlerts", "r1")).toBe("a@startrh.io");
  });

  it("a new owner resumes the enrollments paused sem_dono (other pauses stay)", async () => {
    await company("acme.com", null);
    await contact("c1", { ownerEmail: null });
    await db.doc("enrollments/e1").set(enrollmentDoc({ ownerEmail: null, status: "paused", pauseReason: "sem_dono" }));
    await db.doc("enrollments/e2").set(enrollmentDoc({ ownerEmail: null, status: "paused", pauseReason: "manual" }));
    await setCompanyOwner("acme.com", "b@startrh.io", NOW, "reassign");
    const e1 = (await db.doc("enrollments/e1").get()).data()!;
    expect(e1).toMatchObject({ status: "active", pauseReason: null, ownerEmail: "b@startrh.io" });
    expect((e1.nextRunAt as Timestamp).toDate()).toEqual(NOW);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith({ enrollmentId: "e1", stepIndex: 2, attempt: 0 }, { scheduleTime: NOW });
    expect((await db.doc("enrollments/e2").get()).data()).toMatchObject({ status: "paused", pauseReason: "manual", ownerEmail: "b@startrh.io" });
    const kinds = (await db.collection("interactions").get()).docs.map((d) => d.data().kind);
    expect(kinds).toEqual(["cadence_resumed"]);
  });

  it("a retried handover resumes a sem_dono enrollment whose owner was already moved", async () => {
    await company("acme.com", null);
    await contact("c1", { ownerEmail: "b@startrh.io" });
    await db.doc("enrollments/e1").set(enrollmentDoc({ ownerEmail: "b@startrh.io", status: "paused", pauseReason: "sem_dono" }));
    await setCompanyOwner("acme.com", "b@startrh.io", NOW, "reassign");
    expect((await db.doc("enrollments/e1").get()).data()).toMatchObject({ status: "active", pauseReason: null });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(await owner("companies", "acme.com")).toBe("b@startrh.io");
  });

  it("ingest into an ownerless company moves the old HubSpot contacts to the new owner", async () => {
    await company("acme.com", null);
    await contact("h1", { ownerEmail: null, source: "hubspot" });
    await contact("h2", { ownerEmail: null, source: "hubspot" });
    const apollo = {
      matchPerson: vi.fn(async (id: string) => ({
        id, firstName: "Ana", lastName: "Silva", title: "CEO", email: `${id}@acme.com`, emailStatus: "verified",
        linkedinUrl: `https://www.linkedin.com/in/${id}`, country: "Brazil", organizationName: "Acme",
        organizationDomain: "acme.com", apolloOrgId: "org-acme",
      })),
    } as unknown as ApolloClient;
    const r = await ingestPerson(
      { id: "p1", firstName: "Ana", title: "CEO", organizationName: "Acme", organizationDomain: null, apolloOrgId: null, hasEmail: true, hasDirectPhone: false },
      { source: "apollo_auto", apollo, now: NOW },
    );
    expect(r).toMatchObject({ outcome: "created", ownerEmail: "a@startrh.io" });
    expect(await owner("companies", "acme.com")).toBe("a@startrh.io");
    expect(await owner("contacts", "h1")).toBe("a@startrh.io");
    expect(await owner("contacts", "h2")).toBe("a@startrh.io");
    expect(await count("a@startrh.io")).toBe(3); // 2 seeded + the new contact; HubSpot ones never count
  });

  it("moves all 450 contacts of a company", async () => {
    for (let i = 0; i < 450; i += 10) {
      const b = db.batch();
      for (let j = i; j < i + 10; j++) {
        b.set(db.doc(`contacts/m${j}`), { companyDomain: "acme.com", ownerEmail: "a@startrh.io", status: "novo", source: "apollo_auto" });
      }
      await b.commit();
    }
    await setCompanyOwner("acme.com", "b@startrh.io", NOW, "reassign");
    const left = await db.collection("contacts").where("ownerEmail", "==", "a@startrh.io").get();
    expect(left.size).toBe(0);
    expect((await db.collection("contacts").where("ownerEmail", "==", "b@startrh.io").get()).size).toBe(450);
    expect(await count("b@startrh.io")).toBe(450);
  });

  it("a retry after partial progress converges with exact counters", async () => {
    await contact("c1");
    await contact("c2");
    await contact("c3");
    // Simulates an earlier run that committed c1 (and its counters) before failing.
    await db.doc("contacts/c1").update({ ownerEmail: "b@startrh.io" });
    await db.doc("users/a@startrh.io").update({ activeLeadCount: 2 });
    await db.doc("users/b@startrh.io").update({ activeLeadCount: 1 });
    await setCompanyOwner("acme.com", "b@startrh.io", NOW, "reassign");
    expect(await count("a@startrh.io")).toBe(0);
    expect(await count("b@startrh.io")).toBe(3);
    expect(await owner("companies", "acme.com")).toBe("b@startrh.io");
  });

  it("a retried ingest finishes an interrupted handover", async () => {
    await company("acme.com", null);
    await contact("h1", { ownerEmail: null, source: "hubspot" });
    const apollo = {
      matchPerson: vi.fn(async (id: string) => ({
        id, firstName: "Ana", lastName: "Silva", title: "CEO", email: `${id}@acme.com`, emailStatus: "verified",
        linkedinUrl: `https://www.linkedin.com/in/${id}`, country: "Brazil", organizationName: "Acme",
        organizationDomain: "acme.com", apolloOrgId: "org-acme",
      })),
    } as unknown as ApolloClient;
    const h = { id: "p1", firstName: "Ana", title: "CEO", organizationName: "Acme", organizationDomain: null, apolloOrgId: null, hasEmail: true, hasDirectPhone: false };
    vi.mocked(setCompanyOwner).mockRejectedValueOnce(new Error("boom"));
    await expect(ingestPerson(h, { source: "apollo_auto", apollo, now: NOW })).rejects.toThrow("boom");
    expect(await owner("companies", "acme.com")).toBeNull();
    const r = await ingestPerson(h, { source: "apollo_auto", apollo, now: NOW });
    expect(r.outcome).toBe("duplicate");
    expect(await owner("companies", "acme.com")).toBe("a@startrh.io");
    expect(await owner("contacts", "h1")).toBe("a@startrh.io");
    expect(await count("a@startrh.io")).toBe(3);
  });
});
