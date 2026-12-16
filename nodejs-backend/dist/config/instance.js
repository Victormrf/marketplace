"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_TRUST_PROXY_HOPS = void 0;
exports.trustProxyHops = trustProxyHops;
exports.instanceId = instanceId;
const customErrors_1 = require("../utils/customErrors");
exports.MAX_TRUST_PROXY_HOPS = 5;
const INSTANCE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
/**
 * TRUST_PROXY_HOPS: how many proxies in front of the API Express may trust to
 * find the client address in X-Forwarded-For. 0 (default) trusts none, so a
 * client cannot forge its address when the API is reached directly.
 */
function trustProxyHops(env = process.env) {
    const raw = env.TRUST_PROXY_HOPS;
    if (raw === undefined || raw.trim() === "") {
        return 0;
    }
    const value = Number(raw);
    if (!/^\d+$/.test(raw.trim()) || value > exports.MAX_TRUST_PROXY_HOPS) {
        throw new customErrors_1.ValidationError(`TRUST_PROXY_HOPS must be an integer between 0 and ${exports.MAX_TRUST_PROXY_HOPS}`);
    }
    return value;
}
/**
 * INSTANCE_ID: short name of this API instance, returned in X-Instance-Id so
 * tests can see which instance answered. Unset means no header.
 */
function instanceId(env = process.env) {
    const raw = env.INSTANCE_ID;
    if (raw === undefined || raw.trim() === "") {
        return undefined;
    }
    if (!INSTANCE_ID_PATTERN.test(raw)) {
        throw new customErrors_1.ValidationError("INSTANCE_ID must be 1 to 32 lowercase letters, digits or hyphens");
    }
    return raw;
}
