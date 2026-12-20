import { supabase } from '../supabase';
import { MTB, Role } from '../../types';
import { randomJoinCode } from './config';
import { fetchCases } from './cases';

type MtbBoardRow = { id: string; name: string; owner_id: string };

export async function fetchMTBs(userId: string, role: Role, linkedClinicianId: string | null): Promise<MTB[]> {
  const ownerId = role === 'site_data_coordinator' ? linkedClinicianId : userId;
  const ownedQuery = ownerId
    ? supabase.from('mtbs').select('*').eq('owner_id', ownerId)
    : Promise.resolve({ data: [], error: null } as { data: unknown[]; error: null });
  const [ownedResult, membershipResult] = await Promise.all([
    ownedQuery,
    supabase.from('mtb_members').select('mtb_id').eq('user_id', userId),
  ]);
  if (ownedResult.error) throw ownedResult.error;
  if (membershipResult.error) throw membershipResult.error;
  const memberIds = (membershipResult.data ?? []).map((row: { mtb_id: string }) => row.mtb_id);
  const memberResult = memberIds.length
    ? await supabase.from('mtbs').select('*').in('id', memberIds)
    : { data: [], error: null } as { data: unknown[]; error: null };
  if (memberResult.error) throw memberResult.error;
  const boards = [...new Map(
    [...(ownedResult.data ?? []), ...(memberResult.data ?? [])].map((board: any) => [board.id, board]),
  ).values()] as any[];

  return Promise.all(
    boards.map(async (board) => {
      const [members, shares] = await Promise.all([
        supabase.from('mtb_members').select('id', { count: 'exact', head: true }).eq('mtb_id', board.id),
        supabase.from('mtb_cases').select('case_id').eq('mtb_id', board.id),
      ]);
      if (shares.error) throw shares.error;
      return {
        id: board.id,
        name: board.name,
        owner_id: board.owner_id,
        join_code: board.join_code,
        notification_enabled: board.notification_enabled ?? true,
        case_ids: (shares.data ?? []).map((row: { case_id: string }) => row.case_id),
        member_count: (members.count ?? 0) + 1,
      } as MTB;
    }),
  );
}

export async function createMTB(name: string, ownerId: string): Promise<MTB> {
  const { data, error } = await supabase
    .from('mtbs')
    .insert({ owner_id: ownerId, name: name.trim(), join_code: randomJoinCode() })
    .select()
    .single();
  if (error) throw error;
  return data as MTB;
}

export async function joinMTB(code: string) {
  const { error } = await supabase.rpc('join_mtb_by_code', { p_join_code: code.trim().toUpperCase() });
  if (error) throw error;
}

export async function fetchMtbBoard(mtbId: string) {
  const { data, error } = await supabase.from('mtbs').select('*').eq('id', mtbId).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error('This MTB is no longer available.');
  return data;
}

export async function fetchMtbCaseIds(mtbId: string): Promise<string[]> {
  const { data, error } = await supabase.from('mtb_cases').select('case_id').eq('mtb_id', mtbId);
  if (error) throw error;
  return (data ?? []).map((row: { case_id: string }) => row.case_id);
}

export async function addCaseToMtb(mtbId: string, caseId: string) {
  const { error } = await supabase.from('mtb_cases').insert({ mtb_id: mtbId, case_id: caseId });
  if (error) throw error;
}

export async function removeCaseFromMtb(mtbId: string, caseId: string) {
  const { error } = await supabase.from('mtb_cases').delete().eq('mtb_id', mtbId).eq('case_id', caseId);
  if (error) throw error;
}

export async function renameMtb(mtbId: string, name: string, ownerId: string) {
  const { error } = await supabase
    .from('mtbs')
    .update({ name: name.trim() })
    .eq('id', mtbId)
    .eq('owner_id', ownerId);
  if (error) throw error;
}

export async function leaveMtb(mtbId: string) {
  // issue #92: direct client DELETE on mtb_members is blocked by RLS (and
  // would silently delete 0 rows); leave_mtb() removes only the caller's row.
  const { error } = await supabase.rpc('leave_mtb', { p_mtb_id: mtbId });
  if (error) throw error;
}

export async function setMtbNotifications(mtbId: string, enabled: boolean) {
  const { error } = await supabase.from('mtbs').update({ notification_enabled: enabled }).eq('id', mtbId);
  if (error) throw error;
}

export async function fetchAvailableCasesForMtb(userId: string, role: Role, linkedClinicianId: string | null, sharedIds: string[]) {
  const ownCases = await fetchCases(userId, role, linkedClinicianId);
  return ownCases.filter((item) => item.summary_status === 'verified' && !item.archived_at && !sharedIds.includes(item.id));
}

export async function fetchMtbSharedCases(caseIds: string[]) {
  if (!caseIds.length) return [];
  const { data, error } = await supabase
    .from('cases_viewer_safe')
    .select('*')
    .in('id', caseIds)
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data ?? [];
}

/**
 * Every MTB this account can share a case to: boards owned by the effective
 * owner (SDC: the linked clinician) plus the user's own memberships — the same
 * set the web's `mtbs` context offers in "Add to MTBs".
 */
export async function fetchShareableMtbBoards(
  userId: string,
  effectiveOwnerId: string | null,
): Promise<{ id: string; name: string; owner_id: string }[]> {
  const [ownedResult, membershipResult] = await Promise.all([
    effectiveOwnerId
      ? supabase.from('mtbs').select('id, name, owner_id').eq('owner_id', effectiveOwnerId).order('name')
      : Promise.resolve({ data: [], error: null } as { data: { id: string; name: string; owner_id: string }[]; error: null }),
    supabase.from('mtb_members').select('mtb_id').eq('user_id', userId),
  ]);
  if (ownedResult.error) throw ownedResult.error;
  if (membershipResult.error) throw membershipResult.error;
  const memberIds = (membershipResult.data ?? []).map((row: { mtb_id: string }) => row.mtb_id);
  const memberResult = memberIds.length
    ? await supabase.from('mtbs').select('id, name, owner_id').in('id', memberIds).order('name')
    : { data: [], error: null } as { data: { id: string; name: string; owner_id: string }[]; error: null };
  if (memberResult.error) throw memberResult.error;
  return [...new Map(
    [...(ownedResult.data ?? []), ...(memberResult.data ?? [])].map((board) => [board.id, board]),
  ).values()];
}

/** MTBs the case is currently shared with, with owner for the Owner/Member badge. */
export async function fetchCaseSharedMtbs(caseId: string): Promise<MtbBoardRow[]> {
  const { data, error } = await supabase
    .from('mtb_cases')
    .select('mtb_id, mtbs ( id, name, owner_id )')
    .eq('case_id', caseId);
  if (error) throw error;
  return (data ?? []).flatMap((row: { mtbs: MtbBoardRow | MtbBoardRow[] | null }) => {
    const board = Array.isArray(row.mtbs) ? row.mtbs[0] : row.mtbs;
    return board?.id ? [board] : [];
  });
}

/** Bulk-share a case to several MTBs in one insert (web `addCaseToMTBs`). */
export async function addCaseToMtbs(caseId: string, mtbIds: string[], role: Role) {
  if (mtbIds.length === 0) return;
  if (role === 'mtb_expert') throw new Error('MTB Experts cannot add cases to an MTB');
  const { error } = await supabase
    .from('mtb_cases')
    .insert(mtbIds.map((mtbId) => ({ mtb_id: mtbId, case_id: caseId })));
  if (error) throw error;
}
