"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_SHUTDOWN_TIMEOUT_MS = void 0;
exports.shutdownTimeoutMs = shutdownTimeoutMs;
const customErrors_1 = require("../utils/customErrors");
exports.DEFAULT_SHUTDOWN_TIMEOUT_MS = 15000;
/**
 * SHUTDOWN_TIMEOUT_MS: how long a stopping instance waits for in-flight
 * requests. The default (15 s) is above the 9.6 s worst case of a request
 * that calls a provider.
 */
function shutdownTimeoutMs(env = process.env) {
    const raw = env.SHUTDOWN_TIMEOUT_MS;
    if (raw === undefined || raw.trim() === "") {
        return exports.DEFAULT_SHUTDOWN_TIMEOUT_MS;
    }
    const value = Number(raw);
    if (!/^\d+$/.test(raw.trim()) || value < 1000 || value > 120000) {
        throw new customErrors_1.ValidationError("SHUTDOWN_TIMEOUT_MS must be an integer between 1000 and 120000");
    }
    return value;
}
