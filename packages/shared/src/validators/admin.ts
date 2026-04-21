import { z } from "zod";

// Admin-only provisioning schemas. Used by the `/api/admin/*` routes that are
// guarded by `assertInstanceAdmin`; safe to trust the caller but not the payload.

export const addCompanyMemberSchema = z.object({
  userId: z.string().min(1),
  membershipRole: z.enum(["owner", "admin", "member"]).optional().default("member"),
});

export type AddCompanyMember = z.infer<typeof addCompanyMemberSchema>;

export const createBoardApiKeySchema = z.object({
  userId: z.string().min(1),
  name: z.string().min(1).max(255).optional(),
});

export type CreateBoardApiKey = z.infer<typeof createBoardApiKeySchema>;
