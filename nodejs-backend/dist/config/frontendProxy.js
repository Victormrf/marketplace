"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MIN_FRONTEND_PROXY_SECRET_LENGTH = void 0;
exports.frontendProxySecret = frontendProxySecret;
const customErrors_1 = require("../utils/customErrors");
exports.MIN_FRONTEND_PROXY_SECRET_LENGTH = 32;
/** Visible ASCII only: the value travels in an HTTP header. */
const HEADER_VALUE_PATTERN = /^[\x21-\x7e]+$/;
/**
 * FRONTEND_PROXY_SECRET: shared with the Next.js server, which proves with it
 * that the visitor address it sends is trustworthy. Unset means the API only
 * believes the address it resolves by itself.
 */
function frontendProxySecret(env = process.env) {
    var _a;
    const secret = (_a = env.FRONTEND_PROXY_SECRET) === null || _a === void 0 ? void 0 : _a.trim();
    if (!secret) {
        return undefined;
    }
    if (secret.length < exports.MIN_FRONTEND_PROXY_SECRET_LENGTH ||
        !HEADER_VALUE_PATTERN.test(secret)) {
        throw new customErrors_1.ValidationError(`FRONTEND_PROXY_SECRET must have at least ${exports.MIN_FRONTEND_PROXY_SECRET_LENGTH} visible ASCII characters, without spaces`);
    }
    return secret;
}
