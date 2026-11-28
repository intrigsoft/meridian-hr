/**
 * Sign in to Meridian exactly as its own login page does, and read back who is signed in.
 *
 * Meridian's login form (`templates/login.html`, `LoginController.doLogin`) posts to `/login`
 * either `email` + `password` (the email form) or `userId` (a demo-account button). It has no
 * CSRF token (no Spring Security). The demo app checks no password: any password signs in a
 * known email. A success answers 302 to `/`; an unknown user answers 302 to `/login?error`.
 *
 * The session is the `meridian_device` cookie that `DeviceFilter` mints on the first request.
 * Each new device starts from a fresh copy of the seed data.
 */
import * as cheerio from "cheerio";
import { Session } from "./http.js";

/** The private part of a test user entry: what the login form takes. */
export interface MeridianCredentials {
  /** The email form's `email` field, e.g. priya.nair@meridian.co. */
  email?: string;
  /** The email form's `password` field. The demo app does not check it. */
  password?: string;
  /** A demo-account button's hidden `userId` field, e.g. priya.nair. Used when no email is given. */
  userId?: string;
}

/** The identity the hub expects at bind: the same shape the host's bind endpoint sends. */
export interface MeridianIdentity {
  userId: string;
  username: string;
  role: { id: string; name: string };
}

/** Role labels Meridian renders in the app shell (`Role.label`) → the role keys (`Role.key`). */
const ROLE_KEYS: Record<string, string> = {
  Employee: "employee",
  Manager: "manager",
  "HR executive": "hr",
};

export class LoginError extends Error {}

/**
 * Sign in and return the device cookie plus the signed-in identity. Throws LoginError when
 * Meridian refuses the sign-in or the identity cannot be read. Never puts the credentials in
 * an error message.
 *
 * `target` is Meridian's base URL (a new device, so a fresh copy of the seed data), or an
 * existing Session to sign in again on the same device (verify.ts switches users that way).
 */
export async function signIn(
  target: string | Session,
  creds: MeridianCredentials,
  signal?: AbortSignal,
): Promise<{ device: string; identity: MeridianIdentity }> {
  const email = typeof creds?.email === "string" ? creds.email.trim() : "";
  const userId = typeof creds?.userId === "string" ? creds.userId.trim() : "";
  if (!email && !userId) throw new LoginError("credentials need an email (or a userId)");

  const session = typeof target === "string" ? new Session(target, signal) : target;
  await session.get("/login"); // DeviceFilter mints meridian_device here (a new device only)
  const form: Record<string, string> = email
    ? { email, password: typeof creds.password === "string" ? creds.password : "" }
    : { userId };
  const r = await session.post("/login", form);
  if (r.status !== 302 || (r.location ?? "").includes("/login")) {
    throw new LoginError(`Meridian refused the sign-in (HTTP ${r.status})`);
  }
  const device = session.cookie(Session.DEVICE_COOKIE);
  if (!device) throw new LoginError("Meridian set no device cookie");

  // The app shell shows the signed-in user's name and role ("HR executive · People Operations").
  const shell = await session.get("/dashboard");
  if (shell.status !== 200) throw new LoginError(`could not load the dashboard (HTTP ${shell.status})`);
  const $ = cheerio.load(shell.body);
  const username = $(".who .name").first().text().replace(/\s+/g, " ").trim();
  const roleLabel = $(".who .sub").first().text().split("·")[0]?.trim() ?? "";
  const roleKey = ROLE_KEYS[roleLabel];
  if (!username || !roleKey) throw new LoginError("could not read the signed-in user from the app shell");

  // The id is not on the page; the directory finds the one person with this email.
  let id = userId;
  if (email) {
    const found = await session.get(`/directory?q=${encodeURIComponent(email)}`);
    const $d = cheerio.load(found.body);
    const ids = $d("a[href^='/directory/']")
      .toArray()
      .map((a) => $d(a).attr("href")?.match(/^\/directory\/([^/?#]+)$/)?.[1])
      .filter((v): v is string => !!v);
    const unique = [...new Set(ids)];
    if (unique.length !== 1) throw new LoginError("could not find the signed-in user in the directory");
    id = unique[0];
  }

  // Same identity shape as the host bind endpoint (DioscBindController): role id and name are the key.
  return { device, identity: { userId: id, username, role: { id: roleKey, name: roleKey } } };
}
