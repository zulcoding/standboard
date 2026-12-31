import crypto from 'crypto';
import type { DivisionId, LiveDraftActivity, LiveSessionMessage, LiveSessionRecord, WorkspaceState } from '../types/standup';
import { getDefaultLiveSessionId, isValidIsoDate, LIVE_ROOM_MESSAGE_MAX_LENGTH, selectPublishableLiveDrafts } from '../utils/standupLogic';
import type { LiveDraftCreateInput, LiveDraftPatchInput, LiveMessageCreateInput, LivePublishInput, LiveSessionCreateInput } from './liveRoomSchemas';
import { cleanString, formatCurrentTimeShort } from './requestValues';
import type { WorkspaceStore } from './store';

export const ALLOWED_DIVISIONS = new Set<DivisionId>(['engineering', 'm2mpd', 'design']);

export function validateSessionOwnership(
  workspace: WorkspaceState,
  divisionId: DivisionId,
  rawSessionId: unknown
): { ok: true; sessionId: string } | { ok: false; error: string } {
  if (rawSessionId !== undefined && typeof rawSessionId === 'string' && !rawSessionId.trim()) {
    return { ok: false, error: 'Session ID cannot be empty.' };
  }
  const sessionId =
    typeof rawSessionId === 'string' && rawSessionId.trim()
      ? cleanString(rawSessionId, 80)
      : getDefaultLiveSessionId(divisionId);

  const registered = workspace.liveSessions?.find((session) => session.id === sessionId);
  if (registered && registered.divisionId !== divisionId) {
    return { ok: false, error: 'Live session belongs to a different division.' };
  }
  if (!registered && sessionId !== getDefaultLiveSessionId(divisionId)) {
    return { ok: false, error: 'Live session is not available in this division.' };
  }
  return { ok: true, sessionId };
}

function rejectWrite<Status extends 400 | 404>(status: Status, error: string) {
  return { commit: false as const, value: { status, body: { error } } };
}

function commitWrite<Status extends 200 | 201, Body>(status: Status, body: Body) {
  return { commit: true as const, value: { status, body } };
}

export function createLiveSession(store: WorkspaceStore, { divisionId, title: rawTitle }: LiveSessionCreateInput) {
  const title = cleanString(rawTitle, 80) || 'Concurrent Standup Session';
  return store.transact((draft) => {
    const sessions = (draft.liveSessions ??= []);
    const defaultSessionId = getDefaultLiveSessionId(divisionId);
    if (!sessions.some((session) => session.id === defaultSessionId)) {
      const divName = draft.divisions.find((division) => division.id === divisionId)?.name ?? divisionId;
      sessions.push({ id: defaultSessionId, divisionId, title: `${divName} Main Session`, createdAt: new Date().toISOString() });
    }
    const session: LiveSessionRecord = {
      id: `session-${divisionId}-${crypto.randomUUID().slice(0, 8)}`,
      divisionId,
      title,
      createdAt: new Date().toISOString(),
    };
    sessions.push(session);
    return commitWrite(201, { session, workspace: draft });
  });
}

export function prepareLiveMessage(body: LiveMessageCreateInput) {
  const text = body.text.trim();
  if (!text) return { ok: false as const, error: 'Message text is required.' };
  if (text.length > LIVE_ROOM_MESSAGE_MAX_LENGTH) {
    return { ok: false as const, error: `Room messages are limited to ${LIVE_ROOM_MESSAGE_MAX_LENGTH.toLocaleString('en-US')} characters. Shorten or split your message and try again.` };
  }
  return { ok: true as const, text };
}

export function postLiveMessage(store: WorkspaceStore, body: LiveMessageCreateInput, text: string) {
  const { divisionId } = body;
  const role = body.role === 'ai-interviewer' || body.role === 'transcript' ? body.role : 'member';
  const requestedSpeakerId = cleanString(body.speakerId, 80);

  return store.transact((draft) => {
    const sessionCheck = validateSessionOwnership(draft, divisionId, body.sessionId);
    if (!sessionCheck.ok) return rejectWrite(400, sessionCheck.error);
    let speakerId = requestedSpeakerId;
    let speakerName = cleanString(body.speakerName, 80);

    if (role === 'ai-interviewer') {
      speakerId = speakerId || 'ai';
      speakerName = speakerName || 'StandBoard AI Interviewer';
    } else {
      const member = draft.members.find((item) => item.id === requestedSpeakerId && item.divisionId === divisionId && item.active);
      if (!member) return rejectWrite(400, 'Speaker must be an active member of this division.');
      speakerId = member.id;
      speakerName = speakerName || member.name;
    }

    const message: LiveSessionMessage = {
      id: `lm-${crypto.randomUUID().slice(0, 8)}`,
      divisionId,
      sessionId: sessionCheck.sessionId,
      speakerId,
      speakerName,
      role,
      text,
      timestamp: formatCurrentTimeShort(),
    };
    draft.liveMessages.push(message);

    // Retain up to 80 messages per division+session without evicting other divisions
    const sessionMsgIndices: number[] = [];
    draft.liveMessages.forEach((item, index) => {
      if (item.divisionId === divisionId && item.sessionId === sessionCheck.sessionId) sessionMsgIndices.push(index);
    });
    if (sessionMsgIndices.length > 80) {
      const dropIndices = new Set(sessionMsgIndices.slice(0, sessionMsgIndices.length - 80));
      draft.liveMessages = draft.liveMessages.filter((_, index) => !dropIndices.has(index));
    }
    return commitWrite(201, { message, workspace: draft });
  });
}

export function prepareLiveDrafts(body: LiveDraftCreateInput) {
  const items = 'drafts' in body ? body.drafts : [body];
  if (!items.length) return { ok: false as const, error: 'At least one draft activity is required.' };
  return { ok: true as const, items, divisionId: body.divisionId, sessionId: body.sessionId };
}

export function createLiveDrafts(store: WorkspaceStore, batch: Extract<ReturnType<typeof prepareLiveDrafts>, { ok: true }>) {
  return store.transact((draft) => {
    const added: LiveDraftActivity[] = [];
    for (const item of batch.items) {
      const divisionId = cleanString(item.divisionId ?? batch.divisionId, 40) as DivisionId;
      if (!ALLOWED_DIVISIONS.has(divisionId)) return rejectWrite(400, 'Each draft must specify a valid divisionId.');

      const rawSessionId = item.sessionId !== undefined ? item.sessionId : batch.sessionId;
      const sessionCheck = validateSessionOwnership(draft, divisionId, rawSessionId);
      if (!sessionCheck.ok) return rejectWrite(400, sessionCheck.error);

      const text = cleanString(item.text, 400);
      const memberId = cleanString(item.memberId, 80);
      if (!text) return rejectWrite(400, 'Draft text is required.');
      const owner = draft.members.find((member) => member.id === memberId && member.divisionId === divisionId && member.active);
      if (!owner) return rejectWrite(400, 'Draft owner must be an active member of the selected division.');

      added.push({
        id: `ld-${crypto.randomUUID().slice(0, 8)}`,
        divisionId,
        sessionId: sessionCheck.sessionId,
        memberId: owner.id,
        needsConfirmation: false,
        category: item.category === 'completed' || item.category === 'blocker' ? item.category : 'plan',
        text,
        selected: true,
        source: item.source === 'ai-extract' ? 'ai-extract' : 'manual',
      });
    }
    draft.liveDrafts.push(...added);
    return commitWrite(201, { drafts: added, workspace: draft });
  });
}

export function patchLiveDraft(store: WorkspaceStore, rawId: string, body: LiveDraftPatchInput) {
  const id = cleanString(rawId, 80);
  return store.transact((draft) => {
    const draftItem = draft.liveDrafts.find((item) => item.id === id);
    if (!draftItem) return rejectWrite(404, 'Draft not found.');

    const nextDraft = { ...draftItem };
    if (body.memberId !== undefined) {
      if (!draftItem.divisionId || !ALLOWED_DIVISIONS.has(draftItem.divisionId)) {
        return rejectWrite(400, 'Legacy draft without a division cannot be assigned automatically.');
      }
      const nextMemberId = cleanString(body.memberId, 80);
      const owner = draft.members.find((member) => member.id === nextMemberId && member.divisionId === draftItem.divisionId && member.active);
      if (!owner) return rejectWrite(400, 'Selected owner must be an active member of this division.');
      nextDraft.memberId = owner.id;
      nextDraft.needsConfirmation = false;
    }
    if (body.text !== undefined) {
      const nextText = cleanString(body.text, 400);
      if (!nextText) return rejectWrite(400, 'Draft text cannot be empty.');
      nextDraft.text = nextText;
    }
    if (typeof body.selected === 'boolean') {
      if (body.selected) {
        const { divisionId, sessionId } = nextDraft;
        const hasDivisionAndSession = divisionId && ALLOWED_DIVISIONS.has(divisionId) && sessionId;
        if (hasDivisionAndSession) {
          const sessionCheck = validateSessionOwnership(draft, divisionId, sessionId);
          if (!sessionCheck.ok) return rejectWrite(400, sessionCheck.error);
        }
        const validOwner = hasDivisionAndSession && nextDraft.needsConfirmation !== true && Boolean(nextDraft.memberId) &&
          draft.members.some((member) => member.id === nextDraft.memberId && member.divisionId === nextDraft.divisionId && member.active);
        if (!validOwner) return rejectWrite(400, 'Confirm an active member from this division before selecting this draft.');
      }
      nextDraft.selected = body.selected;
    }
    Object.assign(draftItem, nextDraft);
    return commitWrite(200, { draft: draftItem, workspace: draft });
  });
}

export function prepareLivePublish(body: LivePublishInput) {
  const date = cleanString(body.date, 20);
  if (!isValidIsoDate(date)) return { ok: false as const, error: 'Invalid division or calendar date.' };
  return { ok: true as const, date };
}

export function publishLiveDrafts(store: WorkspaceStore, { divisionId, sessionId }: LivePublishInput, date: string) {
  return store.transact((draft) => {
    const sessionCheck = validateSessionOwnership(draft, divisionId, sessionId);
    if (!sessionCheck.ok) return rejectWrite(400, sessionCheck.error);

    const { matched: selectedDrafts, unconfirmed } = selectPublishableLiveDrafts(
      draft.liveDrafts, draft.members, divisionId, sessionCheck.sessionId,
    );
    if (!selectedDrafts.length) return rejectWrite(400, 'Select at least one confirmed draft activity in this division session to publish.');
    if (unconfirmed.length) return rejectWrite(400, 'All selected drafts must have a confirmed active member from this division before publishing.');

    const byMember = new Map<string, LiveDraftActivity[]>();
    for (const item of selectedDrafts) {
      const ownerId = item.memberId!;
      const list = byMember.get(ownerId) ?? [];
      list.push(item);
      byMember.set(ownerId, list);
    }
    for (const [memberId, items] of byMember) {
      let entry = draft.entries.find((item) => item.memberId === memberId && item.divisionId === divisionId && item.date === date);
      if (!entry) {
        entry = {
          id: `e-${crypto.randomUUID().slice(0, 8)}`,
          memberId,
          divisionId,
          date,
          plans: [],
          completed: [],
          blockers: [],
          mood: 'focused',
          updatedAt: `${formatCurrentTimeShort()} Local`,
          source: 'ai-interview',
        };
        draft.entries.push(entry);
      }
      for (const item of items) {
        const standupItem = { id: `pub-${crypto.randomUUID().slice(0, 6)}`, text: item.text, source: 'ai-interview' as const };
        if (item.category === 'plan') entry.plans.push(standupItem);
        else if (item.category === 'completed') entry.completed.push(standupItem);
        else entry.blockers.push(standupItem);
      }
      entry.updatedAt = `${formatCurrentTimeShort()} Local`;
      entry.source = 'ai-interview';
    }
    const publishedIds = new Set(selectedDrafts.map((item) => item.id));
    draft.liveDrafts = draft.liveDrafts.filter((item) => !publishedIds.has(item.id));
    return commitWrite(200, { publishedCount: selectedDrafts.length, workspace: draft });
  });
}
