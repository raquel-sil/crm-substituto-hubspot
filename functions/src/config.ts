import { defineSecret } from "firebase-functions/params";

export const REGION = "southamerica-east1";
export const APOLLO_API_KEY = defineSecret("APOLLO_API_KEY");
export const HUBSPOT_TOKEN = defineSecret("HUBSPOT_TOKEN");
export const UNIPILE_API_KEY = defineSecret("UNIPILE_API_KEY");
export const UNIPILE_DSN = defineSecret("UNIPILE_DSN");
export const UNIPILE_WEBHOOK_SECRET = defineSecret("UNIPILE_WEBHOOK_SECRET");
export const APOLLO_WEBHOOK_TOKEN = defineSecret("APOLLO_WEBHOOK_TOKEN");
