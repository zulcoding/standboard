import crypto from 'crypto';
import type { StandupEntry, TeamMember } from '../types/standup';
import { isValidIsoDate, validateStandupInput } from '../utils/standupLogic';
import { cleanString, formatCurrentTimeShort } from './requestValues';
import type { CarryOverInput, MemberCreateInput, StandupCreateInput } from './standupMemberSchemas';
import type { WorkspaceStore } from './store';

const INVALID_DATE = 'Invalid calendar date (expected valid YYYY-MM-DD).';
const ALLOWED_MOODS = new Set(['focused', 'energized', 'blocked', 'steady']);
const ALLOWED_SOURCES = new Set(['manual', 'ai-interview', 'transcript', 'import']);

function lineText(line: StandupCreateInput['plans'][number]) {
  return typeof line === 'string' ? line : line.text ?? '';
}

function cleanLines(lines: StandupCreateInput['plans']): string[] {
  return lines.map((line) => cleanString(lineText(line), 400)).filter(Boolean);
}

export function prepareStandupCreate(body: StandupCreateInput) {
  return {
    memberId: cleanString(body.memberId, 80),
    divisionId: body.divisionId,
    date: cleanString(body.date, 20),
    plans: cleanLines(body.plans),
    completed: cleanLines(body.completed),
    blockers: cleanLines(body.blockers),
    mood: cleanString(body.mood, 20),
    source: cleanString(body.source, 20),
  };
}

export function prepareCarryOver(body: CarryOverInput): CarryOverInput {
  return { taskId: cleanString(body.taskId, 80), date: cleanString(body.date, 20) };
}

export function prepareMemberCreate(body: MemberCreateInput): MemberCreateInput {
  return {
    name: cleanString(body.name, 80),
    role: cleanString(body.role, 80),
    email: cleanString(body.email, 120),
    timezone: cleanString(body.timezone, 60),
    divisionId: body.divisionId,
  };
}

export function saveStandup(store: WorkspaceStore, input: StandupCreateInput) {
  const { memberId, divisionId, date } = input;
  if (!isValidIsoDate(date)) {
    return { status: 400, body: { error: INVALID_DATE } } as const;
  }

  const plans = input.plans.map(lineText).filter(Boolean);
  const completed = input.completed.map(lineText).filter(Boolean);
  const blockers = input.blockers.map(lineText).filter(Boolean);
  const check = validateStandupInput({ plans, completed, blockers });
  if (!check.valid) {
    return { status: 400, body: { error: check.error || 'Invalid standup payload.' } } as const;
  }

  return store.transact((draft) => {
    const member = draft.members.find((item) => item.id === memberId);
    if (!member) {
      return { commit: false, value: { status: 404, body: { error: 'Team member not found.' } } } as const;
    }
    if (!member.active || member.divisionId !== divisionId) {
      return {
        commit: false,
        value: { status: 400, body: { error: 'Team member does not belong to this active division.' } },
      } as const;
    }

    const existingIndex = draft.entries.findIndex(
      (entry) => entry.memberId === memberId && entry.divisionId === divisionId && entry.date === date
    );
    const entry: StandupEntry = {
      id: existingIndex >= 0 ? draft.entries[existingIndex].id : `e-${crypto.randomUUID().slice(0, 8)}`,
      memberId,
      divisionId,
      date,
      plans: plans.map((text, index) => ({ id: `pl-${Date.now()}-${index}`, text })),
      completed: completed.map((text, index) => ({ id: `cp-${Date.now()}-${index}`, text })),
      blockers: blockers.map((text, index) => ({ id: `bl-${Date.now()}-${index}`, text })),
      mood: (input.mood && ALLOWED_MOODS.has(input.mood) ? input.mood : 'focused') as StandupEntry['mood'],
      updatedAt: `${formatCurrentTimeShort()} Local`,
      source: (input.source && ALLOWED_SOURCES.has(input.source) ? input.source : 'manual') as StandupEntry['source'],
    };

    if (existingIndex >= 0) {
      draft.entries[existingIndex] = entry;
    } else {
      draft.entries.push(entry);
    }

    return { commit: true, value: { status: 200, body: { entry, workspace: draft } } } as const;
  });
}

export function carryOverStandup(store: WorkspaceStore, { taskId, date }: CarryOverInput) {
  if (!isValidIsoDate(date)) {
    return { status: 400, body: { error: INVALID_DATE } } as const;
  }

  return store.transact((draft) => {
    const task = draft.tasks.find((item) => item.id === taskId);
    if (!task) {
      return { commit: false, value: { status: 404, body: { error: 'Task not found.' } } } as const;
    }

    const existing = draft.entries.find(
      (entry) => entry.memberId === task.assigneeId && entry.divisionId === task.divisionId && entry.date === date
    );

    const plan = () => ({
      id: `co-${Date.now()}`,
      text: task.title,
      linkedTaskId: task.id,
      source: 'carryover' as const,
    });
    if (existing) {
      const alreadyLinked = existing.plans.some(
        (item) => item.linkedTaskId === task.id || item.text.toLowerCase() === task.title.toLowerCase()
      );
      if (!alreadyLinked) {
        existing.plans.push(plan());
        existing.updatedAt = `${formatCurrentTimeShort()} Local`;
      }
    } else {
      draft.entries.push({
        id: `e-${crypto.randomUUID().slice(0, 8)}`,
        memberId: task.assigneeId,
        divisionId: task.divisionId,
        date,
        plans: [plan()],
        completed: [],
        blockers: [],
        mood: 'focused',
        updatedAt: `${formatCurrentTimeShort()} Local`,
        source: 'manual',
      });
    }

    return { commit: true, value: { status: 200, body: { workspace: draft } } } as const;
  });
}

export function createMember(store: WorkspaceStore, { name, role, divisionId, email, timezone }: MemberCreateInput) {
  if (!name || !role) {
    return { status: 400, body: { error: 'Name, role, and valid division are required.' } } as const;
  }

  return store.transact((draft) => {
    const parts = name.split(/\s+/).filter(Boolean);
    const initials = (parts.length >= 2 ? `${parts[0][0]}${parts[parts.length - 1][0]}` : name.slice(0, 2)).toUpperCase();

    const palettes = [
      { bg: '#D1FAE5', text: '#065F46' },
      { bg: '#DBEAFE', text: '#1E40AF' },
      { bg: '#EDE9FE', text: '#5B21B6' },
      { bg: '#FEF3C7', text: '#92400E' },
      { bg: '#FCE7F3', text: '#9D174D' },
    ];
    const palette = palettes[draft.members.length % palettes.length];
    const member: TeamMember = {
      id: `m-${crypto.randomUUID().slice(0, 8)}`,
      name,
      initials,
      role,
      divisionId,
      avatarBg: palette.bg,
      avatarText: palette.text,
      email: email || `${name.toLowerCase().replace(/[^a-z0-9]/g, '.')}@standboard.team`,
      timezone: timezone || 'UTC',
      active: true,
    };

    draft.members.push(member);
    return { commit: true, value: { status: 201, body: { member, workspace: draft } } } as const;
  });
}
