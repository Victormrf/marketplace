"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PUBLIC_DEMO_PASSWORDS = exports.MAX_DEMO_PASSWORD_BYTES = exports.MIN_DEMO_PASSWORD_LENGTH = void 0;
exports.demoSellerPassword = demoSellerPassword;
const customErrors_1 = require("../utils/customErrors");
exports.MIN_DEMO_PASSWORD_LENGTH = 12;
/** bcrypt ignores everything after this many bytes. */
exports.MAX_DEMO_PASSWORD_BYTES = 72;
/** Published in this repository: the development seed and the example files. */
exports.PUBLIC_DEMO_PASSWORDS = [
    "dev-seed-password",
    "change-me-demo-seller-password",
];
/** Password of the demonstration stores. No message carries the value. */
function demoSellerPassword(env = process.env) {
    const password = env.DEMO_SELLER_PASSWORD;
    if (!(password === null || password === void 0 ? void 0 : password.trim())) {
        throw new customErrors_1.ValidationError("DEMO_SELLER_PASSWORD is required");
    }
    if (exports.PUBLIC_DEMO_PASSWORDS.includes(password.trim())) {
        throw new customErrors_1.ValidationError("DEMO_SELLER_PASSWORD is a value published in the repository");
    }
    if ([...password].length < exports.MIN_DEMO_PASSWORD_LENGTH) {
        throw new customErrors_1.ValidationError(`DEMO_SELLER_PASSWORD must have at least ${exports.MIN_DEMO_PASSWORD_LENGTH} characters`);
    }
    if (Buffer.byteLength(password, "utf8") > exports.MAX_DEMO_PASSWORD_BYTES) {
        throw new customErrors_1.ValidationError(`DEMO_SELLER_PASSWORD must have at most ${exports.MAX_DEMO_PASSWORD_BYTES} bytes`);
    }
    return password;
}
