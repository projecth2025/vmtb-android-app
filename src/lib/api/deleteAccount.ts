import { callFunction, getError } from '../supabase';

/**
 * What the `delete_account` Edge Function reports back (vMTB-Veritas #93),
 * for logging only -- by the time this resolves the account is already gone.
 */
export interface DeleteAccountResult {
  /** Cases handed to another MTB member instead of being deleted. */
  casesTransferred: number;
  /** Cases (and their files) removed with the account. */
  casesDeleted: number;
  /** S3 objects removed. */
  filesDeleted: number;
  /** Non-zero if the S3 purge could not remove everything; see the function log. */
  filesFailed: number;
  /** False if the `user_deleted` audit row could not be written. */
  auditWritten: boolean;
}

/**
 * Permanently deletes the signed-in user's own account (issue #3).
 *
 * Resolves only after the Edge Function has deleted the auth user, removed
 * its S3 files and written the `user_deleted` audit entry. Throws a
 * user-facing message otherwise -- the account is untouched in that case,
 * because the function does its preparation before the delete and returns
 * before touching anything if preparation fails.
 *
 * The caller must sign out afterwards; the session's user no longer exists.
 */
export async function deleteMyAccount(): Promise<DeleteAccountResult> {
  let data: Record<string, any>;
  try {
    data = await callFunction('delete_account', {});
  } catch (e) {
    // A readable message from the function wins; anything the SDK could not
    // turn into one (not deployed, network failure) gets the fallback.
    throw new Error(getError(e, 'Could not delete your account. Please try again.'));
  }
  return {
    casesTransferred: Number(data?.cases_transferred ?? 0),
    casesDeleted: Number(data?.cases_deleted ?? 0),
    filesDeleted: Number(data?.files_deleted ?? 0),
    filesFailed: Number(data?.files_failed ?? 0),
    auditWritten: Boolean(data?.audit_written),
  };
}
