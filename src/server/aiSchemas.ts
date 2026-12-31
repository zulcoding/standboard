import { t, type UnwrapSchema } from 'elysia';
import { DivisionIdSchema } from './requestValues';

export const AI_CHAT_ROUTE = '/ai/chat';
export const AI_VELOCITY_ROUTE = '/ai/velocity-analysis';
export const AI_EXTRACT_ROUTE = '/ai/extract-standup';
export const AI_TRANSCRIBE_ROUTE = '/ai/transcribe';
export const AI_CHAT_PATH = `/api${AI_CHAT_ROUTE}` as const;
export const AI_VELOCITY_PATH = `/api${AI_VELOCITY_ROUTE}` as const;
export const AI_EXTRACT_PATH = `/api${AI_EXTRACT_ROUTE}` as const;
export const AI_TRANSCRIBE_PATH = `/api${AI_TRANSCRIBE_ROUTE}` as const;

export const AiChatSchema = t.Object({
  message: t.String(),
  model: t.Optional(t.String()),
  highThinking: t.Optional(t.Boolean()),
  rolePersona: t.Optional(t.String()),
  divisionId: t.Optional(DivisionIdSchema),
  history: t.Optional(
    t.Array(
      t.Object({
        role: t.Union([t.Literal('user'), t.Literal('model')]),
        text: t.String(),
      })
    )
  ),
});

export const AiVelocitySchema = t.Object({
  divisionId: t.Optional(DivisionIdSchema),
  date: t.Optional(t.String()),
});

export const AiExtractSchema = t.Object({
  divisionId: DivisionIdSchema,
  sessionId: t.Optional(t.String()),
  transcript: t.Optional(t.String()),
});

export const AiTranscribeSchema = t.Object({
  audioBase64: t.String(),
  mimeType: t.String(),
});

export type AiChatInput = UnwrapSchema<typeof AiChatSchema>;
export type AiVelocityInput = UnwrapSchema<typeof AiVelocitySchema>;
export type AiExtractInput = UnwrapSchema<typeof AiExtractSchema>;
export type AiTranscribeInput = UnwrapSchema<typeof AiTranscribeSchema>;

type AiWriteBodies = {
  [AI_CHAT_PATH]: AiChatInput;
  [AI_VELOCITY_PATH]: AiVelocityInput;
  [AI_EXTRACT_PATH]: AiExtractInput;
  [AI_TRANSCRIBE_PATH]: AiTranscribeInput;
};

export type AiWriteProxy = <Path extends keyof AiWriteBodies>(
  request: Request, path: Path, body: AiWriteBodies[Path],
) => Promise<Response>;
