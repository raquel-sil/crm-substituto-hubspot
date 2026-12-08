/** Structural Timestamp, compatible with firebase-admin and client SDK Timestamps. */
export interface Timestamp {
  seconds: number;
  nanoseconds: number;
  toDate(): Date;
}

export type Role = "sdr" | "master";

export type IngestSourceType = "apollo_auto" | "domain_list" | "hubspot";

/** users/{lowercase email} */
export interface UserDoc {
  email: string;
  uid: string | null;
  name: string;
  active: boolean;
  inRotation: boolean;
  rotationWeight: number;
  maxActiveLeads: number;
  activeLeadCount: number;
  channelsConnected: boolean;
  /** Set on HubSpot owner placeholders; the first sign-in puts them in rotation and clears it. */
  pendingFirstLogin?: boolean;
  createdAt: Timestamp;
}

/** companies/{domain} */
export interface Company {
  domain: string;
  name: string;
  nameLower: string;
  apolloOrgId: string | null;
  hubspotId: string | null;
  ownerEmail: string | null;
  ownershipAnchorAt: Timestamp | null;
  activeCadenceCount: number;
  openDealCount: number;
  allContactsDisqualified: boolean;
  source: IngestSourceType;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** contacts/{autoId} */
export interface Contact {
  companyDomain: string;
  firstName: string;
  lastName: string;
  title: string;
  email: string | null;
  emailStatus: string | null;
  linkedinSlug: string | null;
  country: string | null;
  apolloPersonId: string | null;
  /** Every Apollo id seen for this person (search hit id and match id, deduped). */
  apolloPersonIds: string[];
  hubspotId: string | null;
  /** Null for HubSpot contacts whose owner is not a @startrh.io user. */
  ownerEmail: string | null;
  status: "novo" | "desqualificado";
  cadenceBlocked:
    | null
    | "exterior"
    | "localizacao_desconhecida"
    | "hubspot_sequence"
    | "nao_contatar";
  source: IngestSourceType;
  notes: string;
  /** Unipile LinkedIn provider id, resolved lazily on the first LinkedIn step. */
  linkedinProviderId: string | null;
  activeEnrollmentId: string | null;
  phone: string | null;
  phoneRequestedAt: Timestamp | null;
  /** Set when the last Apollo phone request failed (claim is cleared so a later engagement retries). */
  phoneRequestError?: string | null;
  phoneRequestErrorAt?: Timestamp | null;
  createdAt: Timestamp;
}

/** doNotContact/{key} */
export interface DncEntry {
  key: string;
  reason: "negativa" | "descadastro" | "hubspot";
  createdAt: Timestamp;
}

/** creditUsage/{YYYY-MM} */
export interface CreditUsage {
  month: string;
  emailSpent: number;
  phoneSpent: number;
  warned80: boolean;
  warned100: boolean;
}

/** system/rotation */
export interface RotationState {
  current: Record<string, number>;
}

/** notifications/{autoId} */
export interface Notification {
  to: string;
  kind:
    | "credit_80"
    | "credit_100"
    | "import_done"
    | "import_failed"
    | "domain_job_done"
    | "search_stopped"
    | "account_disconnected"
    | "ooo_limit"
    | "reply_escalated"
    | "reply_received"
    | "tasks_overdue";
  message: string;
  read: boolean;
  createdAt: Timestamp;
}

export interface Settings {
  allowedDomain: string;
  masterEmails: string[];
  ownershipDays: number;
  timezone: string;
  monthlyCreditCap: number;
  creditWarnRatio: number;
  phoneReserve: number;
  creditCost: { email: number; phone: number };
  dailyLeadTarget: number;
  apolloCriteria: {
    personTitles: string[];
    employeeRanges: string[];
    industries: string[];
  };
  defaultRotationWeight: number;
  defaultMaxActiveLeads: number;
  requireConnectedChannels: boolean;
  hubspotSyncEnabled: boolean;
  hubspotDncLeadStatuses: string[];
  limits: {
    invitesPerDay: number;
    invitesPerWeek: number;
    messagesPerDay: number;
    commentsPerDay: number;
    profileViewsPerDay: number;
    emailsPerDay: number;
    minSpacingSeconds: number;
    maxSpacingSeconds: number;
  };
  /** "HH:MM" in `timezone`. */
  businessHours: { start: string; end: string };
  defaultCadenceId: string | null;
  connectionWaitBusinessDays: number;
  oooPauseDays: number;
  oooMaxResumes: number;
  replyEscalationBusinessHours: number;
  botClickMinSeconds: number;
  unipileAccountCap: number;
  geminiModel: string;
}

export interface DomainJobResult {
  created: number;
  skipped: number;
  previousOwnerEmail: string | null;
  error: string | null;
  /** True when `error` came from the last queue attempt (no more retries). */
  final?: boolean;
}

/** domainJobs/{id} */
export interface DomainJob {
  uploaderEmail: string;
  domains: string[];
  invalid: string[];
  status: "queued" | "running" | "done" | "stopped_budget";
  results: Record<string, DomainJobResult>;
  createdAt: Timestamp;
}

/** deals/{autoId} */
export interface Deal {
  hubspotId: string;
  name: string;
  amount: number | null;
  hubspotStage: string;
  ownerEmail: string | null;
  companyDomain: string | null;
  /** CRM contact ids (contacts/{id}). */
  contactIds: string[];
  source: "hubspot";
  updatedAt: Timestamp;
}

/** contacts/{id}/history/{type_hubspotId} (read only) */
export interface ActivityHistory {
  type: "note" | "email" | "call" | "meeting";
  occurredAt: Timestamp;
  body: string;
  hubspotId: string;
}

export type HubspotImportPhase = "owners" | "companies" | "contacts" | "deals" | "history" | "flags";

/** hubspotImports/{id} */
export interface HubspotImport {
  mode: "full" | "incremental";
  status: "queued" | "running" | "done" | "failed";
  startedBy: string;
  counts: { companies: number; contacts: number; deals: number; dnc: number; skipped: number } | null;
  error: string | null;
  createdAt: Timestamp;
  /** Set when the import is queued and again when it starts running. */
  startedAt: Timestamp;
  /** Refreshed on every page; the stale guard uses it. */
  heartbeatAt?: Timestamp;
  /** Checkpoint: current phase and the cursor inside it (HubSpot `after` or a Firestore doc id). */
  phase?: HubspotImportPhase;
  cursor?: string | null;
  /** Incremental imports read only records changed since this instant. */
  since?: Timestamp | null;
  finishedAt: Timestamp | null;
}

/** unipileAccounts/{accountId} */
export interface UnipileAccount {
  accountId: string;
  ownerEmail: string;
  provider: "LINKEDIN" | "GOOGLE" | "OUTLOOK" | "MAIL";
  status: "ok" | "disconnected" | "connecting";
  providerUserId: string | null;
  displayName: string;
  nextActionAt: Timestamp | null;
  updatedAt: Timestamp;
}

export type CadenceChannel =
  | "email"
  | "linkedin_invite"
  | "linkedin_message"
  | "linkedin_comment"
  | "call"
  | "task";

export interface CadenceStep {
  channel: CadenceChannel;
  delayBusinessDays: number;
  subject?: string;
  /** For `call` and `task` steps: the instructions for the SDR. */
  body: string;
  threadWithPrevious?: boolean;
}

/** cadences/{id} */
export interface Cadence {
  name: string;
  createdBy: string;
  status: "active" | "archived";
  currentVersion: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** cadences/{id}/versions/{n} */
export interface CadenceVersion {
  version: number;
  steps: CadenceStep[];
  createdAt: Timestamp;
}

export type EnrollmentPauseReason = "ausencia" | "manual" | "sem_dono" | "conta_desconectada" | "ausencia_limite";
export type EnrollmentEndReason = "concluida" | "resposta" | "negativa" | "manual" | "nao_contatar";

/** enrollments/{id} */
export interface Enrollment {
  contactId: string;
  companyDomain: string;
  /** Null while the company has no owner (paused with 'sem_dono'). */
  ownerEmail: string | null;
  cadenceId: string;
  cadenceName: string;
  version: number;
  stepIndex: number;
  status: "active" | "paused" | "completed" | "stopped";
  pauseReason: null | EnrollmentPauseReason;
  resumeAt: Timestamp | null;
  oooResumes: number;
  nextRunAt: Timestamp | null;
  endReason: null | EnrollmentEndReason;
  /** nextRunAt as it was when the enrollment ended (an automatic-reply reopen restores the step's timing). */
  stoppedNextRunAt?: Timestamp | null;
  enrolledBy: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  /** LinkedIn relationship seen on the last profile view of this enrollment (unset: never viewed). */
  linkedinRelationship?: boolean;
}

/** sentMessages/{id} */
export interface SentMessage {
  channel: CadenceChannel;
  accountId: string;
  ownerEmail: string;
  contactId: string;
  enrollmentId: string;
  stepIndex: number;
  providerMessageId: string | null;
  trackingId: string | null;
  chatId: string | null;
  subject: string | null;
  sentAt: Timestamp;
}

export type InteractionKind =
  | "email_sent"
  | "email_opened"
  | "link_clicked"
  | "email_replied"
  | "invite_sent"
  | "invite_accepted"
  | "linkedin_message_sent"
  | "linkedin_replied"
  | "comment_posted"
  | "step_skipped"
  | "call_task_created"
  | "phone_found"
  | "phone_not_found"
  | "cadence_paused"
  | "cadence_resumed"
  | "cadence_stopped"
  | "contact_disqualified"
  /** A message from a known contact outside any recent cadence: recorded only, not a lead reply. */
  | "message_received";

/** interactions/{id} */
export interface Interaction {
  at: Timestamp;
  kind: InteractionKind;
  channel: "email" | "linkedin" | "phone" | "system";
  contactId: string;
  companyDomain: string;
  ownerEmail: string;
  enrollmentId: string | null;
  description: string;
  weak: boolean;
  suspectedBot: boolean;
}

/** sdrTasks/{id} */
export interface SdrTask {
  ownerEmail: string;
  contactId: string;
  companyDomain: string;
  enrollmentId: string;
  stepIndex: number;
  kind: "call" | "task";
  instructions: string;
  dueAt: Timestamp;
  /** cancelled: the enrollment ended (stop, reply, DNC, completion) while the task was open. */
  status: "open" | "done" | "skipped" | "cancelled";
  note: string | null;
  doneAt: Timestamp | null;
}

export type ReplyCategory = "negativa" | "ausencia" | "real" | "incerta";

/** replyAlerts/{id} */
export interface ReplyAlert {
  ownerEmail: string;
  contactId: string;
  companyDomain: string;
  enrollmentId: string | null;
  channel: "email" | "linkedin";
  accountId: string;
  text: string;
  subject: string | null;
  inboundId: string;
  chatId: string | null;
  category: ReplyCategory;
  /** answering/reclassifying: claimed by an action in progress (never shown as pending). */
  status: "pending" | "answering" | "reclassifying" | "answered" | "reclassified" | "phone";
  deadlineAt: Timestamp;
  escalatedAt: Timestamp | null;
  handledBy: string | null;
  handledAt: Timestamp | null;
  createdAt: Timestamp;
}
