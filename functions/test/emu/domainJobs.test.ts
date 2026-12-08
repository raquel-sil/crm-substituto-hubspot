import { beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS } from "@crm/shared";
import { db } from "../../src/services/firestore";
import { createDomainJob, processDomain } from "../../src/jobs/domainJobs";
import type { ApolloClient, ApolloPersonFull, ApolloPersonHit } from "../../src/integrations/apollo";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
const NOW = new Date("2026-12-10T15:00:00Z");

function hit(id: string, domain: string): ApolloPersonHit {
  return {
    id,
    firstName: "Ana",
    title: "CEO",
    organizationName: `Org ${domain}`,
    organizationDomain: domain,
    apolloOrgId: `org-${domain}`,
    hasEmail: true,
    hasDirectPhone: false,
  };
}

function person(id: string, domain: string): ApolloPersonFull {
  return {
    id,
    firstName: "Ana",
    lastName: "Silva",
    title: "CEO",
    email: `${id}@${domain}`,
    emailStatus: "verified",
    linkedinUrl: `https://www.linkedin.com/in/${id}`,
    country: "Brazil",
    organizationName: `Org ${domain}`,
    organizationDomain: domain,
    apolloOrgId: `org-${domain}`,
  };
}

/** byDomain: hits per domain. */
function fakeApollo(byDomain: Record<string, string[]>) {
  const matchPerson = vi.fn(async (id: string) => {
    const domain = Object.keys(byDomain).find((d) => byDomain[d]!.includes(id))!;
    return person(id, domain);
  });
  const searchPeople = vi.fn(async (q: { domains?: string[] }) => ({
    hits: (byDomain[q.domains![0]!] ?? []).map((id) => hit(id, q.domains![0]!)),
    totalPages: 1,
  }));
  return { client: { matchPerson, searchPeople } as unknown as ApolloClient, matchPerson, searchPeople };
}

async function seedUser(email: string, active = true) {
  await db.doc(`users/${email}`).set({
    email,
    uid: null,
    name: email,
    active,
    inRotation: true,
    rotationWeight: 1,
    maxActiveLeads: 200,
    activeLeadCount: 0,
    channelsConnected: false,
    createdAt: Timestamp.fromDate(NOW),
  });
}

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"] });
  await seedUser("a@startrh.io");
  await seedUser("b@startrh.io");
});

const job = async (id: string) => (await db.doc(`domainJobs/${id}`).get()).data()!;

describe("createDomainJob", () => {
  it("stores the job and enqueues one task per domain", async () => {
    const enqueue = vi.fn(async () => {});
    const { jobId } = await createDomainJob("A@startrh.io", "acme.com.br\nbeta.com.br\nxx", enqueue);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledWith({ jobId, domain: "acme.com.br" });
    expect(await job(jobId)).toMatchObject({
      uploaderEmail: "a@startrh.io",
      domains: ["acme.com.br", "beta.com.br"],
      invalid: ["xx"],
      status: "queued",
      results: {},
    });
  });

  it("rejects more than 200 domains", async () => {
    const raw = Array.from({ length: 201 }, (_, i) => `d${i}.com.br`).join("\n");
    await expect(createDomainJob("a@startrh.io", raw, async () => {})).rejects.toMatchObject({
      code: "invalid-argument",
    });
  });

  it("rejects missing or inactive uploaders", async () => {
    await seedUser("off@startrh.io", false);
    for (const e of ["off@startrh.io", "ghost@startrh.io"]) {
      await expect(createDomainJob(e, "acme.com.br", async () => {})).rejects.toMatchObject({
        code: "permission-denied",
      });
    }
  });
});

describe("processDomain", () => {
  it("searches by titles and domain only (no employee-range or industry filters)", async () => {
    await db.doc("config/settings").set({
      ...DEFAULT_SETTINGS,
      masterEmails: ["master@startrh.io"],
      apolloCriteria: { personTitles: ["CHRO"], employeeRanges: ["51,200"], industries: ["software"] },
    });
    const { jobId } = await createDomainJob("a@startrh.io", "acme.com.br", async () => {});
    const { client, searchPeople } = fakeApollo({ "acme.com.br": [] });
    await processDomain(jobId, "acme.com.br", client, NOW);
    expect(searchPeople).toHaveBeenCalledWith({
      personTitles: ["CHRO"],
      employeeRanges: [],
      industries: [],
      domains: ["acme.com.br"],
      page: 1,
      perPage: 10,
    });
  });

  it("completes a 2-domain job with results and one notification", async () => {
    const { jobId } = await createDomainJob("a@startrh.io", "acme.com.br\nbeta.com.br", async () => {});
    const { client } = fakeApollo({ "acme.com.br": ["p1", "p2"], "beta.com.br": ["p3"] });
    await processDomain(jobId, "acme.com.br", client, NOW);
    expect((await job(jobId)).status).toBe("running");
    await processDomain(jobId, "beta.com.br", client, NOW);
    const j = await job(jobId);
    expect(j.status).toBe("done");
    expect(j.results["acme.com.br"]).toEqual({ created: 2, skipped: 0, previousOwnerEmail: null, error: null });
    expect(j.results["beta.com.br"]).toMatchObject({ created: 1, skipped: 0, error: null });
    const notes = await db.collection("notifications").get();
    expect(notes.size).toBe(1);
    expect(notes.docs[0]!.data()).toMatchObject({ to: "a@startrh.io", kind: "domain_job_done", read: false });
    // duplicate delivery does not duplicate the notification
    await processDomain(jobId, "beta.com.br", client, NOW);
    expect((await db.collection("notifications").get()).size).toBe(1);
  });

  it("records the previous owner when the company belonged to another SDR", async () => {
    await db.doc("companies/acme.com.br").set({
      domain: "acme.com.br",
      name: "Acme",
      nameLower: "acme",
      apolloOrgId: null,
      hubspotId: null,
      ownerEmail: "b@startrh.io",
      ownershipAnchorAt: Timestamp.fromDate(new Date("2026-01-01T00:00:00Z")),
      activeCadenceCount: 0,
      openDealCount: 0,
      allContactsDisqualified: false,
      source: "apollo_auto",
      createdAt: Timestamp.fromDate(NOW),
      updatedAt: Timestamp.fromDate(NOW),
    });
    const { jobId } = await createDomainJob("a@startrh.io", "acme.com.br", async () => {});
    const { client } = fakeApollo({ "acme.com.br": ["p1"] });
    await processDomain(jobId, "acme.com.br", client, NOW);
    expect((await job(jobId)).results["acme.com.br"]).toMatchObject({
      created: 1,
      previousOwnerEmail: "b@startrh.io",
    });
  });

  it("stops the job on budget exhaustion and skips later domains without calling Apollo", async () => {
    await db.doc("config/settings").set({
      ...DEFAULT_SETTINGS,
      masterEmails: ["master@startrh.io"],
      monthlyCreditCap: 1,
      phoneReserve: 0,
    });
    const { jobId } = await createDomainJob("a@startrh.io", "acme.com.br\nbeta.com.br", async () => {});
    const { client, searchPeople } = fakeApollo({ "acme.com.br": ["p1", "p2"], "beta.com.br": ["p3"] });
    await processDomain(jobId, "acme.com.br", client, NOW);
    const j = await job(jobId);
    expect(j.status).toBe("stopped_budget");
    expect(j.results["acme.com.br"]).toMatchObject({ created: 1, skipped: 1 });
    searchPeople.mockClear();
    await processDomain(jobId, "beta.com.br", client, NOW);
    expect(searchPeople).not.toHaveBeenCalled();
    expect((await job(jobId)).status).toBe("stopped_budget");
    // credit alerts may exist, but never a domain_job_done
    const done = await db.collection("notifications").where("kind", "==", "domain_job_done").get();
    expect(done.size).toBe(0);
  });

  it("records the error and rethrows so the queue retries", async () => {
    const { jobId } = await createDomainJob("a@startrh.io", "acme.com.br", async () => {});
    const client = {
      searchPeople: vi.fn(async () => {
        throw new Error("boom");
      }),
    } as unknown as ApolloClient;
    await expect(processDomain(jobId, "acme.com.br", client, NOW)).rejects.toThrow("boom");
    const j = await job(jobId);
    expect(j.results["acme.com.br"]).toMatchObject({ error: "boom" });
    expect(j.status).toBe("running");
    // the retry succeeds and completes the job
    const { client: ok } = fakeApollo({ "acme.com.br": ["p1"] });
    await processDomain(jobId, "acme.com.br", ok, NOW);
    expect((await job(jobId)).status).toBe("done");
  });

  it("finishes the job as done with the error recorded when the last attempt fails", async () => {
    const { jobId } = await createDomainJob("a@startrh.io", "acme.com.br\nbeta.com.br", async () => {});
    const bad = {
      searchPeople: vi.fn(async () => {
        throw new Error("boom");
      }),
    } as unknown as ApolloClient;
    const { client } = fakeApollo({ "beta.com.br": ["p3"] });
    await processDomain(jobId, "acme.com.br", bad, NOW, true); // final failure: does not rethrow
    expect((await job(jobId)).status).toBe("running");
    await processDomain(jobId, "beta.com.br", client, NOW);
    const j = await job(jobId);
    expect(j.status).toBe("done");
    expect(j.results["acme.com.br"]).toMatchObject({ error: "boom", final: true });
    expect(j.results["beta.com.br"]).toMatchObject({ created: 1, error: null });
    const done = await db.collection("notifications").where("kind", "==", "domain_job_done").get();
    expect(done.size).toBe(1);
  });

  it("final failure of the last pending domain completes the job immediately", async () => {
    const { jobId } = await createDomainJob("a@startrh.io", "acme.com.br", async () => {});
    const bad = {
      searchPeople: vi.fn(async () => {
        throw new Error("boom");
      }),
    } as unknown as ApolloClient;
    await processDomain(jobId, "acme.com.br", bad, NOW, true);
    expect((await job(jobId)).status).toBe("done");
    const done = await db.collection("notifications").where("kind", "==", "domain_job_done").get();
    expect(done.size).toBe(1);
  });

  it("keeps created count and previous owner across a retry after partial progress", async () => {
    await db.doc("companies/acme.com.br").set({
      domain: "acme.com.br",
      name: "Acme",
      nameLower: "acme",
      apolloOrgId: null,
      hubspotId: null,
      ownerEmail: "b@startrh.io",
      ownershipAnchorAt: Timestamp.fromDate(new Date("2026-01-01T00:00:00Z")),
      activeCadenceCount: 0,
      openDealCount: 0,
      allContactsDisqualified: false,
      source: "apollo_auto",
      createdAt: Timestamp.fromDate(NOW),
      updatedAt: Timestamp.fromDate(NOW),
    });
    const { jobId } = await createDomainJob("a@startrh.io", "acme.com.br", async () => {});
    const { client } = fakeApollo({ "acme.com.br": ["p1", "p2"] });
    const flaky = {
      searchPeople: client.searchPeople,
      matchPerson: vi.fn(async (id: string) => {
        if (id === "p2") throw new Error("boom");
        return client.matchPerson(id);
      }),
    } as unknown as ApolloClient;
    await expect(processDomain(jobId, "acme.com.br", flaky, NOW)).rejects.toThrow("boom");
    await processDomain(jobId, "acme.com.br", client, NOW);
    const j = await job(jobId);
    expect(j.status).toBe("done");
    expect(j.results["acme.com.br"]).toMatchObject({
      created: 2,
      error: null,
      previousOwnerEmail: "b@startrh.io",
    });
  });
});
