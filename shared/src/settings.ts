import type { Settings } from "./types";

export const DEFAULT_SETTINGS: Settings = {
  allowedDomain: "startrh.io",
  masterEmails: ["comercial@startrh.io"],
  ownershipDays: 90,
  timezone: "America/Sao_Paulo",
  monthlyCreditCap: 1000,
  creditWarnRatio: 0.8,
  phoneReserve: 150,
  creditCost: { email: 1, phone: 8 },
  dailyLeadTarget: 30,
  apolloCriteria: {
    personTitles: [
      "Diretor de RH",
      "Gerente de RH",
      "Head de RH",
      "Head de Pessoas",
      "Gerente de Recursos Humanos",
      "Diretor de Pessoas",
      "HRBP",
      "Business Partner de RH",
      "Coordenador de RH",
      "CHRO",
    ],
    employeeRanges: ["51,200", "201,500", "501,1000", "1001,5000", "5001,10000"],
    industries: [],
  },
  defaultRotationWeight: 1,
  defaultMaxActiveLeads: 200,
  requireConnectedChannels: false,
  hubspotSyncEnabled: true,
  hubspotDncLeadStatuses: ["UNQUALIFIED"],
  limits: {
    invitesPerDay: 15,
    invitesPerWeek: 80,
    messagesPerDay: 40,
    commentsPerDay: 15,
    profileViewsPerDay: 80,
    emailsPerDay: 100,
    minSpacingSeconds: 120,
    maxSpacingSeconds: 480,
  },
  businessHours: { start: "09:00", end: "18:00" },
  defaultCadenceId: null,
  connectionWaitBusinessDays: 10,
  oooPauseDays: 7,
  oooMaxResumes: 2,
  replyEscalationBusinessHours: 4,
  botClickMinSeconds: 30,
  unipileAccountCap: 10,
  geminiModel: "gemini-3.8-flash",
};

/**
 * Shallow merge of stored settings over the defaults. `limits` and `businessHours` are nested:
 * a missing one (older settings doc) falls back to its default.
 */
export function mergeSettings(stored: Partial<Settings> | undefined): Settings {
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    limits: { ...DEFAULT_SETTINGS.limits, ...stored?.limits },
    businessHours: { ...DEFAULT_SETTINGS.businessHours, ...stored?.businessHours },
  };
}
