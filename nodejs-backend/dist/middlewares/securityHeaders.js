"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.securityHeaders = securityHeaders;
const API_CONTENT_SECURITY_POLICY = "default-src 'none'; frame-ancestors 'none'";
function isDocumentation(path) {
    const normalized = path.toLowerCase();
    return normalized === "/docs" || normalized.startsWith("/docs/");
}
/**
 * Security headers of every response. `docsEnabled` keeps the policy off the
 * /docs pages, which are HTML with scripts and exist only outside production.
 * HSTS belongs to the proxy that terminates TLS.
 */
function securityHeaders(options) {
    return (req, res, next) => {
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("X-Frame-Options", "DENY");
        if (!options.docsEnabled || !isDocumentation(req.path)) {
            const writeHead = res.writeHead;
            // Set at the last moment: Express replaces the policy with a weaker one
            // in its default 404 and error pages.
            res.writeHead = function (...args) {
                res.setHeader("Content-Security-Policy", API_CONTENT_SECURITY_POLICY);
                return writeHead.apply(res, args);
            };
        }
        next();
    };
}
