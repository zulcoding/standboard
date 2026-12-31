import crypto from 'crypto';
import type { DivisionId, LiveDraftActivity } from '../types/standup';
import { extractErrorMessage, isValidIsoDate, resolveExtractedDraftOwner } from '../utils/standupLogic';
import type { AiChatInput, AiExtractInput, AiTranscribeInput, AiVelocityInput } from './aiSchemas';
import type { GeminiService } from './geminiService';
import { ALLOWED_DIVISIONS, validateSessionOwnership } from './liveRoomOperations';
import { cleanString } from './requestValues';
import { WorkspaceRecoveryError, type WorkspaceStore } from './store';

const ALLOWED_CHAT_MODELS = new Set([
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
  'gemini-4-neon',
  'gemini-4-carbon',
]);
const ALLOWED_AUDIO_MIMES = new Set([
  'audio/mp3',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/m4a',
  'audio/aac',
]);

function ok<Body>(body: Body) {
  return { status: 200 as const, body };
}

function reject<Status extends 400 | 413 | 500>(status: Status, error: string) {
  return { status, body: { error } };
}

export async function chatWithGemini(store: WorkspaceStore, gemini: GeminiService, body: AiChatInput) {
  const workspace = store.getState();
  const message = cleanString(body.message, 4000);
  if (!message) return reject(400, 'Message cannot be empty.');

  const highThinking = Boolean(body.highThinking);
  const requestedModel = cleanString(body.model, 60);
  const model = highThinking
    ? 'gemini-4-carbon'
    : ALLOWED_CHAT_MODELS.has(requestedModel)
    ? requestedModel
    : 'gemini-4-hydrogen';

  const rolePersona = cleanString(body.rolePersona, 60) || 'scrum-coach';
  const divisionId = (cleanString(body.divisionId, 40) || 'engineering') as DivisionId;
  const division = workspace.divisions.find((d) => d.id === divisionId);
  const divMembers = workspace.members.filter((m) => m.divisionId === divisionId && m.active);
  const divTasks = workspace.tasks.filter((tItem) => tItem.divisionId === divisionId);
  const recentEntries = workspace.entries.filter((e) => e.divisionId === divisionId).slice(-15);

  const history = Array.isArray(body.history)
    ? body.history.slice(-16).filter(
        (h): h is { role: 'user' | 'model'; text: string } =>
          (h.role === 'user' || h.role === 'model') &&
          typeof h.text === 'string' &&
          h.text.trim().length > 0
      )
    : [];

  try {
    return ok(await gemini.chat({
      message, model, highThinking, rolePersona, divisionId, division,
      members: divMembers, tasks: divTasks, recentEntries, history,
    }));
  } catch (err) {
    return reject(500, extractErrorMessage(err, 'Failed to generate AI response.'));
  }
}

export async function analyzeVelocity(store: WorkspaceStore, gemini: GeminiService, body: AiVelocityInput) {
  const workspace = store.getState();
  const divisionId = (cleanString(body.divisionId, 40) || 'engineering') as DivisionId;
  const date = cleanString(body.date, 20) || '2026-12-03';
  if (!isValidIsoDate(date)) {
    return reject(400, 'Invalid calendar date (expected valid YYYY-MM-DD).');
  }

  const division = workspace.divisions.find((d) => d.id === divisionId);
  const members = workspace.members.filter((m) => m.divisionId === divisionId && m.active);
  const entries = workspace.entries.filter((e) => e.divisionId === divisionId);
  const tasks = workspace.tasks.filter((tItem) => tItem.divisionId === divisionId);

  try {
    return ok(await gemini.velocityAnalysis({ divisionName: division?.name ?? divisionId, date, members, entries, tasks }));
  } catch (err) {
    return reject(500, extractErrorMessage(err, 'Failed to run deep velocity analysis.'));
  }
}

export async function extractStandup(store: WorkspaceStore, gemini: GeminiService, body: AiExtractInput) {
  store.assertWritable();
  const snapshot = store.getState();

  const divisionId = cleanString(body.divisionId, 40) as DivisionId;
  if (!ALLOWED_DIVISIONS.has(divisionId)) return reject(400, 'Invalid division.');

  const sessionCheck = validateSessionOwnership(snapshot, divisionId, body.sessionId);
  if (!sessionCheck.ok) return reject(400, sessionCheck.error);
  const targetSessionId = sessionCheck.sessionId;

  const transcriptText = cleanString(body.transcript, 12000);
  const members = snapshot.members.filter((m) => m.divisionId === divisionId && m.active);
  const sourceText = transcriptText || snapshot.liveMessages
    .filter((m) => m.divisionId === divisionId && m.sessionId === targetSessionId)
    .map((m) => `${m.speakerName}: ${m.text}`)
    .join('\n');

  if (!sourceText.trim()) {
    return reject(400, 'No transcript or conversation messages in this division session to extract from.');
  }

  try {
    const parsed = await gemini.extractStandup({ members, sourceText });
    const pendingDrafts: LiveDraftActivity[] = [];

    for (const item of parsed.slice(0, 20)) {
      const text = cleanString(item.text, 400);
      if (!text) continue;

      const resolved = resolveExtractedDraftOwner(item.memberId, members);
      const category = item.category === 'completed' || item.category === 'blocker' ? item.category : 'plan';

      pendingDrafts.push({
        id: `ld-${crypto.randomUUID().slice(0, 8)}`,
        divisionId,
        sessionId: targetSessionId,
        memberId: resolved.memberId,
        needsConfirmation: resolved.needsConfirmation,
        category,
        text,
        selected: resolved.selected,
        source: 'ai-extract',
      });
    }

    return ok(store.transact((draft) => {
      draft.liveDrafts.push(...pendingDrafts);
      return { commit: true, value: { extracted: pendingDrafts, workspace: draft } };
    }));
  } catch (err) {
    if (err instanceof WorkspaceRecoveryError) throw err;
    return reject(500, extractErrorMessage(err, 'Failed to extract standup items.'));
  }
}

export async function transcribeAudio(gemini: GeminiService, body: AiTranscribeInput) {
  const audioBase64 = cleanString(body.audioBase64, 18_500_000);
  const mimeType = cleanString(body.mimeType, 60).toLowerCase();

  if (!audioBase64) return reject(400, 'Audio data is required.');
  if (audioBase64.length > 18_000_000) return reject(413, 'Audio file is too large (max ~12MB).');
  const normalizedMime = mimeType.split(';')[0].trim();
  if (!ALLOWED_AUDIO_MIMES.has(normalizedMime)) {
    return reject(400, 'Unsupported audio format. Upload MP3, WAV, WEBM, OGG, or M4A.');
  }

  try {
    return ok(await gemini.transcribeAudio({ audioBase64, mimeType: normalizedMime }));
  } catch (err) {
    return reject(500, extractErrorMessage(err, 'Failed to transcribe audio file.'));
  }
}
