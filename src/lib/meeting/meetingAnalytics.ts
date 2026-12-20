import {
  heartbeatMeetingSession,
  leaveMeetingParticipant,
  syncMeetingSession,
} from './meetingIdentity';

/**
 * Meeting analytics (session lifecycle + participant leave).
 *
 * Since issue #92 every call goes through the meeting_participant_identity
 * Edge Function with the join ticket (`session_sync`, `session_heartbeat`,
 * `participant_leave`). RLS on meeting_sessions / meeting_participants means
 * this client can no longer read or write those tables directly, and the
 * server takes the board and room from the ticket rather than trusting the
 * launch params. The rules below are unchanged; only the transport moved.
 *
 * Principles:
 * 1. Client ONLY touches its OWN records -- through the Edge Function: its own
 *    participant row's leave/heartbeat columns, and the shared session's
 *    heartbeat.
 * 2. Client NEVER closes/modifies other meetings, and never ends a session --
 *    only the server-side reaper does that.
 * 3. "Is this meeting live?" is defined ONCE in SQL: the meeting_session_status
 *    view (3-minute heartbeat cutoff, see
 *    main/supabase/migrations/20261128_issue67_meeting_session_liveness.sql).
 *    session_sync asks the server for a live row instead of re-deriving
 *    liveness here.
 * 4. The session ends when the heartbeats stop; one participant's leave never
 *    sets status='ended' for everybody.
 * 5. Client writes NO meeting_participants rows on join (those are written
 *    server-side by the meeting_participant_identity Edge Function via bind).
 *    Remote participants are counted for max_participants and nothing more;
 *    the count rides on the next heartbeat, which the server folds into the
 *    stored peak.
 */

const HEARTBEAT_INTERVAL_MS = 30 * 1000;

export interface MeetingParams {
  roomName: string;
  mtbId: string;
  /**
   * The opaque join ticket from the meeting flow. Every call is gated on it
   * (issue #92), so without one analytics are disabled rather than attempted
   * against tables RLS now denies.
   */
  ticket: string | null;
}

export class MeetingAnalytics {
  private meetingSessionId: string | null = null;
  private currentParticipantId: string | null = null;
  private params: MeetingParams | null = null;
  private ticket: string | null = null;
  private participantCount = 0;
  private isTracking = false;
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private hasEnded = false;

  initialize(params: MeetingParams): boolean {
    if (!params.mtbId || !params.roomName || !params.ticket) return false;
    this.params = params;
    this.ticket = params.ticket;
    this.hasEnded = false;
    this.isTracking = true;
    return true;
  }

  getMeetingSessionId(): string | null {
    return this.meetingSessionId;
  }

  /** Called when the local participant joins. Resolves once the session exists. */
  async onLocalParticipantJoined(participantId: string): Promise<void> {
    if (!this.isTracking || !this.params) return;
    this.currentParticipantId = participantId;

    await this.getOrCreateMeetingSession();
    if (!this.meetingSessionId) return;

    // The count is carried by the first heartbeat, which startHeartbeat
    // fires immediately below.
    this.participantCount = 1;
    this.startHeartbeat();
  }

  /**
   * Find or create the live session through the Edge Function's session_sync
   * action (issue #92). The server takes mtb_id and room_name from the ticket
   * and asks the meeting_session_status view which row is live; stale rows are
   * left for the reaper to close.
   */
  private async getOrCreateMeetingSession(): Promise<void> {
    if (!this.ticket) return;
    try {
      const session = await syncMeetingSession(this.ticket);
      if (!session) return;
      this.meetingSessionId = session.sessionId;
    } catch {
      // Analytics must never break a meeting.
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    void this.sendHeartbeat();
    this.heartbeatInterval = setInterval(() => void this.sendHeartbeat(), HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  /**
   * One heartbeat, e.g. the 30 s beat or an extra one when the app is
   * backgrounded (web visibility parity). The server updates the shared
   * session row, folds in participant_count for max_participants, and beats
   * our own participant row when participant_id is present.
   *
   * `sessionActive: false` means the row was ended by the reaper while this
   * app was away; join-or-create again instead of beating a dead row.
   */
  async sendHeartbeat(): Promise<void> {
    if (!this.ticket || !this.meetingSessionId || this.hasEnded) return;
    try {
      const beat = await heartbeatMeetingSession({
        ticket: this.ticket,
        meetingSessionId: this.meetingSessionId,
        participantId: this.currentParticipantId,
        participantCount: Math.max(1, this.participantCount),
      });
      if (beat && !beat.sessionActive) {
        await this.getOrCreateMeetingSession();
      }
    } catch {
      // Ignore.
    }
  }

  /** Remote participant joined: count only (rides the next heartbeat). */
  async onParticipantJoined(participantId: string): Promise<void> {
    if (!this.isTracking || !this.meetingSessionId) return;
    if (participantId === this.currentParticipantId) return;
    this.participantCount++;
  }

  /** Remote participant left: count only. Their own client closes their row. */
  async onParticipantLeft(participantId: string): Promise<void> {
    if (!this.isTracking || !this.meetingSessionId) return;
    if (participantId === this.currentParticipantId) return;
    this.participantCount = Math.max(0, this.participantCount - 1);
  }

  /**
   * Local participant left. Closes our own participant row through the
   * ticket-gated participant_leave action and stops the heartbeats. The shared
   * session is NOT ended here: the server-side reaper closes it once the
   * heartbeats stop. Idempotent (guarded by hasEnded) so screen unmount and
   * the Jitsi leave event can both call it safely.
   */
  async onLocalParticipantLeft(reason = 'normal'): Promise<void> {
    if (!this.isTracking || this.hasEnded) return;
    this.hasEnded = true;
    this.stopHeartbeat();
    if (this.currentParticipantId) {
      await this.markParticipantLeft(this.currentParticipantId, reason);
    }
    this.cleanup();
  }

  private async markParticipantLeft(participantId: string, reason: string): Promise<void> {
    if (!this.ticket || !this.meetingSessionId) return;
    try {
      await leaveMeetingParticipant({
        ticket: this.ticket,
        meetingSessionId: this.meetingSessionId,
        participantId,
        reason,
      });
    } catch {
      // Ignore.
    }
  }

  cleanup(): void {
    this.stopHeartbeat();
    this.isTracking = false;
    this.meetingSessionId = null;
    this.currentParticipantId = null;
    this.params = null;
    this.ticket = null;
    this.participantCount = 0;
  }
}
