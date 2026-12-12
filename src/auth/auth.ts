import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import type { Request, Response, NextFunction } from "express";
import type { Database } from "../db/database.js";
import { inTransaction } from "../db/database.js";
import { AppError } from "../errors.js";

export type Role = "owner" | "member" | "auditor";
export type Actor = {
  id: number;
  username: string;
  name: string;
  role: Role;
  workspaceId: number;
  onboardingCompleted: boolean;
};

declare global {
  namespace Express {
    interface Request {
      actor?: Actor;
    }
  }
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 12);
}

export function verifyPassword(password: string, passwordHash: string): Promise<boolean> {
  return bcrypt.compare(password, passwordHash);
}

export function sessionTokenFromRequest(req: Request): string | undefined {
  const bearer = req.header("authorization")?.match(/^Bearer (.+)$/i)?.[1];
  if (bearer) return bearer;
  return req.header("cookie")?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith("finance_session="))?.slice("finance_session=".length);
}

export function audit(
  db: Database,
  actor: Actor | null,
  action: string,
  entity: string,
  entityId: string | null = null,
  before: unknown = null,
  after: unknown = null
): void {
  db.prepare(`INSERT INTO audit_log
    (actor_id, actor_username, actor_role, action, entity, entity_id, before_json, after_json, occurred_at, workspace_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    actor?.id ?? null,
    actor?.username ?? "anonymous",
    actor?.role ?? "anonymous",
    action,
    entity,
    entityId,
    before === null ? null : JSON.stringify(before),
    after === null ? null : JSON.stringify(after),
    new Date().toISOString(),
    actor?.workspaceId ?? 1
  );
}

export async function createUser(
  db: Database,
  username: string,
  password: string,
  role: Role,
  actor: Actor | null = null,
  name = username.split("@")[0]
): Promise<number> {
  const passwordHash = await hashPassword(password);
  return inTransaction(db, () => {
    const workspaceId = actor?.workspaceId ?? 1;
    const result = db.prepare(`INSERT INTO users
      (username, email, full_name, password_hash, role, workspace_id, created_at, onboarding_completed)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0)`).run(
      username, username, name.trim(), passwordHash, role, workspaceId, new Date().toISOString()
    );
    const id = Number(result.lastInsertRowid);
    audit(db, actor, "user_created", "user", String(id), null, { username, role, workspaceId });
    return id;
  });
}

export async function login(
  db: Database,
  username: string,
  password: string,
  ttlHours: number,
  rememberMe = false
): Promise<{ token: string; actor: Actor; expiresAt: string; rememberMe: boolean }> {
  const row = db.prepare(`SELECT id, username, full_name, password_hash, role, workspace_id, onboarding_completed
    FROM users WHERE username = ? OR email = ?`).get(username, username) as
    | {
      id: number; username: string; full_name: string; password_hash: string; role: Role;
      workspace_id: number; onboarding_completed: number;
    }
    | undefined;
  const valid = row ? await verifyPassword(password, row.password_hash) : false;
  if (!row || !valid) {
    inTransaction(db, () => audit(db, null, "login_failed", "session"));
    throw new AppError(401, "AUTH_INVALID_CREDENTIALS", "Username or password is incorrect");
  }

  const actor: Actor = {
    id: row.id,
    username: row.username,
    name: row.full_name,
    role: row.role,
    workspaceId: row.workspace_id,
    onboardingCompleted: Boolean(row.onboarding_completed)
  };
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + (rememberMe ? 30 * 24 : ttlHours) * 60 * 60 * 1000).toISOString();
  inTransaction(db, () => {
    db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at, created_at, remember_me) VALUES (?, ?, ?, ?, ?)").run(
      hashToken(token), actor.id, expiresAt, new Date().toISOString(), rememberMe ? 1 : 0
    );
    db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").run(new Date().toISOString(), actor.id);
    audit(db, actor, "login", "session", null, null, { expiresAt });
  });
  return { token, actor, expiresAt, rememberMe };
}

export function authenticate(db: Database) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const token = sessionTokenFromRequest(req);
    if (!token) {
      next(new AppError(401, "AUTH_REQUIRED", "Authentication is required"));
      return;
    }
    const row = db.prepare(`SELECT u.id, u.username, u.full_name, u.role, u.workspace_id, u.onboarding_completed FROM sessions s
      JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?`).get(
      hashToken(token), new Date().toISOString()
    ) as {
      id: number; username: string; full_name: string; role: Role; workspace_id: number; onboarding_completed: number;
    } | undefined;
    if (!row) {
      next(new AppError(401, "AUTH_INVALID_SESSION", "Session is invalid or expired"));
      return;
    }
    req.actor = {
      id: row.id,
      username: row.username,
      name: row.full_name,
      role: row.role,
      workspaceId: row.workspace_id,
      onboardingCompleted: Boolean(row.onboarding_completed)
    };
    next();
  };
}

export function allowRoles(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.actor || !roles.includes(req.actor.role)) {
      next(new AppError(403, "AUTH_FORBIDDEN", "Your role is not permitted to perform this action"));
      return;
    }
    next();
  };
}
