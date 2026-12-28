// Portions copyright (c) 2026 JADEV-CORP. MIT License, see LICENSE.
import crypto from "node:crypto";
import { access, chmod, constants, rename, rm, stat, writeFile } from "node:fs/promises";

/**
 * Replaces `file` in one step, so a reader sees the old content or the new, never a part. After a
 * crash or an error the old content is still there.
 * @param {string} file
 * @param {string | Buffer} data
 * @param {number} [mode] only the user can read the result unless the caller says otherwise
 */
export async function replaceFile(file, data, mode = 0o600) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temp, data, { mode: 0o600 });
    if (mode !== 0o600) await chmod(temp, mode);
    // Windows refuses the rename while a reader has the file open, which lasts milliseconds. The wait
    // is random, so it cannot stay in step with a reader that comes back at a fixed pace. It gives up
    // after about two seconds.
    for (let attempt = 1; ; attempt++) {
      try {
        return await rename(temp, file);
      } catch (error) {
        if (attempt === 100 || !["EPERM", "EACCES", "EBUSY"].includes(error?.code)) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 30));
      }
    }
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

/**
 * Replaces a page of the user, which keeps its permissions. A read-only page is refused.
 * @param {string} file the page itself, not a link to it
 * @param {Buffer} data
 */
export async function replacePage(file, data) {
  await access(file, constants.W_OK);
  await replaceFile(file, data, (await stat(file)).mode & 0o777);
}
