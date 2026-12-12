import "dotenv/config";
import { z } from "zod";

const defaultSeedPasswords = {
  SEED_OWNER_PASSWORD: "ChangeMe-Owner-Only-123!",
  SEED_MEMBER_PASSWORD: "ChangeMe-Member-Only-123!",
  SEED_AUDITOR_PASSWORD: "ChangeMe-Auditor-Only-123!"
} as const;

const configSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_PATH: z.string().min(1).default("./data/finance.sqlite"),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(12),
  SEED_OWNER_PASSWORD: z.string().min(8).default(defaultSeedPasswords.SEED_OWNER_PASSWORD),
  SEED_MEMBER_PASSWORD: z.string().min(8).default(defaultSeedPasswords.SEED_MEMBER_PASSWORD),
  SEED_AUDITOR_PASSWORD: z.string().min(8).default(defaultSeedPasswords.SEED_AUDITOR_PASSWORD)
}).superRefine((values, context) => {
  const passwords = [values.SEED_OWNER_PASSWORD, values.SEED_MEMBER_PASSWORD, values.SEED_AUDITOR_PASSWORD];
  if (new Set(passwords).size !== passwords.length) {
    context.addIssue({ code: "custom", path: ["SEED_MEMBER_PASSWORD"], message: "Each demo account must have a distinct seed password" });
  }
});

const parsedConfig = configSchema.safeParse(process.env);
if (!parsedConfig.success) {
  throw new Error(`Invalid environment configuration: ${parsedConfig.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
}

export const config = parsedConfig.data;

if (config.NODE_ENV === "production" && (
  !process.env.SEED_OWNER_PASSWORD || !process.env.SEED_MEMBER_PASSWORD || !process.env.SEED_AUDITOR_PASSWORD ||
  config.SEED_OWNER_PASSWORD === defaultSeedPasswords.SEED_OWNER_PASSWORD ||
  config.SEED_MEMBER_PASSWORD === defaultSeedPasswords.SEED_MEMBER_PASSWORD ||
  config.SEED_AUDITOR_PASSWORD === defaultSeedPasswords.SEED_AUDITOR_PASSWORD
)) {
  throw new Error("Distinct demo seed passwords must be explicitly configured in production");
}
