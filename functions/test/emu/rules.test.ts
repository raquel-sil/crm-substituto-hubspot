import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";

let env: RulesTestEnvironment;

const sdr = () =>
  env.authenticatedContext("u1", { email: "ana@startrh.io", email_verified: true, role: "sdr" }).firestore();
const master = () =>
  env
    .authenticatedContext("u2", { email: "comercial@startrh.io", email_verified: true, role: "master" })
    .firestore();
const outsider = () =>
  env.authenticatedContext("u3", { email: "ana@gmail.com", email_verified: true, role: "sdr" }).firestore();
const unverified = () =>
  env.authenticatedContext("u4", { email: "bob@startrh.io", email_verified: false, role: "sdr" }).firestore();

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-startrh",
    firestore: {
      rules: readFileSync(resolve(__dirname, "../../../firestore.rules"), "utf8"),
      host: "127.0.0.1",
      port: 8080,
    },
  });
  await env.withSecurityRulesDisabled(async (ctx) => {
    const d = ctx.firestore();
    await d.doc("companies/x").set({ name: "X" });
    await d.doc("contacts/c1").set({ name: "C" });
    await d.doc("deals/d1").set({ name: "D" });
    await d.doc("contacts/c1/history/note_1").set({ body: "n" });
    await d.doc("config/settings").set({ a: 1 });
    await d.doc("users/ana@startrh.io").set({ email: "ana@startrh.io" });
    await d.doc("users/outro@startrh.io").set({ email: "outro@startrh.io" });
    await d.doc("notifications/n1").set({ to: "ana@startrh.io" });
    await d.doc("notifications/n2").set({ to: "outro@startrh.io" });
    await d.doc("creditUsage/2026-12").set({ emailSpent: 1 });
    await d.doc("domainJobs/j1").set({ uploaderEmail: "ana@startrh.io" });
    await d.doc("domainJobs/j2").set({ uploaderEmail: "outro@startrh.io" });
    await d.doc("hubspotImports/h1").set({ a: 1 });
    await d.doc("system/s").set({ a: 1 });
    await d.doc("doNotContact/d").set({ a: 1 });
    for (const c of ["cadences/c1", "cadences/c1/versions/1", "enrollments/e1", "interactions/i1", "sdrTasks/t1", "replyAlerts/r1", "sentMessages/m1"]) {
      await d.doc(c).set({ ownerEmail: "outro@startrh.io" });
    }
    await d.doc("unipileAccounts/a1").set({ ownerEmail: "ana@startrh.io" });
    await d.doc("unipileAccounts/a2").set({ ownerEmail: "outro@startrh.io" });
    await d.doc("accountUsage/u1").set({ a: 1 });
    await d.doc("webhookEvents/w1").set({ a: 1 });
  });
});

afterAll(async () => {
  await env?.cleanup();
});

describe("firestore rules", () => {
  it("SDR reads companies, contacts, settings", async () => {
    await assertSucceeds(sdr().doc("companies/x").get());
    await assertSucceeds(sdr().doc("contacts/c1").get());
    await assertSucceeds(sdr().doc("config/settings").get());
  });
  it("deals and contact history: signed-in read, signed-out denied", async () => {
    for (const p of ["deals/d1", "contacts/c1/history/note_1"]) {
      await assertSucceeds(sdr().doc(p).get());
      await assertFails(env.unauthenticatedContext().firestore().doc(p).get());
      await assertFails(outsider().doc(p).get());
      await assertFails(sdr().doc(p).set({ x: 1 }));
    }
  });
  it("SDR cannot write", async () => {
    await assertFails(sdr().doc("companies/x").set({ name: "Y" }));
    await assertFails(sdr().doc("companies/new").set({ name: "Y" }));
    await assertFails(master().doc("companies/x").set({ name: "Y" }));
    await assertFails(master().doc("users/ana@startrh.io").delete());
  });
  it("users: own only, master all", async () => {
    await assertSucceeds(sdr().doc("users/ana@startrh.io").get());
    await assertFails(sdr().doc("users/outro@startrh.io").get());
    await assertSucceeds(master().doc("users/outro@startrh.io").get());
  });
  it("notifications: only recipient", async () => {
    await assertSucceeds(sdr().doc("notifications/n1").get());
    await assertFails(sdr().doc("notifications/n2").get());
  });
  it("creditUsage, hubspotImports, system, doNotContact: master only", async () => {
    for (const p of ["creditUsage/2026-12", "hubspotImports/h1", "system/s", "doNotContact/d"]) {
      await assertFails(sdr().doc(p).get());
      await assertSucceeds(master().doc(p).get());
    }
  });
  it("domainJobs: own for SDR, all for master", async () => {
    await assertSucceeds(sdr().doc("domainJobs/j1").get());
    await assertFails(sdr().doc("domainJobs/j2").get());
    await assertSucceeds(master().doc("domainJobs/j2").get());
  });
  it("phase 2: team-visible collections readable by any SDR, never writable", async () => {
    const paths = ["cadences/c1", "cadences/c1/versions/1", "enrollments/e1", "interactions/i1", "sdrTasks/t1", "replyAlerts/r1", "sentMessages/m1"];
    for (const p of paths) {
      await assertSucceeds(sdr().doc(p).get());
      await assertFails(outsider().doc(p).get());
      await assertFails(sdr().doc(p).set({ x: 1 }));
      await assertFails(master().doc(p).set({ x: 1 }));
    }
  });
  it("phase 2: unipileAccounts own or master; accountUsage/webhookEvents master only", async () => {
    await assertSucceeds(sdr().doc("unipileAccounts/a1").get());
    await assertFails(sdr().doc("unipileAccounts/a2").get());
    await assertSucceeds(master().doc("unipileAccounts/a2").get());
    await assertFails(master().doc("unipileAccounts/a1").set({ x: 1 }));
    for (const p of ["accountUsage/u1", "webhookEvents/w1"]) {
      await assertFails(sdr().doc(p).get());
      await assertSucceeds(master().doc(p).get());
      await assertFails(master().doc(p).set({ x: 1 }));
    }
  });
  it("non-domain or unverified users read nothing", async () => {
    for (const p of ["companies/x", "contacts/c1", "config/settings", "users/ana@startrh.io", "creditUsage/2026-12"]) {
      await assertFails(outsider().doc(p).get());
      await assertFails(unverified().doc(p).get());
    }
  });
});
