import {
  GoogleGenAI,
  Modality,
  ThinkingLevel,
  Type,
  type LiveServerMessage,
} from '@google/genai';
import {
  buildInterviewPromptConfig,
  buildLiveGeminiClientOptions,
  extractErrorMessage,
  type InterviewLanguage,
} from '../utils/standupLogic';
import type {
  Division,
  StandupEntry,
  TaskItem,
  TeamMember,
} from '../types/standup';

export const DEFAULT_LIVE_MODEL = 'gemini-3.8-live';
export const LIVE_TRANSCRIBE_MODEL = 'gemini-3.5-transcribe-live';

/**
 * Live interview model, overridable via GEMINI_LIVE_MODEL (e.g.
 * gemini-4-live preview). Explicit env only — no silent runtime fallback,
 * so a misconfiguration surfaces instead of hiding behind another model.
 */
export function resolveLiveModel(
  env: Record<string, string | undefined> = process.env
): string {
  const model = env.GEMINI_LIVE_MODEL?.trim();
  if (model === '') throw new Error('GEMINI_LIVE_MODEL cannot be blank.');
  return model ?? DEFAULT_LIVE_MODEL;
}

export interface LiveSessionLike {
  /** Model the upstream session actually connected with, when known. */
  model?: string;
  sendRealtimeInput: (input: {
    audio?: { data: string; mimeType: string };
    text?: string;
    audioStreamEnd?: true;
  }) => void;
  close: () => void;
}

export interface LiveInterviewCallbacks {
  onAudio: (base64Audio: string) => void;
  onInputTranscript: (text: string) => void;
  onOutputTranscript: (text: string) => void;
  onInterrupted: () => void;
  onTurnComplete: () => void;
  onError: (message: string) => void;
  onClose: () => void;
}

export interface LiveTranscribeCallbacks {
  onInterim: (text: string) => void;
  onFinal: (text: string) => void;
  onError: (message: string) => void;
  onClose: () => void;
}

export interface GeminiService {
  chat: (params: {
    message: string;
    model: string;
    highThinking: boolean;
    rolePersona: string;
    divisionId: string;
    division?: Division;
    members: TeamMember[];
    tasks: TaskItem[];
    recentEntries: StandupEntry[];
    history: Array<{ role: 'user' | 'model'; text: string }>;
  }) => Promise<{ reply: string; model: string; thinkingUsed: boolean }>;

  velocityAnalysis: (params: {
    divisionName: string;
    date: string;
    members: TeamMember[];
    entries: StandupEntry[];
    tasks: TaskItem[];
  }) => Promise<{
    analysis: string;
    model: string;
    thinkingLevel: string;
    generatedAt: string;
  }>;

  extractStandup: (params: {
    members: TeamMember[];
    sourceText: string;
  }) => Promise<Array<{ memberId: string; category: string; text: string }>>;

  transcribeAudio: (params: {
    audioBase64: string;
    mimeType: string;
  }) => Promise<{ transcript: string; model: string }>;

  connectLiveInterview: (params: {
    memberName: string;
    divisionName: string;
    voiceName: string;
    language: InterviewLanguage;
    callbacks: LiveInterviewCallbacks;
  }) => Promise<LiveSessionLike>;

  connectLiveTranscribe: (params: {
    callbacks: LiveTranscribeCallbacks;
  }) => Promise<LiveSessionLike>;
}

function getGeminiApiKey(): string {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Check Settings > Secrets in AI Studio.'
    );
  }
  return apiKey;
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = getGeminiApiKey();
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

// Gemini Live API (BidiGenerateContent) requires v1beta; @google/genai 3.x defaults to v1.
function getLiveGeminiClient(): GoogleGenAI {
  const apiKey = getGeminiApiKey();
  return new GoogleGenAI(buildLiveGeminiClientOptions(apiKey));
}

export type TranscriptionProtocolEvent =
  | 'sdk_audio' | 'sdk_eof' | 'sdk_interim' | 'sdk_final' | 'sdk_other';

export function createGeminiService(options: {
  createLiveClient?: () => GoogleGenAI;
  observeTranscription?: (event: TranscriptionProtocolEvent) => void;
} = {}): GeminiService {
  const createLiveClient = options.createLiveClient ?? getLiveGeminiClient;
  const observeTranscription = options.observeTranscription;
  // QA observation should not affect an application session.
  const observe = (event: TranscriptionProtocolEvent) => {
    try { observeTranscription?.(event); } catch { /* observer is optional */ }
  };
  return {
    async chat({
      message,
      model,
      highThinking,
      rolePersona,
      divisionId,
      division,
      members,
      tasks,
      recentEntries,
      history,
    }) {
      const personaInstructions: Record<string, string> = {
        'scrum-coach':
          'You are StandBoard Agile Coach, an expert remote engineering scrum facilitator. Help teams run crisp 15-minute standups, sharpen vague updates into actionable deliverables, and unblock dependencies across timezones.',
        'velocity-analyst':
          'You are StandBoard Velocity Analyst, a staff engineering operations partner. Diagnose sprint bottlenecks, recurring blockers, overdue risk patterns, and propose measurable process adjustments.',
        interviewer:
          'You are StandBoard AI Standup Interviewer. Conduct friendly, concise asynchronous standup check-ins by asking about completed work, today’s top priority, and any blockers, then summarize into structured bullet points.',
      };

      const contextBrief = [
        `Active Division: ${division?.name ?? divisionId} (${division?.code ?? ''})`,
        `Active Members (${members.length}): ${members
          .map((m) => `${m.name} (${m.role})`)
          .join(', ')}`,
        `Tracked Tasks (${tasks.length}): ${tasks
          .map((t) => `[${t.status}] ${t.title} (due ${t.dueDate})`)
          .join('; ')}`,
        `Recent Standup Highlights: ${recentEntries
          .slice(0, 8)
          .map((e) => {
            const m = members.find((x) => x.id === e.memberId)?.name ?? e.memberId;
            return `${e.date} ${m}: Plans=${e.plans
              .map((p) => p.text)
              .join(' | ')}; Blockers=${
              e.blockers.map((b) => b.text).join(' | ') || 'none'
            }`;
          })
          .join('\n')}`,
      ].join('\n');

      const systemInstruction = `${
        personaInstructions[rolePersona] ?? personaInstructions['scrum-coach']
      }\n\nWorkspace Context:\n${contextBrief}\n\nKeep answers structured, practical, and grounded in the team data above. Match the user's language naturally (for example, reply in casual, natural Bahasa Indonesia when the user writes in Bahasa Indonesia, or English when they write in English).`;

      const ai = getGeminiClient();
      const chatConfig: Record<string, unknown> = {
        systemInstruction,
      };
      if (highThinking || model === 'gemini-4-carbon') {
        chatConfig.thinkingConfig = {
          thinkingLevel: ThinkingLevel.HIGH,
        };
      }

      const chatSession = ai.chats.create({
        model,
        history: history.map((item) => ({
          role: item.role,
          parts: [{ text: item.text.slice(0, 4000) }],
        })),
        config: chatConfig,
      });

      const response = await chatSession.sendMessage({ message });
      const replyText = response.text ?? '';
      if (!replyText.trim()) {
        throw new Error('Gemini returned an empty response.');
      }

      return {
        reply: replyText,
        model,
        thinkingUsed: highThinking || model === 'gemini-4-carbon',
      };
    },

    async velocityAnalysis({ divisionName, date, members, entries, tasks }) {
      const prompt = [
        `Perform a deep executive velocity, execution-risk, and bottleneck review for remote engineering/operations division "${divisionName}" as of ${date}.`,
        `Team Members (${members.length}): ${members
          .map((m) => `${m.name} — ${m.role} (${m.timezone})`)
          .join('; ')}`,
        `Standup Entries (${entries.length} total):`,
        ...entries.slice(-25).map((e) => {
          const m = members.find((x) => x.id === e.memberId)?.name ?? e.memberId;
          return `- ${e.date} | ${m} | Completed: ${
            e.completed.map((i) => i.text).join('; ') || 'none'
          } | Plans: ${e.plans.map((i) => i.text).join('; ') || 'none'} | Blockers: ${
            e.blockers.map((i) => i.text).join('; ') || 'none'
          }`;
        }),
        `Tracked Tasks (${tasks.length}):`,
        ...tasks.map(
          (t) =>
            `- [${t.status.toUpperCase()} / ${t.priority}] ${t.title} (Project: ${
              t.project
            }, Due: ${t.dueDate}) — ${t.notes}`
        ),
        `Provide a concise, high-signal manager brief with 4 sections:`,
        `1. Executive Velocity Assessment (what is moving well vs stalling)`,
        `2. Root-Cause Bottlenecks & Blocker Clusters (recurring or multi-day risks)`,
        `3. Cross-Timezone & Participation Observations`,
        `4. Top 3 Manager Interventions for the Next 48 Hours`,
      ].join('\n');

      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: 'gemini-4-carbon',
        contents: prompt,
        config: {
          systemInstruction:
            'You are a Principal Engineering Operations Advisor producing concise, evidence-backed executive velocity reports for engineering managers. Cite specific teammates, tasks, and dates from the provided workspace data. Avoid fluff.',
          thinkingConfig: {
            thinkingLevel: ThinkingLevel.HIGH,
          },
        },
      });

      const analysis = response.text ?? '';
      if (!analysis.trim()) {
        throw new Error('Deep analysis returned empty output.');
      }

      return {
        analysis,
        model: 'gemini-4-carbon',
        thinkingLevel: 'HIGH',
        generatedAt: new Date().toISOString(),
      };
    },

    async extractStandup({ members, sourceText }) {
      const ai = getGeminiClient();
      const memberLines =
        members.length > 0
          ? members.map((m) => `- id: "${m.id}", name: "${m.name}"`).join('\n')
          : '(No active members in this division)';
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `Extract structured daily standup items from the following remote standup conversation.\nValid active division members:\n${memberLines}\n\nConversation / Transcript:\n${sourceText}`,
        config: {
          systemInstruction:
            'Extract clear, actionable daily standup items categorized strictly as "completed", "plan", or "blocker". Set memberId ONLY when the speaker is unambiguously identified and matches one of the valid active division members listed above. If the speaker is unknown, missing, ambiguous (for example, a first name shared by multiple members or unclear attribution), or if no active members are listed, set memberId to "" (empty string). NEVER guess an owner or fall back to the first member in the list. Preserve the original language of each speaker update (for example, keep Bahasa Indonesia items in Bahasa Indonesia).',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                memberId: {
                  type: Type.STRING,
                  description:
                    'Exact id from the valid active division members list, or "" if unknown, missing, or ambiguous.',
                },
                category: {
                  type: Type.STRING,
                  description: 'One of: completed, plan, blocker',
                },
                text: { type: Type.STRING },
              },
              required: ['memberId', 'category', 'text'],
            },
          },
        },
      });

      return JSON.parse((response.text ?? '[]').trim()) as Array<{
        memberId: string;
        category: string;
        text: string;
      }>;
    },

    async transcribeAudio({ audioBase64, mimeType }) {
      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: 'gemini-3.5-transcribe',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType,
                data: audioBase64,
              },
            },
            {
              text: 'Transcribe this remote team standup voice update accurately, preserving technical terms and speaker clarity.',
            },
          ],
        },
      });

      const transcript = (response.text ?? '').trim();
      if (!transcript) {
        throw new Error('Transcription returned empty text.');
      }
      return { transcript, model: 'gemini-3.5-transcribe' };
    },

    async connectLiveInterview({
      memberName,
      divisionName,
      voiceName,
      language,
      callbacks,
    }) {
      const ai = createLiveClient();
      const interviewPrompt = buildInterviewPromptConfig(
        memberName,
        divisionName,
        language
      );

      const model = resolveLiveModel();
      const session = await ai.live.connect({
        model,
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
            },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          systemInstruction: interviewPrompt.systemInstruction,
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            const content = message.serverContent;
            for (const part of content?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                callbacks.onAudio(part.inlineData.data);
              }
            }
            if (content?.inputTranscription?.text) {
              callbacks.onInputTranscript(content.inputTranscription.text);
            }
            if (content?.outputTranscription?.text) {
              callbacks.onOutputTranscript(content.outputTranscription.text);
            }
            if (content?.interrupted) {
              callbacks.onInterrupted();
            }
            if (content?.turnComplete) {
              callbacks.onTurnComplete();
            }
          },
          onerror: (err: unknown) => {
            callbacks.onError(extractErrorMessage(err, 'Live voice session error.'));
          },
          onclose: () => {
            callbacks.onClose();
          },
        },
      });

      return {
        model,
        sendRealtimeInput: (input) => session.sendRealtimeInput(input),
        close: () => session.close(),
      };
    },

    async connectLiveTranscribe({ callbacks }) {
      const ai = createLiveClient();
      const session = await ai.live.connect({
        model: LIVE_TRANSCRIBE_MODEL,
        config: {
          responseModalities: [Modality.TEXT],
          inputAudioTranscription: {
            languageCodes: [],
          },
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            const content = message.serverContent;
            const interim = content?.interimInputTranscription?.text;
            const final = content?.inputTranscription?.text;
            if (interim) {
              observe('sdk_interim');
              callbacks.onInterim(interim);
            }
            if (final) {
              observe('sdk_final');
              callbacks.onFinal(final);
            }
            // The SDK also passes the setup acknowledgement to onmessage.
            if (!interim && !final && !message.setupComplete) observe('sdk_other');
          },
          onerror: (err: unknown) => {
            callbacks.onError(extractErrorMessage(err, 'Live transcription error.'));
          },
          onclose: () => {
            callbacks.onClose();
          },
        },
      });

      if (!observeTranscription) {
        return {
          model: LIVE_TRANSCRIBE_MODEL,
          sendRealtimeInput: (input) => session.sendRealtimeInput(input),
          close: () => session.close(),
        };
      }
      return {
        model: LIVE_TRANSCRIBE_MODEL,
        sendRealtimeInput(input) {
          session.sendRealtimeInput(input);
          if (input.audio) observe('sdk_audio');
          if (input.audioStreamEnd) observe('sdk_eof');
        },
        close: () => session.close(),
      };
    },
  };
}
