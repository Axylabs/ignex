import { post } from "@ignex/core/http";
import { ACCESS_TTL_SECONDS, auth, refreshTokens, userStore } from "../../lib/auth.js";

/** POST /auth/register — create a user and return access + refresh tokens. */
export default post(async (ctx) => {
  const body = await ctx.body.json<{ username?: string; password?: string }>();

  if (!body.username || !body.password) {
    return ctx.json({ error: "username and password are required" }, { status: 400 });
  }

  // Roles are NEVER taken from the request body — a client-supplied
  // `roles: ["admin"]` used to self-promote straight to an admin token (the
  // generated scaffold got this right; the reference app now matches it).
  // Privilege grants are an operator action (seed/admin console), not a
  // registration parameter.
  const user = await userStore.create(body.username, body.password, ["user"]);
  if (!user) {
    return ctx.json({ error: "User already exists" }, { status: 409 });
  }

  const accessToken = await auth.issueToken(
    { id: user.username, roles: user.roles },
    { roles: user.roles },
  );

  const refreshToken = await refreshTokens.issue(user);
  return ctx.json({ accessToken, refreshToken, expiresIn: ACCESS_TTL_SECONDS }, { status: 201 });
});
