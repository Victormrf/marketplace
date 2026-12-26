import { NextRequest } from "next/server";
import {
  privateJsonResponse,
  proxyBackendRequest,
} from "@/lib/server/route-proxy";

/** Lifetime of the API session, used when its cookie does not state one. */
const DEFAULT_SESSION_SECONDS = 60 * 60;

/** Max-Age among the attributes of one cookie; 0 would drop the session. */
function sessionMaxAge(attributes: string): number {
  const value = /;\s*max-age=(\d+)\s*(?:;|$)/i.exec(attributes)?.[1];
  const seconds = Number(value);

  return Number.isSafeInteger(seconds) && seconds > 0
    ? seconds
    : DEFAULT_SESSION_SECONDS;
}

export async function POST(request: NextRequest) {
  const response = await proxyBackendRequest(request, "/users/login", {
    responseHeaders: ["Set-Cookie"],
  });

  if (!response.ok) return response;

  const setCookie = response.headers.get("set-cookie") ?? "";
  const match = /(?:^|;\s*)token=([^;]+)/.exec(setCookie);
  const token = match?.[1];
  if (!match || !token) {
    return privateJsonResponse(
      { message: "Authentication cookie was not returned by the API" },
      502,
    );
  }

  // Several cookies arrive joined by commas: read only the token's attributes.
  const [attributes] = setCookie
    .slice(match.index + match[0].length)
    .split(/,\s*(?=[^;,=\s]+=)/);

  response.headers.delete("set-cookie");
  response.cookies.set("token", token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: sessionMaxAge(attributes),
  });

  return response;
}
