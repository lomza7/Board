import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { addCompanyMemberSchema, createBoardApiKeySchema } from "@paperclipai/shared";
import { badRequest, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { accessService, boardAuthService, logActivity } from "../services/index.js";
import { assertInstanceAdmin } from "./authz.js";

// Admin provisioning routes for external integrators (see docs/ARCHITECTURE.md §10).
// All routes in this router assume the caller is an instance admin; we enforce this
// at the start of every handler instead of at mount time so the guard is visible
// alongside the handler logic.
export function adminRoutes(db: Db) {
  const router = Router();
  const access = accessService(db);
  const auth = boardAuthService(db);

  // POST /admin/companies/:companyId/members
  // Adds (or upserts) a membership row for `userId` on the given company. The
  // underlying `ensureMembership` is idempotent, so retrying is safe.
  router.post(
    "/companies/:companyId/members",
    validate(addCompanyMemberSchema),
    async (req, res) => {
      assertInstanceAdmin(req);
      const companyId = req.params.companyId as string;
      if (!companyId) throw badRequest("companyId is required");
      const { userId, membershipRole } = req.body;

      const membership = await access.ensureMembership(
        companyId,
        "user",
        userId,
        membershipRole,
        "active",
      );
      if (!membership) throw notFound("Membership could not be created");

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: req.actor.type === "board" ? req.actor.userId ?? "admin" : "admin",
        action: "company.membership.added",
        entityType: "company",
        entityId: companyId,
        details: { userId, membershipRole },
      });

      res.status(201).json(membership);
    },
  );

  // POST /admin/board-api-keys
  // Mints a Board API key for `userId`. The clear token is returned exactly once
  // in the response; the caller is responsible for persisting it securely.
  router.post(
    "/board-api-keys",
    validate(createBoardApiKeySchema),
    async (req, res) => {
      assertInstanceAdmin(req);
      const { userId, name } = req.body;

      const key = await auth.provisionBoardApiKeyForUser(userId, name);
      res.status(201).json(key);
    },
  );

  return router;
}
