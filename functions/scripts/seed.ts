/**
 * Seeds sample data into the Firestore emulator.
 * Usage (emulators running): npx tsx functions/scripts/seed.ts
 */
import { initializeApp } from "firebase-admin/app";
import { Timestamp, getFirestore } from "firebase-admin/firestore";
import type { CadenceStep, InteractionKind } from "@crm/shared";
import { describeInteraction, type InteractionDetails } from "../src/domain/interactionText";

process.env.FIRESTORE_EMULATOR_HOST ??= "127.0.0.1:8080";
initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-startrh" });
const db = getFirestore();
const now = Timestamp.now();

const ANA = "ana@startrh.io";
const BRUNO = "bruno@startrh.io";
const MASTER = "comercial@startrh.io";
const minutesAgo = (m: number) => Timestamp.fromMillis(now.toMillis() - m * 60_000);
const minutesAhead = (m: number) => minutesAgo(-m);

const ENROLLMENT_ACTIVE = "enr_demo1";
const ENROLLMENT_REPLIED = "enr_demo2";
const ENROLLMENT_ESCALATED = "enr_demo3";
const CADENCE_ID = "cad_demo";

const DEMO_STEPS: CadenceStep[] = [
  { channel: "email", delayBusinessDays: 0, subject: "{{primeiro_nome}}, uma ideia para o RH da {{empresa}}", body: "Olá {{primeiro_nome}}, sou {{sdr_nome}} da StartRH. Posso te mostrar como reduzimos o tempo de contratação?" },
  { channel: "linkedin_invite", delayBusinessDays: 1, body: "" },
  { channel: "email", delayBusinessDays: 3, subject: "Re: uma ideia para o RH da {{empresa}}", body: "{{primeiro_nome}}, voltando ao assunto: faz sentido conversarmos 15 minutos?", threadWithPrevious: true },
  { channel: "call", delayBusinessDays: 2, body: "Ligar para {{nome}} ({{cargo}}) e oferecer uma conversa rápida." },
  { channel: "linkedin_message", delayBusinessDays: 2, body: "Oi {{primeiro_nome}}, tentei falar por e-mail e telefone. Podemos marcar um papo?" },
  { channel: "email", delayBusinessDays: 4, subject: "Último contato, {{primeiro_nome}}", body: "{{primeiro_nome}}, não quero ser inconveniente. Se não for o momento, sem problemas." },
  { channel: "task", delayBusinessDays: 5, body: "Revisar a conta {{empresa}} e decidir se vale uma nova abordagem." },
];

type SeedInteraction = {
  id: string;
  kind: InteractionKind;
  channel: "email" | "linkedin" | "phone" | "system";
  contactId: string;
  companyDomain: string;
  ownerEmail: string;
  enrollmentId: string;
  minutesAgo: number;
  details?: InteractionDetails;
  weak?: boolean;
  suspectedBot?: boolean;
};

/** Phase 2 demo: a 7-step cadence, enrollments, interactions, an open SdrTask and reply alerts. */
async function seedEngine() {
  const cadenceName = "Prospecção RH (exemplo)";
  await db.doc(`cadences/${CADENCE_ID}`).set({
    name: cadenceName,
    createdBy: MASTER,
    status: "active",
    currentVersion: 1,
    createdAt: now,
    updatedAt: now,
  });
  await db.doc(`cadences/${CADENCE_ID}/versions/1`).set({ version: 1, steps: DEMO_STEPS, createdAt: now });

  const enrollment = (contactId: string, companyDomain: string, ownerEmail: string, over: Record<string, unknown>) => ({
    contactId,
    companyDomain,
    ownerEmail,
    cadenceId: CADENCE_ID,
    cadenceName,
    version: 1,
    oooResumes: 0,
    pauseReason: null,
    resumeAt: null,
    nextRunAt: null,
    endReason: null,
    enrolledBy: ownerEmail,
    createdAt: minutesAgo(60 * 24 * 6),
    updatedAt: now,
    ...over,
  });
  // Rui: active, parked on step 3 (a call) waiting for the SDR task below.
  await db.doc(`enrollments/${ENROLLMENT_ACTIVE}`).set(
    enrollment("c6", "delta.com.br", MASTER, { stepIndex: 3, status: "active" }),
  );
  // Sofia and Pedro answered, so their enrollments are stopped with endReason 'resposta'.
  await db.doc(`enrollments/${ENROLLMENT_REPLIED}`).set(
    enrollment("c7", "delta.com.br", MASTER, { stepIndex: 0, status: "stopped", endReason: "resposta" }),
  );
  await db.doc(`enrollments/${ENROLLMENT_ESCALATED}`).set(
    enrollment("c8", "acme.com.br", ANA, { stepIndex: 1, status: "stopped", endReason: "resposta" }),
  );

  const day = 60 * 24;
  const R = ENROLLMENT_ACTIVE;
  const interactions: SeedInteraction[] = [
    { id: "seed_i01", kind: "email_sent", channel: "email", contactId: "c6", companyDomain: "delta.com.br", ownerEmail: MASTER, enrollmentId: R, minutesAgo: day * 6, details: { cadenceName, emailNumber: 1 } },
    { id: "seed_i02", kind: "email_opened", channel: "email", contactId: "c6", companyDomain: "delta.com.br", ownerEmail: MASTER, enrollmentId: R, minutesAgo: day * 6 - 90, details: { cadenceName, emailNumber: 1 }, weak: true },
    { id: "seed_i03", kind: "link_clicked", channel: "email", contactId: "c6", companyDomain: "delta.com.br", ownerEmail: MASTER, enrollmentId: R, minutesAgo: day * 6 - 120, details: { emailNumber: 1, link: "site-startrh" } },
    { id: "seed_i04", kind: "link_clicked", channel: "email", contactId: "c6", companyDomain: "delta.com.br", ownerEmail: MASTER, enrollmentId: R, minutesAgo: day * 6 - 121, details: { emailNumber: 1, link: "agenda" }, weak: true, suspectedBot: true },
    { id: "seed_i05", kind: "invite_sent", channel: "linkedin", contactId: "c6", companyDomain: "delta.com.br", ownerEmail: MASTER, enrollmentId: R, minutesAgo: day * 5 },
    { id: "seed_i06", kind: "invite_accepted", channel: "linkedin", contactId: "c6", companyDomain: "delta.com.br", ownerEmail: MASTER, enrollmentId: R, minutesAgo: day * 4 },
    { id: "seed_i07", kind: "email_sent", channel: "email", contactId: "c6", companyDomain: "delta.com.br", ownerEmail: MASTER, enrollmentId: R, minutesAgo: day * 2, details: { cadenceName, emailNumber: 2 } },
    { id: "seed_i08", kind: "call_task_created", channel: "system", contactId: "c6", companyDomain: "delta.com.br", ownerEmail: MASTER, enrollmentId: R, minutesAgo: 30, details: { taskKind: "call" } },
    { id: "seed_i09", kind: "email_sent", channel: "email", contactId: "c7", companyDomain: "delta.com.br", ownerEmail: MASTER, enrollmentId: ENROLLMENT_REPLIED, minutesAgo: day + 10, details: { cadenceName, emailNumber: 1 } },
    { id: "seed_i10", kind: "email_replied", channel: "email", contactId: "c7", companyDomain: "delta.com.br", ownerEmail: MASTER, enrollmentId: ENROLLMENT_REPLIED, minutesAgo: 45 },
    { id: "seed_i11", kind: "invite_sent", channel: "linkedin", contactId: "c8", companyDomain: "acme.com.br", ownerEmail: ANA, enrollmentId: ENROLLMENT_ESCALATED, minutesAgo: day * 3 },
    { id: "seed_i12", kind: "linkedin_replied", channel: "linkedin", contactId: "c8", companyDomain: "acme.com.br", ownerEmail: ANA, enrollmentId: ENROLLMENT_ESCALATED, minutesAgo: day * 2 },
  ];
  for (const i of interactions) {
    const suspectedBot = i.suspectedBot ?? false;
    await db.doc(`interactions/${i.id}`).set({
      at: minutesAgo(i.minutesAgo),
      kind: i.kind,
      channel: i.channel,
      contactId: i.contactId,
      companyDomain: i.companyDomain,
      ownerEmail: i.ownerEmail,
      enrollmentId: i.enrollmentId,
      description: describeInteraction(i.kind, { ...i.details, suspectedBot }),
      weak: i.weak ?? false,
      suspectedBot,
    });
  }

  // sdrTasks/{enrollmentId}_{stepIndex}, as createSdrTask writes it.
  await db.doc(`sdrTasks/${ENROLLMENT_ACTIVE}_3`).set({
    ownerEmail: MASTER,
    contactId: "c6",
    companyDomain: "delta.com.br",
    enrollmentId: ENROLLMENT_ACTIVE,
    stepIndex: 3,
    kind: "call",
    instructions: "Ligar para Rui Martins (Diretor de Pessoas) e oferecer uma conversa rápida.",
    dueAt: minutesAgo(30),
    status: "open",
    note: null,
    doneAt: null,
  });

  // Dummy Unipile accounts (status ok) so the alerts' accountIds resolve. Sending still fails at the
  // Unipile call (dummy credentials): the pop-up then shows the pt-BR error.
  const accounts: Array<[string, string, "LINKEDIN" | "GOOGLE", string]> = [
    ["acc_seed_mail", MASTER, "GOOGLE", "Comercial (e-mail)"],
    ["acc_seed_master_linkedin", MASTER, "LINKEDIN", "Comercial (LinkedIn)"],
    ["acc_seed_linkedin", ANA, "LINKEDIN", "Ana (LinkedIn)"],
    ["acc_seed_ana_mail", ANA, "GOOGLE", "Ana (e-mail)"],
  ];
  for (const [accountId, ownerEmail, provider, displayName] of accounts) {
    await db.doc(`unipileAccounts/${accountId}`).set({
      accountId,
      ownerEmail,
      provider,
      status: "ok",
      providerUserId: provider === "LINKEDIN" ? `seed-li-${accountId}` : null,
      displayName,
      nextActionAt: null,
      updatedAt: now,
    });
  }

  const alert = (over: Record<string, unknown>) => ({
    subject: null,
    chatId: null,
    category: "real",
    status: "pending",
    escalatedAt: null,
    handledBy: null,
    handledAt: null,
    ...over,
  });
  // Pending alert on the master's own contact (shows in the pop-up).
  await db.doc("replyAlerts/seed_reply_sofia").set(
    alert({
      ownerEmail: MASTER,
      contactId: "c7",
      companyDomain: "delta.com.br",
      enrollmentId: ENROLLMENT_REPLIED,
      channel: "email",
      accountId: "acc_seed_mail",
      text: "Oi! Tenho interesse sim. Podemos conversar na quinta à tarde?",
      subject: "Re: uma ideia para o RH da Delta Soluções",
      inboundId: "seed_inbound_sofia",
      deadlineAt: minutesAhead(60 * 3),
      createdAt: minutesAgo(45),
    }),
  );
  // Escalated alert of an SDR (shows in the master's escalated band).
  await db.doc("replyAlerts/seed_reply_pedro").set(
    alert({
      ownerEmail: ANA,
      contactId: "c8",
      companyDomain: "acme.com.br",
      enrollmentId: ENROLLMENT_ESCALATED,
      channel: "linkedin",
      accountId: "acc_seed_linkedin",
      text: "Obrigado pelo convite. Me conta mais sobre o que vocês fazem?",
      chatId: "chat_seed_pedro",
      inboundId: "seed_inbound_pedro",
      deadlineAt: minutesAgo(60 * 20),
      escalatedAt: minutesAgo(60 * 2),
      createdAt: minutesAgo(day * 2),
    }),
  );
}

async function main() {
  for (const [email, name] of [
    [ANA, "Ana"],
    [BRUNO, "Bruno"],
    ["comercial@startrh.io", "Comercial"],
  ]) {
    await db.doc(`users/${email}`).set({
      email,
      uid: null,
      name,
      active: true,
      inRotation: email !== "comercial@startrh.io",
      rotationWeight: 1,
      maxActiveLeads: 50,
      activeLeadCount: 0,
      channelsConnected: true,
      createdAt: now,
    });
  }

  const companies = [
    { domain: "acme.com.br", name: "Acme Ltda", ownerEmail: ANA, source: "apollo_auto" },
    { domain: "beta.com", name: "Beta Tecnologia", ownerEmail: BRUNO, source: "domain_list" },
    { domain: "gama.io", name: "Gama Serviços", ownerEmail: null, source: "hubspot" },
    { domain: "delta.com.br", name: "Delta Soluções", ownerEmail: MASTER, source: "domain_list" },
  ] as const;
  for (const c of companies) {
    await db.doc(`companies/${c.domain}`).set({
      ...c,
      nameLower: c.name.toLowerCase(),
      apolloOrgId: null,
      hubspotId: c.source === "hubspot" ? "hs-1" : null,
      ownershipAnchorAt: c.ownerEmail ? now : null,
      activeCadenceCount: c.domain === "delta.com.br" ? 1 : 0,
      openDealCount: c.domain === "acme.com.br" ? 1 : 0,
      allContactsDisqualified: false,
      createdAt: now,
      updatedAt: now,
    });
  }

  const contacts = [
    { id: "c1", companyDomain: "acme.com.br", firstName: "Maria", lastName: "Souza", title: "Diretora de RH", email: "maria@acme.com.br", linkedinSlug: "maria-souza", ownerEmail: ANA, cadenceBlocked: null },
    { id: "c2", companyDomain: "acme.com.br", firstName: "João", lastName: "Lima", title: "Analista", email: "joao@acme.com.br", linkedinSlug: null, ownerEmail: ANA, cadenceBlocked: "exterior" },
    { id: "c3", companyDomain: "acme.com.br", firstName: "Paula", lastName: "Reis", title: "Gerente", email: null, linkedinSlug: "paula-reis", ownerEmail: ANA, cadenceBlocked: "hubspot_sequence" },
    { id: "c4", companyDomain: "beta.com", firstName: "Carlos", lastName: "Dias", title: "CEO", email: "carlos@beta.com", linkedinSlug: null, ownerEmail: BRUNO, cadenceBlocked: "nao_contatar" },
    { id: "c5", companyDomain: "gama.io", firstName: "Lia", lastName: "Alves", title: "RH", email: "lia@gama.io", linkedinSlug: null, ownerEmail: BRUNO, cadenceBlocked: "localizacao_desconhecida" },
    // Phase 2 demo contacts (see seedEngine).
    { id: "c6", companyDomain: "delta.com.br", firstName: "Rui", lastName: "Martins", title: "Diretor de Pessoas", email: "rui@delta.com.br", linkedinSlug: "rui-martins", ownerEmail: MASTER, cadenceBlocked: null },
    { id: "c7", companyDomain: "delta.com.br", firstName: "Sofia", lastName: "Prado", title: "Gerente de RH", email: "sofia@delta.com.br", linkedinSlug: null, ownerEmail: MASTER, cadenceBlocked: null },
    { id: "c8", companyDomain: "acme.com.br", firstName: "Pedro", lastName: "Nunes", title: "Coordenador de RH", email: null, linkedinSlug: "pedro-nunes", ownerEmail: ANA, cadenceBlocked: null },
  ] as const;
  for (const { id, ...c } of contacts) {
    await db.doc(`contacts/${id}`).set({
      ...c,
      linkedinProviderId: null,
      activeEnrollmentId: id === "c6" ? ENROLLMENT_ACTIVE : null,
      phone: null,
      phoneRequestedAt: null,
      emailStatus: null,
      country: "BR",
      apolloPersonId: null,
      apolloPersonIds: [],
      hubspotId: null,
      status: "novo",
      source: "apollo_auto",
      notes: "",
      createdAt: now,
    });
  }

  await db.doc("deals/d1").set({
    hubspotId: "hs-d1",
    name: "Acme - Plano anual",
    amount: 24000,
    hubspotStage: "Negociação",
    ownerEmail: ANA,
    companyDomain: "acme.com.br",
    contactIds: ["c1"],
    source: "hubspot",
    updatedAt: now,
  });

  await db.doc("contacts/c1/history/note_1").set({
    type: "note",
    occurredAt: Timestamp.fromDate(new Date("2026-10-01T12:00:00Z")),
    body: "Primeira conversa sobre o plano de benefícios.",
    hubspotId: "1",
  });
  await db.doc("contacts/c1/history/email_2").set({
    type: "email",
    occurredAt: Timestamp.fromDate(new Date("2026-11-05T12:00:00Z")),
    body: "Proposta enviada por e-mail.",
    hubspotId: "2",
  });

  await seedEngine();

  console.log("Seed concluído.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
