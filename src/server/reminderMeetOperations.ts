import crypto from 'crypto';
import type { DivisionId, MeetSpaceRecord, ReminderConfig, ReminderLog } from '../types/standup';
import { isValidMeetUrl } from '../utils/standupLogic';
import type { MeetSpaceCreateInput, ReminderSendInput, ReminderUpdateInput } from './reminderMeetSchemas';
import { cleanString } from './requestValues';
import type { WorkspaceStore } from './store';

const allowedChannels = new Set(['in-app', 'email-digest', 'slack-webhook']);

export function prepareReminderUpdate({ enabled, time, timezone, days, channel, customPrompt }: ReminderUpdateInput) {
  const cleanedTime = cleanString(time, 10);
  if (cleanedTime && !/^\d{2}:\d{2}$/.test(cleanedTime)) {
    return { ok: false as const, error: 'Reminder time must be HH:mm format.' };
  }
  return { ok: true as const, body: { enabled, time, timezone, days, channel, customPrompt }, time: cleanedTime };
}

export function saveReminder(store: WorkspaceStore, divisionId: DivisionId, body: ReminderUpdateInput, time: string) {
  return store.transact((draft) => {
    const existing = draft.reminders.find((reminder) => reminder.divisionId === divisionId);
    const nextChannel = body.channel && allowedChannels.has(body.channel)
      ? (body.channel as ReminderConfig['channel'])
      : existing?.channel ?? 'in-app';
    const nextDays = Array.isArray(body.days)
      ? body.days.filter((day) => typeof day === 'number' && day >= 0 && day <= 6)
      : existing?.days ?? [1, 2, 3, 4, 5];

    if (existing) {
      if (typeof body.enabled === 'boolean') existing.enabled = body.enabled;
      if (time) existing.time = time;
      if (body.timezone) existing.timezone = cleanString(body.timezone, 60);
      existing.days = nextDays;
      existing.channel = nextChannel;
      if (body.customPrompt !== undefined) existing.customPrompt = cleanString(body.customPrompt, 300);
    } else {
      draft.reminders.push({
        id: `rem-${divisionId}`,
        divisionId,
        enabled: Boolean(body.enabled ?? true),
        time: time || '09:00',
        timezone: cleanString(body.timezone, 60) || 'UTC',
        days: nextDays,
        channel: nextChannel,
        customPrompt: cleanString(body.customPrompt, 300) || 'Share your daily standup update.',
      });
    }

    return { commit: true, value: { workspace: draft } };
  });
}

export function recordReminderSend(store: WorkspaceStore, divisionId: DivisionId, body: ReminderSendInput) {
  const recipients = Array.isArray(body.recipientNames)
    ? body.recipientNames.map((name) => cleanString(name, 80)).filter(Boolean)
    : [];
  const message = cleanString(body.message, 300) || 'Friendly reminder to submit your daily standup check-in.';

  return store.transact((draft) => {
    const config = draft.reminders.find((reminder) => reminder.divisionId === divisionId);
    const nowIso = new Date().toISOString();
    if (config) config.lastTriggeredAt = nowIso;
    const targetSummary = recipients.length > 0 ? recipients : ['Pending Team Members'];
    const log: ReminderLog = {
      id: `rlog-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: nowIso,
      divisionId,
      recipientNames: targetSummary,
      channel: config?.channel ?? 'in-app',
      message,
    };

    draft.reminderLogs.unshift(log);
    draft.reminderLogs = draft.reminderLogs.slice(0, 30);
    return {
      commit: true,
      value: {
        logged: true as const,
        notice: `Reminder recorded in audit log for ${targetSummary.length} member(s) (channel: ${log.channel}; external delivery not dispatched).`,
        log,
        workspace: draft,
      },
    };
  });
}

export function prepareMeetSpace(body: MeetSpaceCreateInput) {
  const meetingUri = cleanString(body.meetingUri, 300);
  if (!isValidMeetUrl(meetingUri)) return { ok: false as const, error: 'Invalid Google Meet URL.' };

  const meetingCode = cleanString(body.meetingCode, 60);
  return {
    ok: true as const,
    body: { name: body.name, meetingUri: body.meetingUri, meetingCode: body.meetingCode, divisionId: body.divisionId, title: body.title },
    record: {
      name: cleanString(body.name, 120) || meetingCode,
      meetingUri,
      meetingCode: meetingCode || meetingUri.split('/').pop() || 'standup',
      divisionId: body.divisionId,
      title: cleanString(body.title, 120) || 'Daily Standup Video Meet',
    },
  };
}

export function saveMeetSpace(store: WorkspaceStore, input: Omit<MeetSpaceRecord, 'id' | 'createdAt'>) {
  return store.transact((draft) => {
    const record: MeetSpaceRecord = {
      id: `meet-${crypto.randomUUID().slice(0, 8)}`,
      name: input.name,
      meetingUri: input.meetingUri,
      meetingCode: input.meetingCode,
      createdAt: new Date().toISOString(),
      divisionId: input.divisionId,
      title: input.title,
    };
    draft.meetSpaces.unshift(record);
    draft.meetSpaces = draft.meetSpaces.slice(0, 20);
    return { commit: true, value: { record, workspace: draft } };
  });
}
