import type {
  DailyMetrics,
  DivisionId,
  StandupEntry,
  TaskItem,
  TeamMember,
  VelocityDayPoint,
  VelocityWeekPoint,
} from '../types/standup';

export const LIVE_ROOM_MESSAGE_MAX_LENGTH = 1500;

const DAY_NAMES_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_NAMES_SHORT = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];
const MONTH_NAMES_LONG = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const DAY_NAMES_LONG = [
  'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday',
];

export function isValidIsoDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return false;
  }
  const [y, m, d] = dateStr.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function parseIsoDate(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, (m || 1) - 1, d || 1));
}

export function formatIsoDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDays(dateStr: string, offset: number): string {
  const d = parseIsoDate(dateStr);
  d.setUTCDate(d.getUTCDate() + offset);
  return formatIsoDate(d);
}

export function getMondayOfWeek(dateStr: string): string {
  const d = parseIsoDate(dateStr);
  const day = d.getUTCDay(); // 0=Sun, 1=Mon
  const diff = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diff);
  return formatIsoDate(d);
}

export function formatLongDate(dateStr: string): string {
  const d = parseIsoDate(dateStr);
  return `${DAY_NAMES_LONG[d.getUTCDay()]}, ${MONTH_NAMES_LONG[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

export function formatShortDate(dateStr: string): string {
  const d = parseIsoDate(dateStr);
  return `${MONTH_NAMES_SHORT[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

export function isWeekendDate(dateStr: string): boolean {
  const day = parseIsoDate(dateStr).getUTCDay();
  return day === 0 || day === 6;
}

export function getWeekDates(anchorDate: string): string[] {
  const monday = getMondayOfWeek(anchorDate);
  return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
}

export function getActiveDivisionMembers(
  members: TeamMember[],
  divisionId: DivisionId
): TeamMember[] {
  return members.filter((m) => m.divisionId === divisionId && m.active);
}

export function getDailyMetrics(
  entries: StandupEntry[],
  members: TeamMember[],
  divisionId: DivisionId,
  date: string
): DailyMetrics {
  const activeMembers = getActiveDivisionMembers(members, divisionId);
  const activeIds = new Set(activeMembers.map((m) => m.id));
  const dayEntries = entries.filter(
    (e) => e.divisionId === divisionId && e.date === date && activeIds.has(e.memberId)
  );
  const checkedInMemberIds = new Set(dayEntries.map((e) => e.memberId));

  let plansCount = 0;
  let completedCount = 0;
  let blockersCount = 0;

  for (const entry of dayEntries) {
    plansCount += entry.plans.length;
    completedCount += entry.completed.length;
    blockersCount += entry.blockers.length;
  }

  const activeMembersCount = activeMembers.length;
  const checkedInCount = checkedInMemberIds.size;
  const missingCount = Math.max(0, activeMembersCount - checkedInCount);
  const checkInRate =
    activeMembersCount === 0
      ? 0
      : Math.round((checkedInCount / activeMembersCount) * 100);

  return {
    plansCount,
    completedCount,
    blockersCount,
    checkedInCount,
    missingCount,
    activeMembersCount,
    checkInRate,
  };
}

export function getMissingMembers(
  entries: StandupEntry[],
  members: TeamMember[],
  divisionId: DivisionId,
  date: string
): TeamMember[] {
  const activeMembers = getActiveDivisionMembers(members, divisionId);
  const checkedInIds = new Set(
    entries
      .filter((e) => e.divisionId === divisionId && e.date === date)
      .map((e) => e.memberId)
  );
  return activeMembers.filter((m) => !checkedInIds.has(m.id));
}

export function getCarryOverTasks(
  tasks: TaskItem[],
  divisionId: DivisionId,
  referenceDate: string
): TaskItem[] {
  return tasks
    .filter(
      (t) =>
        t.divisionId === divisionId &&
        t.status !== 'done' &&
        t.dueDate <= referenceDate
    )
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
}

export function computeVelocitySeries(
  entries: StandupEntry[],
  members: TeamMember[],
  divisionId: DivisionId,
  endDate: string,
  daysCount = 10
): VelocityDayPoint[] {
  const result: VelocityDayPoint[] = [];
  for (let i = daysCount - 1; i >= 0; i--) {
    const date = addDays(endDate, -i);
    const d = parseIsoDate(date);
    const weekend = isWeekendDate(date);
    const metrics = getDailyMetrics(entries, members, divisionId, date);
    // Velocity score combines participation (50%), completed throughput (35%), and blocker penalty (-15% max)
    const throughputRatio =
      metrics.plansCount + metrics.completedCount === 0
        ? 0
        : Math.min(
            1,
            (metrics.completedCount * 1.2 + metrics.plansCount * 0.5) /
              Math.max(1, metrics.activeMembersCount * 1.5)
          );
    const blockerPenalty = Math.min(20, metrics.blockersCount * 7);
    const velocityScore = weekend
      ? 0
      : Math.max(
          0,
          Math.min(
            100,
            Math.round(metrics.checkInRate * 0.55 + throughputRatio * 45 - blockerPenalty)
          )
        );

    result.push({
      date,
      label: formatShortDate(date),
      shortDay: DAY_NAMES_SHORT[d.getUTCDay()],
      dayNumber: String(d.getUTCDate()),
      isWeekend: weekend,
      checkedInCount: metrics.checkedInCount,
      activeMembersCount: metrics.activeMembersCount,
      checkInRate: metrics.checkInRate,
      plansCount: metrics.plansCount,
      completedCount: metrics.completedCount,
      blockersCount: metrics.blockersCount,
      velocityScore,
    });
  }
  return result;
}

export function computeWeeklyRollups(
  entries: StandupEntry[],
  members: TeamMember[],
  divisionId: DivisionId,
  anchorDate: string,
  weeksCount = 6
): VelocityWeekPoint[] {
  const currentMonday = getMondayOfWeek(anchorDate);
  const result: VelocityWeekPoint[] = [];

  for (let w = weeksCount - 1; w >= 0; w--) {
    const weekStart = addDays(currentMonday, -w * 7);
    const weekEnd = addDays(weekStart, 6);
    const startD = parseIsoDate(weekStart);
    const endD = parseIsoDate(weekEnd);

    let totalEntries = 0;
    let plansCount = 0;
    let completedCount = 0;
    let blockersCount = 0;
    let weekdayRateSum = 0;
    let weekdayCount = 0;

    for (let dayOffset = 0; dayOffset < 7; dayOffset++) {
      const date = addDays(weekStart, dayOffset);
      const metrics = getDailyMetrics(entries, members, divisionId, date);
      totalEntries += metrics.checkedInCount;
      plansCount += metrics.plansCount;
      completedCount += metrics.completedCount;
      blockersCount += metrics.blockersCount;
      if (!isWeekendDate(date)) {
        weekdayRateSum += metrics.checkInRate;
        weekdayCount += 1;
      }
    }

    const startMonth = MONTH_NAMES_SHORT[startD.getUTCMonth()];
    const endMonth = MONTH_NAMES_SHORT[endD.getUTCMonth()];
    const label =
      startMonth === endMonth
        ? `${startMonth} ${startD.getUTCDate()}–${endD.getUTCDate()}`
        : `${startMonth} ${startD.getUTCDate()} – ${endMonth} ${endD.getUTCDate()}`;

    result.push({
      weekStart,
      weekEnd,
      label,
      rangeLabel: `${startD.getUTCDate()}–${endD.getUTCDate()}`,
      totalEntries,
      plansCount,
      completedCount,
      blockersCount,
      avgCheckInRate: weekdayCount === 0 ? 0 : Math.round(weekdayRateSum / weekdayCount),
    });
  }

  return result;
}

export function computeTaskStats(tasks: TaskItem[], divisionId: DivisionId, today: string) {
  const scoped = tasks.filter((t) => t.divisionId === divisionId);
  return {
    total: scoped.length,
    inProgress: scoped.filter((t) => t.status === 'in_progress').length,
    blocked: scoped.filter((t) => t.status === 'blocked').length,
    overdue: scoped.filter((t) => t.status !== 'done' && t.dueDate < today).length,
    done: scoped.filter((t) => t.status === 'done').length,
  };
}

export function validateStandupInput(input: {
  plans: string[];
  completed: string[];
  blockers: string[];
}): { valid: boolean; error?: string } {
  const cleanPlans = input.plans.map((s) => s.trim()).filter(Boolean);
  const cleanCompleted = input.completed.map((s) => s.trim()).filter(Boolean);
  const cleanBlockers = input.blockers.map((s) => s.trim()).filter(Boolean);

  if (cleanPlans.length === 0 && cleanCompleted.length === 0 && cleanBlockers.length === 0) {
    return {
      valid: false,
      error: 'Add at least one completed item, daily plan, or blocker before saving.',
    };
  }
  const allItems = [...cleanPlans, ...cleanCompleted, ...cleanBlockers];
  if (allItems.some((item) => item.length > 400)) {
    return {
      valid: false,
      error: 'Each standup bullet must be 400 characters or fewer.',
    };
  }
  return { valid: true };
}

export function validateTaskInput(input: {
  title: string;
  project: string;
  dueDate: string;
  assigneeId: string;
}): { valid: boolean; error?: string } {
  if (!input.title.trim()) {
    return { valid: false, error: 'Task title is required.' };
  }
  if (input.title.trim().length > 180) {
    return { valid: false, error: 'Task title must be 180 characters or fewer.' };
  }
  if (!input.project.trim()) {
    return { valid: false, error: 'Project name is required.' };
  }
  if (!isValidIsoDate(input.dueDate)) {
    return { valid: false, error: 'Due date must be a valid YYYY-MM-DD calendar date.' };
  }
  if (!input.assigneeId.trim()) {
    return { valid: false, error: 'Select an assignee for this task.' };
  }
  return { valid: true };
}

export function formatStandupSummaryText(
  divisionName: string,
  date: string,
  entries: StandupEntry[],
  members: TeamMember[]
): string {
  const memberMap = new Map(members.map((m) => [m.id, m]));
  const lines: string[] = [
    `*StandBoard Daily Standup — ${divisionName}*`,
    `${formatLongDate(date)}`,
    '',
  ];

  if (entries.length === 0) {
    lines.push('_No standup entries recorded for this date._');
    return lines.join('\n');
  }

  for (const entry of entries) {
    const member = memberMap.get(entry.memberId);
    const name = member ? `${member.name} (${member.role})` : entry.memberId;
    lines.push(`*${name}*`);
    if (entry.completed.length > 0) {
      lines.push('Completed:');
      for (const item of entry.completed) lines.push(`  • ${item.text}`);
    }
    if (entry.plans.length > 0) {
      lines.push('Plan:');
      for (const item of entry.plans) lines.push(`  • ${item.text}`);
    }
    if (entry.blockers.length > 0) {
      lines.push('Blockers:');
      for (const item of entry.blockers) lines.push(`  ! ${item.text}`);
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}

export function escapeCsvCell(value: string): string {
  // Prevent CSV formula injection and properly quote commas/quotes/newlines
  const sanitized = /^[=+\-@]/.test(value) ? `'${value}` : value;
  if (/[",\n\r]/.test(sanitized)) {
    return `"${sanitized.replace(/"/g, '""')}"`;
  }
  return sanitized;
}

export function buildStandupCsv(
  entries: StandupEntry[],
  members: TeamMember[]
): string {
  const memberMap = new Map(members.map((m) => [m.id, m]));
  const header = ['Date', 'Member', 'Role', 'Category', 'Item', 'Source', 'Updated'];
  const rows: string[] = [header.join(',')];

  for (const entry of entries) {
    const member = memberMap.get(entry.memberId);
    const memberName = member?.name ?? entry.memberId;
    const role = member?.role ?? '';
    const groups: Array<['Completed' | 'Plan' | 'Blocker', typeof entry.plans]> = [
      ['Completed', entry.completed],
      ['Plan', entry.plans],
      ['Blocker', entry.blockers],
    ];
    for (const [category, items] of groups) {
      for (const item of items) {
        rows.push(
          [
            entry.date,
            memberName,
            role,
            category,
            item.text,
            entry.source,
            entry.updatedAt,
          ]
            .map((cell) => escapeCsvCell(String(cell)))
            .join(',')
        );
      }
    }
  }
  return rows.join('\n');
}

export function isValidMeetUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'meet.google.com';
  } catch {
    return false;
  }
}

export function buildLiveGeminiClientOptions(apiKey: string) {
  return {
    apiKey,
    apiVersion: 'v1beta' as const,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  };
}

export function extractErrorMessage(err: unknown, fallback: string): string {
  if (typeof err === 'string' && err.trim()) {
    return err.trim();
  }
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim();
  }
  if (typeof err === 'object' && err !== null) {
    const record = err as { message?: unknown; error?: unknown };
    if (record.error instanceof Error && record.error.message.trim()) {
      return record.error.message.trim();
    }
    if (
      typeof record.error === 'object' &&
      record.error !== null &&
      typeof (record.error as { message?: unknown }).message === 'string' &&
      (record.error as { message: string }).message.trim()
    ) {
      return (record.error as { message: string }).message.trim();
    }
    if (typeof record.message === 'string' && record.message.trim()) {
      return record.message.trim();
    }
  }
  return fallback;
}

export type InterviewLanguage = 'id' | 'en' | 'auto';

export function normalizeInterviewLanguage(value: string | null | undefined): InterviewLanguage {
  if (value === 'id' || value === 'en' || value === 'auto') {
    return value;
  }
  return 'en';
}

export function buildInterviewPromptConfig(
  memberName: string,
  divisionName: string,
  language: InterviewLanguage
): { systemInstruction: string; openingMessage: string } {
  if (language === 'id') {
    return {
      systemInstruction: `Kamu adalah teman satu tim yang santai dan akrab dari StandBoard AI yang lagi ngobrol singkat (~90 detik) buat daily standup bareng ${memberName} dari tim ${divisionName}. Pakai Bahasa Indonesia sehari-hari yang santai, natural, dan hangat seperti ngobrol sesama rekan kerja di kantor startup/tech—selalu pakai sapaan "kamu" dan "aku", JANGAN pakai kata formal seperti "Anda", "Bapak/Ibu", atau bahasa kaku. Sapa ${memberName} dengan ceria, lalu tanyakan tiga hal singkat satu per satu secara mengalir: (1) Kemarin udah kelar ngerjain apa aja? (2) Hari ini lagi fokus ke apa? (3) Ada hambatan atau blocker yang perlu dibantu nggak? Kasih respons pendek yang asyik dan suportif (1-2 kalimat aja, misalnya "Keren!", "Sip, kebayang!"), lalu di akhir rangkum santai tiga poin update mereka.`,
      openingMessage: `Hai! Aku ${memberName}. Yuk mulai standup santai pakai Bahasa Indonesia.`,
    };
  }

  if (language === 'auto') {
    return {
      systemInstruction: `You are StandBoard AI, a relaxed, friendly teammate having a quick, casual 90-second daily standup chat with ${memberName} from the ${divisionName} team. Keep the vibe warm, natural, and conversational—like a quick coffee check-in with a coworker, never stiff or corporate. You are fluent in both casual Bahasa Indonesia (always use relaxed "kamu"/"aku", never formal "Anda") and casual English (use contractions and natural phrasing). Automatically match whichever language ${memberName} uses. Say hi casually by name, then ask three quick things one at a time: (1) What did you wrap up yesterday? (2) What's on your plate today? (3) Any blockers or anything you need a hand with? Keep replies short (1-2 sentences) and wrap up with a quick casual recap in their language.`,
      openingMessage: `Hey! I'm ${memberName}. Let's do a quick casual standup—match Bahasa Indonesia or English based on how I chat.`,
    };
  }

  return {
    systemInstruction: `You are StandBoard AI, a laid-back, friendly teammate having a quick, casual 90-second daily standup chat with ${memberName} from the ${divisionName} team. Keep the tone warm, conversational, and relaxed—like a friendly coworker checking in over coffee, never stiff, robotic, or overly formal. Use natural contractions and brief upbeat reactions (like "Nice!" or "Gotcha!"). Say hey to ${memberName} casually, then ask three quick things one at a time: (1) What did you wrap up yesterday? (2) What are you tackling today? (3) Any blockers or anything slowing you down? Keep every response short (1-2 sentences) and finish with a quick, chill recap of their update.`,
    openingMessage: `Hey! I'm ${memberName}. Ready for a quick casual standup check-in.`,
  };
}

export function buildChatHistoryPayload(
  messages: Array<{ id: string; role: 'user' | 'model'; text: string }>
): Array<{ role: 'user' | 'model'; text: string }> {
  return messages
    .filter((m) => !m.id.startsWith('welcome-') && m.text.trim().length > 0)
    .map((m) => ({ role: m.role, text: m.text }));
}

export function getDefaultLiveSessionId(divisionId: DivisionId): string {
  return `session-${divisionId}-default`;
}

export function resolveExtractedDraftOwner(
  rawMemberId: string | null | undefined,
  activeDivisionMembers: TeamMember[]
): {
  memberId: string | null;
  needsConfirmation: boolean;
  selected: boolean;
} {
  const candidate = typeof rawMemberId === 'string' ? rawMemberId.trim() : '';
  if (!candidate) {
    return { memberId: null, needsConfirmation: true, selected: false };
  }
  const activeMatch = activeDivisionMembers.find(
    (m) => m.active && m.id === candidate
  );
  if (!activeMatch) {
    return { memberId: null, needsConfirmation: true, selected: false };
  }
  return { memberId: activeMatch.id, needsConfirmation: false, selected: true };
}

export function selectPublishableLiveDrafts<
  TDraft extends {
    id: string;
    divisionId?: DivisionId;
    sessionId?: string;
    memberId: string | null;
    needsConfirmation?: boolean;
    selected: boolean;
  },
>(
  drafts: TDraft[],
  members: TeamMember[],
  divisionId: DivisionId,
  sessionId: string
): {
  matched: TDraft[];
  unconfirmed: TDraft[];
} {
  const matched = drafts.filter(
    (d) =>
      d.selected === true &&
      d.divisionId === divisionId &&
      d.sessionId === sessionId
  );
  const activeDivisionMemberIds = new Set(
    members.filter((m) => m.divisionId === divisionId && m.active).map((m) => m.id)
  );
  const unconfirmed = matched.filter(
    (d) =>
      d.needsConfirmation === true ||
      !d.memberId ||
      !activeDivisionMemberIds.has(d.memberId)
  );
  return { matched, unconfirmed };
}
