import { callFunction } from '../supabase';

/**
 * Server-verified speaker identity.
 *
 * The join ticket is bound to auth.uid() when minted (create_meeting_join_ticket
 * RPC). The meeting_participant_identity Edge Function — running with the
 * service-role key — is the only thing that turns a ticket back into a profile
 * and writes the meeting_participants row. This app is authenticated (unlike the
 * anon web loader), so `redeem` is a belt-and-braces prefill; `bind` is the part
 * that matters for transcript attribution.
 *
 * Actions:
 *   redeem { ticket }                            -> { display_name, profession }
 *   bind   { ticket, participant_id, meeting_session_id, display_name? }
 *   session_sync { ticket }                      -> { session_id, max_participants }
 *   session_heartbeat { ticket, meeting_session_id, participant_id?, participant_count? }
 *                                                -> { session_active }
 *   participant_leave { ticket, meeting_session_id, participant_id, reason? }
 *                                                -> { ok: true }
 *
 * Since issue #92 the meeting session writes (find-or-create, 30 s heartbeat,
 * closing our own participant row) also go through this function with the join
 * ticket: RLS on meeting_sessions / meeting_participants blocks direct client
 * writes, and the server takes the board and room from the ticket.
 *
 * Every call is fail-soft: a meeting must be joinable even when this endpoint is
 * unreachable — the cost is an unverified speaker label or missing analytics,
 * never a broken meeting.
 */

const FUNCTION_NAME = 'meeting_participant_identity';
const REQUEST_TIMEOUT_MS = 5000;
const JOIN_TICKET_PATTERN = /^[a-f0-9]{64}$/;

export interface VerifiedIdentity {
  displayName: string | null;
  profession: string | null;
}

/**
 * Combine a verified name and profession into the prejoin display name,
 * e.g. "Dr. Priya Sharma (Medical Oncologist)". Undefined when there is no name.
 */
export function formatPrejoinDisplayName(
  name?: string | null,
  profession?: string | null,
): string | undefined {
  const trimmedName = name?.trim();
  if (!trimmedName) return undefined;
  const trimmedProfession = profession?.trim();
  return trimmedProfession ? `${trimmedName} (${trimmedProfession})` : trimmedName;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

async function invokeWithTimeout(body: Record<string, unknown>): Promise<any | null> {
  try {
    const result = await Promise.race([
      callFunction(FUNCTION_NAME, body),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), REQUEST_TIMEOUT_MS)),
    ]);
    if (!result) return null; // timed out -> fail-soft
    return result;
  } catch {
    return null;
  }
}

/** Exchange a ticket for the display name/profession to prefill prejoin with. */
export async function redeemTicket(ticket: string | null): Promise<VerifiedIdentity | null> {
  if (!ticket || !JOIN_TICKET_PATTERN.test(ticket)) return null;
  const body = await invokeWithTimeout({ action: 'redeem', ticket });
  if (!body) return null;
  return {
    displayName: readString(body.display_name),
    profession: readString(body.profession),
  };
}

/**
 * Bind the ticket to this Jitsi participant so the server records who actually
 * spoke. `displayName` is what the participant shows on their tile (recorded for
 * analytics, not used for attribution). Requires meetingSessionId — the endpoint
 * rejects a bind without one or with a mismatched MTB. Returns false on failure;
 * the caller logs and carries on, leaving the speaker unverified.
 */
export async function bindTicketIdentity(args: {
  ticket: string | null;
  participantId: string;
  meetingSessionId: string | null;
  displayName?: string | null;
}): Promise<boolean> {
  const { ticket, participantId, meetingSessionId, displayName } = args;
  if (!ticket || !JOIN_TICKET_PATTERN.test(ticket) || !meetingSessionId) return false;

  const body = await invokeWithTimeout({
    action: 'bind',
    ticket,
    participant_id: participantId,
    meeting_session_id: meetingSessionId,
    display_name: displayName ?? null,
  });
  return !!body;
}

export interface SyncedMeetingSession {
  sessionId: string;
  maxParticipants: number;
}

/**
 * Find the live meeting session for the ticket's board and room, or create a
 * new one. Liveness is decided server-side (meeting_session_status view), not
 * by a client-side heartbeat threshold. Returns null on failure.
 */
export async function syncMeetingSession(ticket: string | null): Promise<SyncedMeetingSession | null> {
  if (!ticket || !JOIN_TICKET_PATTERN.test(ticket)) return null;
  const body = await invokeWithTimeout({ action: 'session_sync', ticket });
  if (!body) return null;

  const sessionId = readString(body.session_id);
  if (!sessionId) return null;

  const maxParticipants =
    typeof body.max_participants === 'number' && Number.isFinite(body.max_participants)
      ? Math.max(0, Math.floor(body.max_participants))
      : 0;

  return { sessionId, maxParticipants };
}

export interface MeetingHeartbeatResult {
  sessionActive: boolean;
}

/**
 * Beat the shared session and (when participantId is given) this user's own
 * open participant row. `sessionActive: false` means the row was ended by the
 * reaper (or disappeared) and the caller should join-or-create again instead
 * of beating a dead row.
 */
export async function heartbeatMeetingSession(args: {
  ticket: string | null;
  meetingSessionId: string | null;
  participantId?: string | null;
  participantCount?: number;
}): Promise<MeetingHeartbeatResult | null> {
  const { ticket, meetingSessionId, participantId, participantCount } = args;
  if (!ticket || !JOIN_TICKET_PATTERN.test(ticket) || !meetingSessionId) return null;

  const body: Record<string, unknown> = {
    action: 'session_heartbeat',
    ticket,
    meeting_session_id: meetingSessionId,
  };
  if (participantId) body.participant_id = participantId;
  if (typeof participantCount === 'number' && Number.isFinite(participantCount)) {
    body.participant_count = Math.max(1, Math.floor(participantCount));
  }

  const result = await invokeWithTimeout(body);
  if (!result) return null;
  return { sessionActive: result.session_active !== false };
}

/**
 * Close the caller's own open participant row (left_at, duration_seconds,
 * left_reason) via the ticket-gated action. The server matches by session,
 * Jitsi participant id and the ticket's user, so one client can never close
 * another participant's row.
 */
export async function leaveMeetingParticipant(args: {
  ticket: string | null;
  meetingSessionId: string | null;
  participantId: string;
  reason?: string;
}): Promise<boolean> {
  const { ticket, meetingSessionId, participantId, reason } = args;
  if (!ticket || !JOIN_TICKET_PATTERN.test(ticket) || !meetingSessionId || !participantId) {
    return false;
  }

  const body = await invokeWithTimeout({
    action: 'participant_leave',
    ticket,
    meeting_session_id: meetingSessionId,
    participant_id: participantId,
    reason: reason ?? 'normal',
  });
  return !!body;
}
