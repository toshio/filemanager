// 同期グループと同期先の API（docs/ui.md S1、S2、S11）

import type { App } from "../app.ts";
import { UserError } from "../errors.ts";
import type { Router } from "../http/server.ts";
import type { HashingMode } from "../../shared/types.ts";

function str(v: unknown, label: string): string {
  if (typeof v !== "string") throw new UserError(`${label} is required`);
  return v;
}

function optHashing(v: unknown): HashingMode | undefined {
  if (v === undefined) return undefined;
  if (v === "on-scan" || v === "on-demand") return v;
  throw new UserError("Invalid hashing mode");
}

export function registerGroupRoutes(router: Router, app: App): void {
  router.get("/api/groups", () => app.locations.groupStatuses());

  router.post("/api/groups", async (ctx) => {
    const body = await ctx.body<{ name?: unknown; id?: unknown }>();
    if (body.id !== undefined && body.id !== "" && typeof body.id !== "string") throw new UserError("Group ID must be a string");
    const id = typeof body.id === "string" && body.id.trim() !== "" ? body.id.trim() : undefined;
    return app.locations.createGroup(str(body.name, "Group name"), id);
  });

  router.get("/api/groups/:id", (ctx) => app.locations.groupStatus(ctx.params.id!));

  router.patch("/api/groups/:id", async (ctx) => {
    const body = await ctx.body<{
      name?: unknown;
      locationOrder?: unknown;
      locations?: unknown;
      rules?: unknown;
      primary?: unknown;
      prompts?: unknown;
    }>();
    const patch: Parameters<typeof app.locations.updateGroup>[1] = {};
    if (body.name !== undefined) patch.name = str(body.name, "Group name");
    if (body.locationOrder !== undefined) {
      if (!Array.isArray(body.locationOrder) || !body.locationOrder.every((x) => typeof x === "string")) {
        throw new UserError("locationOrder must be an array of location IDs");
      }
      patch.locationOrder = body.locationOrder;
    }
    if (body.locations !== undefined) {
      if (!Array.isArray(body.locations)) throw new UserError("locations must be an array");
      patch.locations = body.locations.map((l: { id?: unknown; name?: unknown; hashing?: unknown; partial?: unknown }) => {
        const item: { id: string; name?: string; hashing?: HashingMode; partial?: boolean } = { id: str(l.id, "Location ID") };
        if (l.name !== undefined) item.name = str(l.name, "Location name");
        const h = optHashing(l.hashing);
        if (h) item.hashing = h;
        if (l.partial !== undefined) {
          if (typeof l.partial !== "boolean") throw new UserError("partial must be true or false");
          item.partial = l.partial;
        }
        return item;
      });
    }
    if (body.rules !== undefined) {
      if (!Array.isArray(body.rules)) throw new UserError("rules must be an array");
      patch.rules = body.rules.map((r: { pattern?: unknown; source?: unknown }) => ({
        pattern: str(r.pattern, "Pattern"),
        source: str(r.source, "Source location"),
      }));
    }
    if (body.primary !== undefined) {
      patch.primary = body.primary === null ? null : str(body.primary, "Primary location");
    }
    if (body.prompts !== undefined) {
      if (!Array.isArray(body.prompts)) throw new UserError("prompts must be an array");
      patch.prompts = body.prompts;
    }
    app.locations.updateGroup(ctx.params.id!, patch);
    return app.locations.groupStatus(ctx.params.id!);
  });

  router.delete("/api/groups/:id", async (ctx) => {
    await app.locations.deleteGroup(ctx.params.id!);
  });

  router.post("/api/groups/:id/locations/check", async (ctx) => {
    const body = await ctx.body<{ path?: unknown }>();
    return app.locations.checkLocation(ctx.params.id!, str(body.path, "Path"));
  });

  router.post("/api/groups/:id/locations", async (ctx) => {
    const body = await ctx.body<{ name?: unknown; path?: unknown; hashing?: unknown; partial?: unknown }>();
    const input: { name: string; path: string; hashing?: HashingMode; partial?: boolean } = {
      name: str(body.name, "Location name"),
      path: str(body.path, "Path"),
    };
    const h = optHashing(body.hashing);
    if (h) input.hashing = h;
    if (body.partial !== undefined) {
      if (typeof body.partial !== "boolean") throw new UserError("partial must be true or false");
      input.partial = body.partial;
    }
    await app.locations.addLocation(ctx.params.id!, input);
    return app.locations.groupStatus(ctx.params.id!);
  });

  router.delete("/api/groups/:id/locations/:locationId", async (ctx) => {
    await app.locations.removeLocation(ctx.params.id!, ctx.params.locationId!);
  });

  /** 起動時の片付けで起きたこと、中断された処理 */
  router.get("/api/status", () => ({
    notices: app.locations.notices,
    interrupted: app.locations.interrupted.map((x) => ({
      ...x,
      locationName: app.config.findLocation(x.locationId)?.location.name ?? x.locationId,
    })),
  }));
}
