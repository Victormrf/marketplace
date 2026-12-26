"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SESSION_DURATION_SECONDS = exports.JWT_ALGORITHMS = void 0;
exports.requireJwtSecret = requireJwtSecret;
exports.cookieOptions = cookieOptions;
/** The only algorithm accepted; jwt.verify must always receive this list. */
exports.JWT_ALGORITHMS = ["HS256"];
/** Lifetime of the token and of its cookie, which must end together. */
exports.SESSION_DURATION_SECONDS = 60 * 60;
function requireJwtSecret() {
    const secret = process.env.JWT_SECRET;
    if (!secret)
        throw new Error("JWT_SECRET is required");
    return secret;
}
function cookieOptions() {
    const production = process.env.NODE_ENV === "production";
    return {
        httpOnly: true,
        secure: production,
        sameSite: production ? "none" : "lax",
        maxAge: exports.SESSION_DURATION_SECONDS * 1000,
    };
}
