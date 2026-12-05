// Generates a fresh inf512-v1 master key (64 random bytes, hex) and prints the env line
// to paste into .env. The key never touches git: .env is git-ignored.
import crypto from "node:crypto";

const key = crypto.randomBytes(64).toString("hex");
console.log(`INF512_MASTER_KEY=${key}`);
console.error("");
console.error("Add that line to .env (git-ignored). One key per installation;");
console.error("rotating it invalidates already-sealed data (re-save after rotating).");
