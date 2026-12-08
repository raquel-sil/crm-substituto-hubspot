import { beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS } from "@crm/shared";
import { db } from "../../src/services/firestore";
import { runAutoSearch } from "../../src/jobs/apolloAutoSearch";
import { ApolloError, type ApolloClient, type ApolloPersonFull, type ApolloPersonHit } from "../../src/integrations/apollo";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
const NOW = new Date("2026-12-10T15:00:00Z");

function hit(id: string, hasEmail = true): ApolloPersonHit {
  return {
    id,
    firstName: "Ana",
    title: "CEO",
    organizationName: `Org ${id}`,
    organizationDomain: `${id}.com.br`,
    apolloOrgId: `org-${id}`,
    hasEmail,
    hasDirectPhone: false,
  };
}

function person(id: string): ApolloPersonFull {
  return {
    id,
    firstName: "Ana",
    lastName: "Silva",
    title: "CEO",
    email: `${id}@${id}.com.br`,
    emailStatus: "verified",
    linkedinUrl: `https://www.linkedin.com/in/${id}`,
    country: "Brazil",
    organizationName: `Org ${id}`,
    organizationDomain: `${id}.com.br`,
    apolloOrgId: `org-${id}`,
  };
}

/** pages: array of pages, each an array of hits. */
function fakeApollo(pages: ApolloPersonHit[][]) {
  const matchPerson = vi.fn(async (id: string) => person(id));
  const searchPeople = vi.fn(async (q: { page: number }) => ({
    hits: pages[q.page - 1] ?? [],
    totalPages: pages.length,
  }));
  return { client: { matchPerson, searchPeople } as unknown as ApolloClient, matchPerson, searchPeople };
}

async function seedUser(email: string) {
  await db.doc(`users/${email}`).set({
    email,
    uid: null,
    name: email,
    active: true,
    inRotation: true,
    rotationWeight: 1,
    maxActiveLeads: 200,
    activeLeadCount: 0,
    channelsConnected: false,
    createdAt: Timestamp.fromDate(NOW),
  });
}

async function setSettings(over: Record<string, unknown>) {
  await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"], ...over });
}

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  await setSettings({ dailyLeadTarget: 3 });
  await seedUser("a@startrh.io");
  await seedUser("b@startrh.io");
});

const ids = (from: number, n: number) => Array.from({ length: n }, (_, i) => `p${from + i}`);

describe("runAutoSearch", () => {
  it("stops at the daily target", async () => {
    const { client } = fakeApollo([ids(1, 5).map((i) => hit(i)), ids(6, 5).map((i) => hit(i))]);
    const r = await runAutoSearch(NOW, client);
    expect(r).toEqual({ created: 3, stoppedBy: "target" });
    expect((await db.collection("contacts").get()).size).toBe(3);
  });

  it("stops when the credit cap is exhausted", async () => {
    await setSettings({ dailyLeadTarget: 5, monthlyCreditCap: 2, phoneReserve: 0 });
    const { client } = fakeApollo([ids(1, 5).map((i) => hit(i))]);
    const r = await runAutoSearch(NOW, client);
    expect(r).toEqual({ created: 2, stoppedBy: "budget" });
  });

  it("second run resumes at the next page", async () => {
    const { client, searchPeople } = fakeApollo([
      ids(1, 3).map((i) => hit(i)),
      ids(4, 3).map((i) => hit(i)),
    ]);
    await runAutoSearch(NOW, client);
    expect((await db.doc("system/apolloCursor").get()).data()).toMatchObject({ page: 2 });
    searchPeople.mockClear();
    await setSettings({ dailyLeadTarget: 6 });
    const r = await runAutoSearch(NOW, client);
    expect(r.created).toBe(3);
    expect(searchPeople.mock.calls[0]![0]).toMatchObject({ page: 2, perPage: 100 });
  });

  it("restarts at page 1 when criteria change", async () => {
    const { client, searchPeople } = fakeApollo([ids(1, 3).map((i) => hit(i)), ids(4, 3).map((i) => hit(i))]);
    await runAutoSearch(NOW, client);
    await setSettings({
      dailyLeadTarget: 6,
      apolloCriteria: { ...DEFAULT_SETTINGS.apolloCriteria, industries: ["x"] },
    });
    searchPeople.mockClear();
    await runAutoSearch(NOW, client);
    expect(searchPeople.mock.calls[0]![0]).toMatchObject({ page: 1 });
  });

  it("skips hasEmail=false without calling matchPerson", async () => {
    const { client, matchPerson } = fakeApollo([[hit("n1", false), hit("p1"), hit("n2", false)]]);
    const r = await runAutoSearch(NOW, client);
    expect(matchPerson).toHaveBeenCalledTimes(1);
    expect(matchPerson).toHaveBeenCalledWith("p1");
    expect(r).toEqual({ created: 1, stoppedBy: "exhausted" });
  });

  it("hasEmail=false with a direct-phone signal is matched, ingested and its phone requested", async () => {
    const lo = { ...hit("n1", false), hasDirectPhone: true };
    const { client, matchPerson } = fakeApollo([[lo, hit("n2", false)]]);
    matchPerson.mockImplementation(async (id: string) => ({ ...person(id), email: null, emailStatus: null }));
    const requestPhone = vi.fn(async () => ({}));
    const r = await runAutoSearch(NOW, client, { phone: { apollo: { requestPhone }, token: "t", webhookBaseUrl: "http://x" } });
    expect(r).toEqual({ created: 1, stoppedBy: "exhausted" });
    expect(matchPerson).toHaveBeenCalledTimes(1);
    expect(matchPerson).toHaveBeenCalledWith("n1");
    expect(requestPhone).toHaveBeenCalledTimes(1);
    expect((await db.doc("contacts/apollo-n1").get()).data()).toMatchObject({ email: null });
  });

  it("exhausted pages reset the cursor to page 1", async () => {
    const { client } = fakeApollo([[hit("p1")]]);
    const r = await runAutoSearch(NOW, client);
    expect(r).toEqual({ created: 1, stoppedBy: "exhausted" });
    expect((await db.doc("system/apolloCursor").get()).data()).toMatchObject({ page: 1 });
  });

  it("stops when no owner is available", async () => {
    await db.doc("users/a@startrh.io").delete();
    await db.doc("users/b@startrh.io").delete();
    const { client } = fakeApollo([[hit("p1")]]);
    const r = await runAutoSearch(NOW, client);
    expect(r).toEqual({ created: 0, stoppedBy: "no_owner" });
  });

  it("notifies the masters once per day per stop reason", async () => {
    await db.doc("users/a@startrh.io").delete();
    await db.doc("users/b@startrh.io").delete();
    const notes = async () =>
      (await db.collection("notifications").where("kind", "==", "search_stopped").get()).docs.map((d) => d.data());
    await runAutoSearch(NOW, fakeApollo([[hit("p1")]]).client);
    await runAutoSearch(NOW, fakeApollo([[hit("p2")]]).client);
    expect(await notes()).toEqual([
      expect.objectContaining({
        to: "master@startrh.io",
        message: "Busca automática parada: nenhum SDR disponível no rodízio",
        read: false,
      }),
    ]);

    await seedUser("a@startrh.io");
    await setSettings({ dailyLeadTarget: 5, monthlyCreditCap: 1, phoneReserve: 0 });
    await runAutoSearch(NOW, fakeApollo([ids(10, 3).map((i) => hit(i))]).client);
    await runAutoSearch(NOW, fakeApollo([ids(20, 3).map((i) => hit(i))]).client);
    const msgs = (await notes()).map((n) => n.message).sort();
    expect(msgs).toEqual([
      "Busca automática parada: nenhum SDR disponível no rodízio",
      "Busca automática parada: teto de créditos atingido",
    ]);

    // Next day: notified again.
    await runAutoSearch(new Date("2026-12-11T15:00:00Z"), fakeApollo([ids(30, 3).map((i) => hit(i))]).client);
    expect(await notes()).toHaveLength(3);
  });

  it("daily target is per day across runs; next day starts again", async () => {
    const { client } = fakeApollo([ids(1, 20).map((i) => hit(i))]);
    expect(await runAutoSearch(NOW, client)).toEqual({ created: 3, stoppedBy: "target" });
    expect(await runAutoSearch(NOW, client)).toEqual({ created: 0, stoppedBy: "target" });
    expect((await db.collection("contacts").get()).size).toBe(3);
    const r = await runAutoSearch(new Date("2026-12-11T15:00:00Z"), client);
    expect(r).toEqual({ created: 3, stoppedBy: "target" });
    expect((await db.collection("contacts").get()).size).toBe(6);
  });

  it("an Apollo error keeps the cursor and created leads, and is rethrown", async () => {
    await setSettings({ dailyLeadTarget: 10 });
    const { client, searchPeople } = fakeApollo([ids(1, 2).map((i) => hit(i))]);
    searchPeople.mockImplementation(async (q: { page: number }) => {
      if (q.page === 2) throw new ApolloError(500, "boom");
      return { hits: ids(1, 2).map((i) => hit(i)), totalPages: 5 };
    });
    await expect(runAutoSearch(NOW, client)).rejects.toBeInstanceOf(ApolloError);
    expect((await db.doc("system/apolloCursor").get()).data()).toMatchObject({ page: 2, createdToday: 2 });
    expect((await db.collection("contacts").get()).size).toBe(2);
    expect((await db.doc("system/apolloRun").get()).exists).toBe(false);
  });

  it("stops with time when the time budget is used up and saves the cursor", async () => {
    await setSettings({ dailyLeadTarget: 10 });
    const { client, matchPerson } = fakeApollo([ids(1, 3).map((i) => hit(i)), ids(4, 3).map((i) => hit(i))]);
    let t = 0;
    const clock = () => {
      t += 100;
      return t;
    };
    const r = await runAutoSearch(NOW, client, { clock, timeBudgetMs: 350 });
    expect(r.stoppedBy).toBe("time");
    expect(matchPerson.mock.calls.length).toBeLessThan(6);
    expect((await db.doc("system/apolloCursor").get()).data()).toMatchObject({ page: 1 });
  });

  it("a held lease means busy with no Apollo calls; an expired one is taken over", async () => {
    const { client, searchPeople } = fakeApollo([[hit("p1")]]);
    await db.doc("system/apolloRun").set({
      holder: "other",
      expiresAt: Timestamp.fromMillis(NOW.getTime() + 5 * 60_000),
    });
    expect(await runAutoSearch(NOW, client)).toEqual({ created: 0, stoppedBy: "busy" });
    expect(searchPeople).not.toHaveBeenCalled();
    await db.doc("system/apolloRun").set({
      holder: "other",
      expiresAt: Timestamp.fromMillis(NOW.getTime() - 60_000),
    });
    expect((await runAutoSearch(NOW, client)).created).toBe(1);
    expect((await db.doc("system/apolloRun").get()).exists).toBe(false);
  });
});
