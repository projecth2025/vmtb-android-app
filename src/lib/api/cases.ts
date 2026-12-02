import { supabase } from '../supabase';
import { CaseSummary, CaseDetail, Role, PickedCaseFile } from '../../types';
import { getUploadConfig, uploadFile } from './uploads';
import { makeUuid } from './config';
import { triggerApplyRedactionChanges } from './pipeline';

export async function fetchCases(
  userId: string,
  role: Role,
  linkedClinicianId: string | null,
  archived = false,
): Promise<CaseSummary[]> {
  if (role === 'mtb_expert') {
    const { data: membership, error: membershipError } = await supabase
      .from('mtb_members')
      .select('mtb_id')
      .eq('user_id', userId);
    if (membershipError) throw membershipError;
    const mtbIds = (membership ?? []).map((row: { mtb_id: string }) => row.mtb_id);
    if (mtbIds.length === 0) return [];
    const { data: shares, error: shareError } = await supabase
      .from('mtb_cases')
      .select('case_id')
      .in('mtb_id', mtbIds);
    if (shareError) throw shareError;
    const caseIds = [...new Set((shares ?? []).map((row: { case_id: string }) => row.case_id))];
    if (caseIds.length === 0) return [];
    const { data, error } = await supabase
      .from('cases_viewer_safe')
      .select('*')
      .in('id', caseIds)
      .is('archived_at', null)
      .order('created_at', { ascending: false });
    if (error) throw error;
    return (data ?? []) as CaseSummary[];
  }

  const ownerId = role === 'site_data_coordinator' ? linkedClinicianId : userId;
  if (!ownerId) return [];
  const query = supabase
    .from('cases')
    .select('*')
    .eq('owner_id', ownerId)
    .order('created_at', { ascending: false });
  const { data, error} = archived
    ? await query.not('archived_at', 'is', null)
    : await query.is('archived_at', null);
  if (error) throw error;
  return (data ?? []) as CaseSummary[];
}

export async function fetchCase(caseId: string, mtbId: string | null = null): Promise<CaseDetail> {
  const opinionsQuery = supabase.from('case_opinions').select('*').eq('case_id', caseId).order('created_at');
  const [{ data: row, error }, documents, questions, opinions, followups, extra, treatment] = await Promise.all([
    supabase.from('cases_viewer_safe').select('*').eq('id', caseId).maybeSingle(),
    supabase.from('case_documents').select('*').eq('case_id', caseId).order('created_at'),
    supabase.from('case_questions').select('*').eq('case_id', caseId).order('created_at'),
    mtbId ? opinionsQuery.eq('mtb_id', mtbId) : opinionsQuery,
    supabase.from('case_follow_ups').select('*').eq('case_id', caseId).order('created_at', { ascending: false }),
    supabase.from('case_additional_documents').select('*').eq('case_id', caseId),
    supabase.from('case_treatment_plans').select('*').eq('case_id', caseId).maybeSingle(),
  ]);
  for (const result of [documents, questions, opinions, followups, extra, treatment]) {
    if (result.error) throw result.error;
  }
  if (error) throw error;
  if (!row) throw new Error('This case is no longer available.');
  return {
    ...(row as CaseSummary),
    documents: documents.data ?? [],
    questions: questions.data ?? [],
    opinions: opinions.data ?? [],
    followups: followups.data ?? [],
    extra: extra.data ?? [],
    treatmentPlan: (treatment.data as CaseDetail['treatmentPlan']) ?? null,
  };
}

export async function createAndProcessCase(input: {
  patientName: string;
  cancerType: string;
  abbreviation: string;
  explanation: string;
  files: PickedCaseFile[];
  sample?: boolean;
}): Promise<string | null> {
  if (input.sample) return null;
  if (!input.files.length && !input.explanation.trim()) {
    throw new Error('Add at least one document or explain the case before creating it.');
  }
  const upload = await getUploadConfig();
  for (const file of input.files) await uploadFile(file, upload);
  const { data: generatedName, error: nameError } = await supabase.rpc('generate_case_name', {
    p_abbreviation: input.abbreviation,
  });
  if (nameError) throw nameError;

  // One RPC, one transaction (issue #65): the case row, its documents, the
  // explanation AND the first (pending) pipeline run are created all-or-
  // nothing, so an interrupted creation can never leave a case "In Progress"
  // with nothing processing it — the old direct insert could. The owner
  // comes from effective_owner_id() server-side (the linked clinician for a
  // coordinator), which is what callers used to pass in themselves.
  const { data, error } = await supabase.rpc('create_case_with_initial_run', {
    p_case_name: generatedName,
    p_cancer_type: input.cancerType,
    p_patient_name: input.patientName.trim() || 'Anonymous',
    p_patient_age: null,
    p_patient_sex: null,
    p_summary: null,
    p_request_id: upload.requestId,
    p_documents: input.files.map((file) => ({
      type: 'Clinical',
      file_name: file.name,
      size: `${(file.size / 1024).toFixed(2)} KB`,
      storage_path: `${upload.prefix}${file.name}`,
    })),
    p_questions: [],
    p_mtb_ids: [],
    p_case_explanation: input.explanation.trim() || null,
    p_session_id: makeUuid(),
  });
  if (error) throw error;
  const created = data as { case: { id: string }; run: { id: string } };

  // Start the run the RPC just created. If this fails (or the app closes
  // first) the run simply stays `pending`: get_case_run_state and the
  // stale-run reaper surface it as "didn't start" with a Retry — same as
  // the web. No fallback to the untracked converter trigger (no run_id):
  // that is the issue #65 path that left cases stuck.
  try {
    await triggerApplyRedactionChanges(created.run.id);
  } catch (e) {
    console.error('[cases] case created, but starting its run failed; it will be offered as a Retry', e);
  }
  return created.case.id;
}

export async function archiveCase(caseId: string) {
  const { data, error } = await supabase.rpc('archive_case', { p_case_id: caseId });
  if (error) throw error;
  if (!data) throw new Error('Only the case owner can archive this case.');
}

export async function restoreCase(caseId: string) {
  const { data, error } = await supabase.rpc('restore_case', { p_case_id: caseId });
  if (error) throw error;
  if (!data || (Array.isArray(data) && data.length === 0)) {
    throw new Error('Only the case owner can restore this case.');
  }
}

export async function saveSummary(
  caseId: string,
  generation: number,
  summary: string,
  age: number | null,
  sex: string | null,
  patientName: string | null,
  cancerType: string,
  verify = false,
) {
  const { data, error } = await supabase.rpc('save_case_summary_edit', {
    p_case_id: caseId,
    p_generation: generation,
    p_summary: summary,
    p_patient_name: patientName,
    p_patient_age: age,
    p_patient_sex: sex ?? '',
    p_cancer_type: cancerType,
    p_verify: verify,
  });
  if (error) throw error;
  return Array.isArray(data) ? data[0] : data;
}

export async function deleteCaseCascade(caseId: string) {
  const steps = [
    supabase.from('case_opinions').delete().eq('case_id', caseId),
    supabase.from('case_questions').delete().eq('case_id', caseId),
    supabase.from('case_documents').delete().eq('case_id', caseId),
    supabase.from('case_additional_documents').delete().eq('case_id', caseId),
    supabase.from('case_follow_ups').delete().eq('case_id', caseId),
    supabase.from('case_treatment_plans').delete().eq('case_id', caseId),
    supabase.from('mtb_cases').delete().eq('case_id', caseId),
  ];
  const results = await Promise.all(steps);
  const failure = results.find((result) => result.error)?.error;
  if (failure) throw failure;
  const result = await supabase.from('cases').delete().eq('id', caseId);
  if (result.error) throw result.error;
}
