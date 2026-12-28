// Portions copyright (c) 2026 JADEV-CORP. MIT License, see LICENSE.
import crypto from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";

/**
 * Replaces `file` in one step, so a reader sees the old content or the new, never a part, and a
 * crash leaves the old one. Only the user can read the result.
 * @param {string} file
 * @param {string | Buffer} data
 */
export async function replaceFile(file, data) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temp, data, { mode: 0o600 });
    // Windows refuses the rename while a reader has the file open, which lasts milliseconds. The wait
    // is random, so it cannot stay in step with a reader that comes back at a fixed pace. When Windows
    // still refuses after about two seconds, writing in place beats losing the data.
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        return await rename(temp, file);
      } catch (error) {
        if (!["EPERM", "EACCES", "EBUSY"].includes(error?.code)) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 30));
      }
    }
    await writeFile(file, data, { mode: 0o600 });
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}
