import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileAudio,
  Loader2,
  Mic,
  MicOff,
  Plus,
  Send,
  Sparkles,
  Square,
  Upload,
  Video,
  Volume2,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import type {
  Division,
  LiveDraftActivity,
  LiveSessionMessage,
  LiveSessionRecord,
  MeetSpaceRecord,
  TeamMember,
} from '../types/standup';
import {
  buildInterviewPromptConfig,
  formatLongDate,
  getActiveDivisionMembers,
  isValidMeetUrl,
  LIVE_ROOM_MESSAGE_MAX_LENGTH,
  type InterviewLanguage,
} from '../utils/standupLogic';
import {
  fileToBase64,
  float32ToBase64Pcm16,
  Pcm24kPlayer,
} from '../utils/audioPcm';
import { requestLiveMicrophone, resumeAudioContext } from '../utils/liveAudio';
import {
  consumeInterviewSnapshot,
  flushTranscriptionBeforeClose,
  formatInterviewTranscript,
  liveTranscriptReducer,
  type LiveTranscriptTurn,
} from '../utils/liveTranscriptReducer';
import {
  connectLiveInterviewSocket,
  connectLiveTranscribeSocket,
  workspaceApi,
  type LiveInterviewEdenSocket,
  type LiveTranscribeEdenSocket,
} from '../services/workspaceApi';
import { getGoogleIdToken } from '../services/googleAuth';
import { GoogleSignInButton } from './GoogleSignInButton';

const TRANSCRIPT_TOO_LONG = `Room messages are limited to ${LIVE_ROOM_MESSAGE_MAX_LENGTH.toLocaleString('en-US')} characters. Your transcript is still here; copy it and post it in smaller parts.`;

interface StandupLiveViewProps {
  division: Division;
  selectedDate: string;
  members: TeamMember[];
  sessions: LiveSessionRecord[];
  activeSessionId: string;
  onSelectSession: (sessionId: string) => void;
  onCreateSession: (title?: string) => Promise<void>;
  messages: LiveSessionMessage[];
  drafts: LiveDraftActivity[];
  meetSpaces: MeetSpaceRecord[];
  onPostMessage: (payload: {
    speakerId: string;
    speakerName: string;
    role: LiveSessionMessage['role'];
    text: string;
  }) => Promise<void>;
  onAddDraft: (payload: {
    memberId: string;
    category: LiveDraftActivity['category'];
    text: string;
  }) => Promise<void>;
  onUpdateDraft: (
    id: string,
    payload: { selected?: boolean; memberId?: string; text?: string }
  ) => Promise<void>;
  onPublishDrafts: () => Promise<number>;
  onWorkspaceUpdate: (ws: import('../types/standup').WorkspaceState) => void;
  // Google Meet Workspace Integration
  googleUser: User | null;
  googleAuthBusy: boolean;
  onGoogleSignIn: () => void;
  onRequestCreateMeet: (title: string) => void;
  meetConferences: Array<{
    name: string;
    startTime?: string;
    endTime?: string;
    space?: string;
  }>;
  meetLoading: boolean;
  meetError: string | null;
  onLoadMeetHistory: () => void;
}

const VOICES = ['Zephyr', 'Kore', 'Puck', 'Charon', 'Fenrir'] as const;
const INPUT_AUDIO_STOPPED = 'Microphone audio stopped. Try starting the session again.';
const INTERVIEW_LANGUAGES: ReadonlyArray<{ id: InterviewLanguage; label: string }> = [
  { id: 'id', label: 'Bahasa Indonesia' },
  { id: 'en', label: 'English' },
  { id: 'auto', label: 'Auto (ID / EN)' },
];

export const StandupLiveView: React.FC<StandupLiveViewProps> = ({
  division,
  selectedDate,
  members,
  sessions,
  activeSessionId,
  onSelectSession,
  onCreateSession,
  messages,
  drafts,
  meetSpaces,
  onPostMessage,
  onAddDraft,
  onUpdateDraft,
  onPublishDrafts,
  onWorkspaceUpdate,
  googleUser,
  googleAuthBusy,
  onGoogleSignIn,
  onRequestCreateMeet,
  meetConferences,
  meetLoading,
  meetError,
  onLoadMeetHistory,
}) => {
  const activeMembers = useMemo(
    () => getActiveDivisionMembers(members, division.id),
    [members, division.id]
  );

  const [activeMemberId, setActiveMemberId] = useState(
    () => activeMembers[0]?.id ?? ''
  );
  const activeMember =
    activeMembers.find((m) => m.id === activeMemberId) ?? activeMembers[0];

  // Elapsed session clock
  const [elapsedSec, setElapsedSec] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => {
      setElapsedSec((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const formattedClock = `${String(Math.floor(elapsedSec / 60)).padStart(2, '0')}:${String(
    elapsedSec % 60
  ).padStart(2, '0')}`;

  // Concurrent session creation form
  const [showNewSessionForm, setShowNewSessionForm] = useState(false);
  const [newSessionTitle, setNewSessionTitle] = useState('');
  const [creatingSession, setCreatingSession] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);

  // Room text composer
  const [composerText, setComposerText] = useState('');
  const [sendingMsg, setSendingMsg] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const feedContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (feedContainerRef.current) {
      feedContainerRef.current.scrollTop = feedContainerRef.current.scrollHeight;
    }
  }, [messages.length]);

  // Draft panel
  const [draftFilter, setDraftFilter] = useState<'all' | 'mine'>('all');
  const [manualDraftText, setManualDraftText] = useState('');
  const [manualDraftCategory, setManualDraftCategory] =
    useState<LiveDraftActivity['category']>('plan');
  const [showManualDraft, setShowManualDraft] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [extractError, setExtractError] = useState<string | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [publishNotice, setPublishNotice] = useState<string | null>(null);
  const [publishError, setPublishError] = useState<string | null>(null);

  // Google Meet room title & copy state
  const [meetTitle, setMeetTitle] = useState(
    `${division.name} Daily Standup`
  );
  const [copiedUri, setCopiedUri] = useState<string | null>(null);

  // =========================================================================
  // 1. Live AI Voice Interviewer (gemini-3.8-live via /ws/live-interview)
  // =========================================================================
  const [voiceName, setVoiceName] = useState<(typeof VOICES)[number]>('Zephyr');
  const [interviewLanguage, setInterviewLanguage] = useState<InterviewLanguage>('id');
  const [interviewStatus, setInterviewStatus] = useState<
    'idle' | 'connecting' | 'live' | 'error'
  >('idle');
  const [interviewError, setInterviewError] = useState<string | null>(null);
  const [interviewTurns, setInterviewTurns] = useState<LiveTranscriptTurn[]>([]);
  const [savingInterview, setSavingInterview] = useState(false);
  const [interviewPostError, setInterviewPostError] = useState<string | null>(null);
  const interviewPostPending = useRef(false);

  const interviewWsRef = useRef<LiveInterviewEdenSocket | null>(null);
  const interviewAudioCtxRef = useRef<AudioContext | null>(null);
  const interviewStreamRef = useRef<MediaStream | null>(null);
  const interviewPlayerRef = useRef<Pcm24kPlayer | null>(null);
  const interviewActiveRef = useRef(false);
  const interviewGeneration = useRef(0);
  const transcriptionGeneration = useRef(0);
  const sessionMounted = useRef(false);

  // =========================================================================
  // 2. Live Mic Transcription (gemini-3.5-transcribe-live via /ws/live-transcribe)
  // =========================================================================
  const [transcribeStatus, setTranscribeStatus] = useState<
    'idle' | 'connecting' | 'listening' | 'draining' | 'error'
  >('idle');
  const [transcribeError, setTranscribeError] = useState<string | null>(null);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [finalTranscript, setFinalTranscript] = useState('');
  const [savingTranscript, setSavingTranscript] = useState(false);
  const [postError, setPostError] = useState<string | null>(null);
  const transcriptPostPending = useRef(false);

  const transcribeCloseWaiterRef = useRef<(() => void) | null>(null);
  const transcribeWsRef = useRef<LiveTranscribeEdenSocket | null>(null);
  const transcribeAudioCtxRef = useRef<AudioContext | null>(null);
  const transcribeStreamRef = useRef<MediaStream | null>(null);
  const transcribeActiveRef = useRef(false);

  // =========================================================================
  // 3. Pre-recorded Audio Upload Transcription (gemini-3.5-transcribe)
  // =========================================================================
  const [uploadingAudio, setUploadingAudio] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (activeMembers.length > 0 && !activeMembers.some((m) => m.id === activeMemberId)) {
      setActiveMemberId(activeMembers[0].id);
    }
  }, [activeMembers, activeMemberId]);

  const cleanupInterviewResources = () => {
    interviewGeneration.current += 1;
    interviewActiveRef.current = false;
    try {
      interviewWsRef.current?.close();
    } catch {
      // ignore
    }
    interviewWsRef.current = null;
    try {
      interviewStreamRef.current?.getTracks().forEach((t) => t.stop());
    } catch {
      // ignore
    }
    interviewStreamRef.current = null;
    try {
      const context = interviewAudioCtxRef.current;
      if (context) {
        context.onstatechange = null;
        void context.close().catch(() => {});
      }
    } catch {
      // ignore
    }
    interviewAudioCtxRef.current = null;
    interviewPlayerRef.current?.close();
    interviewPlayerRef.current = null;
  };

  const stopVoiceInterview = () => {
    cleanupInterviewResources();
    setInterviewStatus('idle');
  };

  const stopTranscribeCapture = () => {
    transcribeActiveRef.current = false;
    try {
      transcribeStreamRef.current?.getTracks().forEach((t) => t.stop());
    } catch {
      // ignore
    }
    transcribeStreamRef.current = null;
    try {
      const context = transcribeAudioCtxRef.current;
      if (context) {
        context.onstatechange = null;
        void context.close().catch(() => {});
      }
    } catch {
      // ignore
    }
    transcribeAudioCtxRef.current = null;
  };

  const cleanupTranscribeResources = () => {
    transcriptionGeneration.current += 1;
    stopTranscribeCapture();
    transcribeCloseWaiterRef.current?.();
    transcribeCloseWaiterRef.current = null;
    try {
      transcribeWsRef.current?.close();
    } catch {
      // ignore
    }
    transcribeWsRef.current = null;
  };

  const finishLiveTranscription = () => {
    cleanupTranscribeResources();
    setTranscribeStatus('idle');
    setInterimTranscript('');
  };

  const stopLiveTranscription = async () => {
    if (transcribeCloseWaiterRef.current) return;
    const socket = transcribeWsRef.current;
    if (!socket || !transcribeActiveRef.current || socket.ws.readyState !== WebSocket.OPEN) {
      finishLiveTranscription();
      return;
    }
    setTranscribeStatus('draining');
    stopTranscribeCapture();
    const waitForClose = new Promise<void>((resolve) => {
      transcribeCloseWaiterRef.current = resolve;
    });
    try {
      await flushTranscriptionBeforeClose({
        sendAudioStreamEnd: () => socket.send({ audioStreamEnd: true }),
        waitForClose,
      });
    } finally {
      if (transcribeWsRef.current === socket) finishLiveTranscription();
    }
  };

  useEffect(() => {
    setMeetTitle(`${division.name} Daily Standup`);
  }, [division.name]);

  useEffect(() => {
    sessionMounted.current = true;
    return () => {
      sessionMounted.current = false;
      cleanupInterviewResources();
      cleanupTranscribeResources();
    };
  }, []);

  const startVoiceInterview = async () => {
    if (interviewPostPending.current) return;
    stopLiveTranscription();
    const generation = ++interviewGeneration.current;
    const isCurrent = () => sessionMounted.current && interviewGeneration.current === generation;
    const fail = (message: string) => {
      if (!isCurrent()) return;
      setInterviewError(message);
      cleanupInterviewResources();
      setInterviewStatus('error');
    };
    setInterviewError(null);
    setInterviewPostError(null);
    setInterviewStatus('connecting');
    setInterviewTurns([]);

    try {
      const inputCtx = new AudioContext({ sampleRate: 16000 });
      interviewAudioCtxRef.current = inputCtx;
      const player = new Pcm24kPlayer();
      interviewPlayerRef.current = player;
      await Promise.all([resumeAudioContext(inputCtx), player.prepare()]);
      if (!isCurrent()) return;

      const token = await getGoogleIdToken();
      if (!isCurrent()) return;
      const stream = await requestLiveMicrophone(navigator.mediaDevices, isCurrent);
      if (!isCurrent()) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      interviewStreamRef.current = stream;

      await Promise.all([resumeAudioContext(inputCtx), player.prepare()]);
      if (!isCurrent()) return;

      const source = inputCtx.createMediaStreamSource(stream);
      const processor = inputCtx.createScriptProcessor(4096, 1, 1);
      source.connect(processor);
      processor.connect(inputCtx.destination);

      const memberDisplayName = activeMember?.name ?? 'Team Member';
      const promptConfig = buildInterviewPromptConfig(
        memberDisplayName,
        division.name,
        interviewLanguage
      );
      const socket = connectLiveInterviewSocket({
        memberName: memberDisplayName,
        divisionName: division.name,
        voice: voiceName,
        language: interviewLanguage,
        token: token ?? undefined,
      });
      interviewWsRef.current = socket;

      let hadServerError = false;
      let receivedReady = false;

      inputCtx.onstatechange = () => {
        if (interviewActiveRef.current && inputCtx.state !== 'running') {
          fail(INPUT_AUDIO_STOPPED);
        }
      };

      processor.onaudioprocess = (ev) => {
        if (!isCurrent() || !interviewActiveRef.current || inputCtx.state !== 'running' ||
            socket.ws.readyState !== WebSocket.OPEN) {
          return;
        }
        const base64 = float32ToBase64Pcm16(ev.inputBuffer.getChannelData(0));
        socket.send({ audio: base64 });
      };

      socket.subscribe(async (event) => {
        if (!isCurrent() || interviewWsRef.current !== socket) return;
        try {
          const data = (
            typeof event.data === 'string' ? JSON.parse(event.data) : event.data
          ) as {
            type?: string;
            audio?: string;
            text?: string;
            error?: string;
          };
          if (!data || typeof data !== 'object') return;
          if (data.type === 'ready') {
            if (receivedReady) return;
            receivedReady = true;
            try {
              if (inputCtx.state !== 'running') await resumeAudioContext(inputCtx);
              if (!isCurrent() || interviewWsRef.current !== socket) return;
              if (inputCtx.state !== 'running') throw new Error(INPUT_AUDIO_STOPPED);
            } catch (err) {
              fail(err instanceof Error ? err.message : INPUT_AUDIO_STOPPED);
              return;
            }
            interviewActiveRef.current = true;
            setInterviewStatus('live');
            // Prompt AI interviewer to greet and begin once Gemini Live setup completes
            if (socket.ws.readyState === WebSocket.OPEN) {
              socket.send({
                text: promptConfig.openingMessage,
              });
            }
          } else if (data.type === 'audio' && data.audio) {
            if (!player.enqueue(data.audio)) {
              setInterviewError('Audio playback stopped. Try starting the session again.');
              cleanupInterviewResources();
              setInterviewStatus('error');
            }
          } else if (data.type === 'interrupted') {
            player.interrupt();
            setInterviewTurns((prev) =>
              liveTranscriptReducer(prev, { type: 'interrupted' })
            );
          } else if (data.type === 'inputTranscript' && data.text) {
            const text = data.text;
            setInterviewTurns((prev) =>
              liveTranscriptReducer(prev, { type: 'inputTranscript', text })
            );
          } else if (data.type === 'outputTranscript' && data.text) {
            const text = data.text;
            setInterviewTurns((prev) =>
              liveTranscriptReducer(prev, { type: 'outputTranscript', text })
            );
          } else if (data.type === 'turnComplete') {
            setInterviewTurns((prev) =>
              liveTranscriptReducer(prev, { type: 'turnComplete' })
            );
          } else if (data.type === 'error') {
            hadServerError = true;
            setInterviewError(data.error || 'Voice interview connection error.');
            cleanupInterviewResources();
            setInterviewStatus('error');
          } else if (data.type === 'closed') {
            if (!hadServerError) {
              stopVoiceInterview();
            }
          }
        } catch {
          // ignore malformed event
        }
      });

      socket.on('error', () => {
        if (!isCurrent() || interviewWsRef.current !== socket) return;
        hadServerError = true;
        setInterviewError(
          !token && !interviewActiveRef.current
            ? 'Sign in with Google is required to authenticate Gemini Live voice sessions.'
            : 'Could not establish WebSocket connection for voice interview.'
        );
        cleanupInterviewResources();
        setInterviewStatus('error');
      });

      socket.on('close', () => {
        if (!isCurrent() || interviewWsRef.current !== socket) return;
        if (!hadServerError && interviewActiveRef.current) {
          stopVoiceInterview();
        } else if (!hadServerError && !interviewActiveRef.current && interviewWsRef.current === socket) {
          setInterviewError(
            !token
              ? 'Sign in with Google is required to authenticate Gemini Live voice sessions.'
              : 'Voice interview connection closed before session became ready.'
          );
          cleanupInterviewResources();
          setInterviewStatus('error');
        }
      });
    } catch (err) {
      fail(
        err instanceof Error
          ? err.message
          : 'Microphone access is required for AI voice interviews.'
      );
    }
  };

  const saveInterviewToRoom = async () => {
    if (interviewPostPending.current || interviewStatus === 'connecting' || !activeMember) return;
    // Keep AI questions paired with user answers for context.
    const submitted = interviewTurns;
    const text = formatInterviewTranscript(submitted);
    if (!text) return;
    if (text.length > LIVE_ROOM_MESSAGE_MAX_LENGTH) {
      setInterviewPostError(TRANSCRIPT_TOO_LONG);
      return;
    }
    interviewPostPending.current = true;
    setSavingInterview(true);
    setInterviewPostError(null);
    try {
      await onPostMessage({
        speakerId: activeMember.id,
        speakerName: activeMember.name,
        role: 'member',
        text,
      });
      setInterviewTurns((current) => consumeInterviewSnapshot(current, submitted));
    } catch {
      setInterviewPostError('Could not post the interview to the room. Please try again.');
    } finally {
      interviewPostPending.current = false;
      setSavingInterview(false);
    }
  };

  const startLiveTranscription = async () => {
    stopVoiceInterview();
    const generation = ++transcriptionGeneration.current;
    const isCurrent = () => sessionMounted.current && transcriptionGeneration.current === generation;
    const fail = (message: string) => {
      if (!isCurrent()) return;
      setTranscribeError(message);
      cleanupTranscribeResources();
      setTranscribeStatus('error');
    };
    setTranscribeError(null);
    setTranscribeStatus('connecting');
    setInterimTranscript('');

    try {
      const inputCtx = new AudioContext({ sampleRate: 16000 });
      transcribeAudioCtxRef.current = inputCtx;
      await resumeAudioContext(inputCtx);
      if (!isCurrent()) return;

      const token = await getGoogleIdToken();
      if (!isCurrent()) return;
      const stream = await requestLiveMicrophone(navigator.mediaDevices, isCurrent);
      if (!isCurrent()) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      transcribeStreamRef.current = stream;

      await resumeAudioContext(inputCtx);
      if (!isCurrent()) return;

      const source = inputCtx.createMediaStreamSource(stream);
      const processor = inputCtx.createScriptProcessor(4096, 1, 1);
      source.connect(processor);
      processor.connect(inputCtx.destination);

      const socket = connectLiveTranscribeSocket({
        token: token ?? undefined,
      });
      transcribeWsRef.current = socket;

      let hadServerError = false;
      let receivedReady = false;

      inputCtx.onstatechange = () => {
        if (transcribeActiveRef.current && inputCtx.state !== 'running') {
          fail(INPUT_AUDIO_STOPPED);
        }
      };

      processor.onaudioprocess = (ev) => {
        if (!isCurrent() || !transcribeActiveRef.current || inputCtx.state !== 'running' ||
            socket.ws.readyState !== WebSocket.OPEN) {
          return;
        }
        const base64 = float32ToBase64Pcm16(ev.inputBuffer.getChannelData(0));
        socket.send({ audio: base64 });
      };

      socket.subscribe(async (event) => {
        if (!isCurrent() || transcribeWsRef.current !== socket) return;
        try {
          const data = (
            typeof event.data === 'string' ? JSON.parse(event.data) : event.data
          ) as {
            type?: string;
            text?: string;
            error?: string;
          };
          if (!data || typeof data !== 'object') return;
          if (data.type === 'ready') {
            if (receivedReady) return;
            receivedReady = true;
            try {
              if (inputCtx.state !== 'running') await resumeAudioContext(inputCtx);
              if (!isCurrent() || transcribeWsRef.current !== socket) return;
              if (inputCtx.state !== 'running') throw new Error(INPUT_AUDIO_STOPPED);
            } catch (err) {
              fail(err instanceof Error ? err.message : INPUT_AUDIO_STOPPED);
              return;
            }
            transcribeActiveRef.current = true;
            setTranscribeStatus('listening');
          } else if (data.type === 'interim') {
            setInterimTranscript(data.text || '');
          } else if (data.type === 'final' && data.text) {
            setFinalTranscript((prev) =>
              prev ? `${prev} ${data.text}`.trim() : data.text!
            );
            setInterimTranscript('');
          } else if (data.type === 'error') {
            hadServerError = true;
            setTranscribeError(data.error || 'Live transcription error.');
            cleanupTranscribeResources();
            setTranscribeStatus('error');
          } else if (data.type === 'closed') {
            if (!hadServerError) {
              finishLiveTranscription();
            }
          }
        } catch {
          // ignore
        }
      });

      socket.on('error', () => {
        if (!isCurrent() || transcribeWsRef.current !== socket) return;
        hadServerError = true;
        setTranscribeError(
          !token && !transcribeActiveRef.current
            ? 'Sign in with Google is required to authenticate live transcription streams.'
            : 'Failed to connect live transcription stream.'
        );
        cleanupTranscribeResources();
        setTranscribeStatus('error');
      });

      socket.on('close', () => {
        if (!isCurrent() || transcribeWsRef.current !== socket) return;
        if (!hadServerError && (transcribeActiveRef.current || transcribeCloseWaiterRef.current)) {
          finishLiveTranscription();
        } else if (
          !hadServerError &&
          !transcribeActiveRef.current &&
          transcribeWsRef.current === socket
        ) {
          setTranscribeError(
            !token
              ? 'Sign in with Google is required to authenticate live transcription streams.'
              : 'Live transcription stream closed before becoming ready.'
          );
          cleanupTranscribeResources();
          setTranscribeStatus('error');
        }
      });
    } catch (err) {
      fail(
        err instanceof Error
          ? err.message
          : 'Microphone access is required for live dictation.'
      );
    }
  };

  const handleUploadAudioFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingAudio(true);
    setUploadError(null);
    try {
      const base64 = await fileToBase64(file);
      if (!sessionMounted.current) return;
      const mimeType = file.type || 'audio/mp3';
      const res = await workspaceApi.transcribeAudioFile(base64, mimeType);
      if (!sessionMounted.current) return;
      setFinalTranscript((prev) =>
        prev ? `${prev}\n${res.transcript}`.trim() : res.transcript
      );
      if (activeMember) {
        await onPostMessage({
          speakerId: activeMember.id,
          speakerName: `${activeMember.name} (Voice Note)`,
          role: 'transcript',
          text: res.transcript,
        });
      }
    } catch (err) {
      if (!sessionMounted.current) return;
      setUploadError(
        err instanceof Error ? err.message : 'Failed to transcribe uploaded audio.'
      );
    } finally {
      if (sessionMounted.current) {
        setUploadingAudio(false);
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
    }
  };

  const handleAppendTranscriptToRoom = async () => {
    const text = finalTranscript.trim();
    if (!text || !activeMember) return;
    if (transcribeCloseWaiterRef.current || transcriptPostPending.current) return;
    if (text.length > LIVE_ROOM_MESSAGE_MAX_LENGTH) {
      setPostError(TRANSCRIPT_TOO_LONG);
      return;
    }
    transcriptPostPending.current = true;
    setSavingTranscript(true);
    setPostError(null);
    try {
      await onPostMessage({
        speakerId: activeMember.id,
        speakerName: `${activeMember.name} (Transcript)`,
        role: 'transcript',
        text,
      });
      setFinalTranscript((current) => {
        const buffer = current.trimStart();
        return buffer.startsWith(text) ? buffer.slice(text.length).trimStart() : current;
      });
    } catch {
      setPostError('Could not post transcript to the room. Please try again.');
    } finally {
      transcriptPostPending.current = false;
      setSavingTranscript(false);
    }
  };

  const handleSendRoomMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!composerText.trim() || !activeMember) return;
    setSendingMsg(true);
    setComposerError(null);
    try {
      await onPostMessage({
        speakerId: activeMember.id,
        speakerName: activeMember.name,
        role: 'member',
        text: composerText.trim(),
      });
      setComposerText('');
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : 'Could not post to the room. Please try again.');
    } finally {
      setSendingMsg(false);
    }
  };

  const handleCreateSession = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingSession(true);
    setSessionError(null);
    try {
      await onCreateSession(newSessionTitle.trim() || undefined);
      setNewSessionTitle('');
      setShowNewSessionForm(false);
    } catch (err) {
      setSessionError(
        err instanceof Error ? err.message : 'Could not create live session.'
      );
    } finally {
      setCreatingSession(false);
    }
  };

  const handleExtractFromTranscript = async () => {
    setExtracting(true);
    setExtractError(null);
    try {
      const localDictation = finalTranscript.trim();
      const transcriptOverride = localDictation
        ? [
            ...messages.map((m) => `${m.speakerName}: ${m.text}`),
            `${activeMember?.name ?? 'Speaker'}: ${localDictation}`,
          ]
            .filter(Boolean)
            .join('\n')
        : undefined;
      const res = await workspaceApi.extractStandupDrafts(
        division.id,
        transcriptOverride,
        activeSessionId
      );
      onWorkspaceUpdate(res.workspace);
    } catch (err) {
      setExtractError(
        err instanceof Error ? err.message : 'Could not extract standup items.'
      );
    } finally {
      setExtracting(false);
    }
  };

  const handleAddManualDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualDraftText.trim() || !activeMember) return;
    setDraftError(null);
    try {
      await onAddDraft({
        memberId: activeMember.id,
        category: manualDraftCategory,
        text: manualDraftText.trim(),
      });
      setManualDraftText('');
      setShowManualDraft(false);
    } catch (err) {
      setDraftError(
        err instanceof Error ? err.message : 'Could not add draft activity.'
      );
    }
  };

  const handleUpdateDraftItem = async (
    id: string,
    patch: { selected?: boolean; memberId?: string; text?: string }
  ) => {
    setDraftError(null);
    try {
      await onUpdateDraft(id, patch);
    } catch (err) {
      setDraftError(
        err instanceof Error ? err.message : 'Could not update draft activity.'
      );
    }
  };

  const handlePublish = async () => {
    setPublishing(true);
    setPublishNotice(null);
    setPublishError(null);
    try {
      const count = await onPublishDrafts();
      setPublishNotice(`Published ${count} standup item(s) to today's board.`);
      setTimeout(() => setPublishNotice(null), 4000);
    } catch (err) {
      setPublishError(
        err instanceof Error ? err.message : 'Could not publish selected drafts.'
      );
    } finally {
      setPublishing(false);
    }
  };

  const activeMemberIds = useMemo(
    () => new Set(activeMembers.map((m) => m.id)),
    [activeMembers]
  );

  const visibleDrafts = useMemo(
    () =>
      draftFilter === 'mine' && activeMember
        ? drafts.filter((d) => d.memberId === activeMember.id)
        : drafts,
    [drafts, draftFilter, activeMember]
  );

  const unconfirmedDraftsCount = drafts.filter(
    (d) =>
      Boolean(d.needsConfirmation) ||
      !d.memberId ||
      !activeMemberIds.has(d.memberId)
  ).length;

  const selectedDraftsCount = drafts.filter(
    (d) =>
      d.selected &&
      !d.needsConfirmation &&
      typeof d.memberId === 'string' &&
      activeMemberIds.has(d.memberId)
  ).length;
  const divisionMeetSpaces = meetSpaces.filter(
    (s) => s.divisionId === division.id && isValidMeetUrl(s.meetingUri)
  );

  return (
    <div className="space-y-6">
      {/* Live Session Header (Matching Screenshot 3) */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <div className="text-xs font-medium text-[#0B6B53]">
            Collaborative Standup Room · {division.name}
          </div>
          <h1 className="mt-1 text-2xl font-bold tracking-tight text-[#17211D] sm:text-3xl">
            Standup Live
          </h1>
          <p className="mt-1 text-sm text-[#5D6B65]">
            {formatLongDate(selectedDate)} · Host video standups via Google Meet or interview each teammate with Gemini Live voice.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex min-h-[42px] items-center rounded-xl border border-[#E2E0D8] bg-white px-3 py-2 font-mono text-xs font-semibold text-[#37433E] tabular-nums">
            Session {formattedClock}
          </div>
          <button
            type="button"
            onClick={() => void handlePublish()}
            disabled={publishing || selectedDraftsCount === 0}
            className="inline-flex min-h-[42px] flex-1 items-center justify-center gap-2 rounded-xl bg-[#0B6B53] px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-[#085441] disabled:opacity-50 whitespace-nowrap shrink-0 sm:flex-initial"
          >
            <CheckCircle2 className="h-4 w-4" />
            {publishing
              ? 'Publishing...'
              : `Publish Selected (${selectedDraftsCount})`}
          </button>
        </div>
      </div>

      {publishNotice && (
        <div
          role="status"
          className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-medium text-[#0B6B53]"
        >
          {publishNotice}
        </div>
      )}

      {publishError && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-700"
        >
          {publishError}
        </div>
      )}

      {/* Session Roster, Concurrent Session Switcher & Speaker Persona Bar */}
      <section className="space-y-3 rounded-2xl border border-[#E6E4DD] bg-white px-4 py-3.5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-center gap-3 overflow-x-auto pb-0.5 lg:pb-0">
            <span className="text-xs font-semibold text-[#6B7973] whitespace-nowrap">
              Session Team
            </span>
            <div className="flex items-center -space-x-1.5">
              {activeMembers.map((m) => (
                <span
                  key={m.id}
                  title={`${m.name} (${m.role})`}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border-2 border-white text-[11px] font-bold"
                  style={{ backgroundColor: m.avatarBg, color: m.avatarText }}
                >
                  {m.initials}
                </span>
              ))}
            </div>
            <span className="text-xs text-[#6B7973] whitespace-nowrap tabular-nums">
              {activeMembers.length} active
            </span>
          </div>

          <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
            <div className="flex items-center gap-2">
              <label
                htmlFor="live-session-select"
                className="text-xs font-medium text-[#6B7973] whitespace-nowrap"
              >
                Live Session
              </label>
              <select
                id="live-session-select"
                value={activeSessionId}
                onChange={(e) => onSelectSession(e.target.value)}
                className="min-h-[38px] min-w-0 flex-1 rounded-xl border border-[#DCDAD2] bg-[#FAF9F5] px-3 py-1.5 text-xs font-semibold text-[#17211D] focus:border-[#0B6B53] focus:outline-none sm:flex-initial"
              >
                {sessions.map((sess) => (
                  <option key={sess.id} value={sess.id}>
                    {sess.title}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => setShowNewSessionForm((prev) => !prev)}
                className="inline-flex min-h-[38px] items-center gap-1 rounded-xl border border-[#DCDAD2] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#0B6B53] hover:bg-[#FAF9F5] whitespace-nowrap shrink-0"
              >
                <Plus className="h-3.5 w-3.5" />
                New Session
              </button>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <label
                htmlFor="live-speaker-select"
                className="text-xs font-medium text-[#6B7973] whitespace-nowrap"
              >
                Speaking as
              </label>
              <select
                id="live-speaker-select"
                value={activeMember?.id ?? ''}
                onChange={(e) => setActiveMemberId(e.target.value)}
                disabled={activeMembers.length === 0}
                className="min-h-[38px] flex-1 rounded-xl border border-[#DCDAD2] bg-[#FAF9F5] px-3 py-1.5 text-xs font-semibold text-[#17211D] focus:border-[#0B6B53] focus:outline-none disabled:opacity-50 sm:flex-initial"
              >
                {activeMembers.length === 0 ? (
                  <option value="">No active members</option>
                ) : (
                  activeMembers.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))
                )}
              </select>
            </div>
          </div>
        </div>

        {showNewSessionForm && (
          <form
            onSubmit={(e) => void handleCreateSession(e)}
            className="flex flex-col gap-2 border-t border-[#F0EFEA] pt-3 sm:flex-row sm:items-center"
          >
            <input
              type="text"
              value={newSessionTitle}
              onChange={(e) => setNewSessionTitle(e.target.value)}
              placeholder={`New ${division.name} session title (e.g. Release Triage)...`}
              aria-label="New live session title"
              className="min-w-0 flex-1 rounded-xl border border-[#DCDAD2] bg-[#FAF9F5] px-3 py-2 text-xs text-[#17211D] focus:border-[#0B6B53] focus:bg-white focus:outline-none"
            />
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setShowNewSessionForm(false);
                  setSessionError(null);
                }}
                className="min-h-[36px] rounded-xl border border-[#DCDAD2] bg-white px-3 py-1.5 text-xs font-medium text-[#52605A] hover:bg-[#FAF9F5]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={creatingSession}
                className="min-h-[36px] rounded-xl bg-[#0B6B53] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#085441] disabled:opacity-50"
              >
                {creatingSession ? 'Creating...' : 'Create Session'}
              </button>
            </div>
          </form>
        )}

        {sessionError && (
          <div
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
          >
            {sessionError}
          </div>
        )}
      </section>

      {/* Top Row: Google Meet Video Standup + AI Voice Interviewer */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
        {/* Google Meet Video Standup Room */}
        <section className="rounded-2xl border border-[#E6E4DD] bg-white p-5 xl:col-span-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-xs font-semibold text-[#0B6B53]">
                Video Standup · Google Meet
              </div>
              <h2 className="mt-0.5 text-base font-bold text-[#17211D]">
                Instant Standup Video Meet
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[#6B7973]">
                Create a live Google Meet conference room for synchronous team standups or inspect recent calls.
              </p>
            </div>
            <Video className="h-5 w-5 text-[#0B6B53] shrink-0" />
          </div>

          {googleUser ? (
            <div className="mt-4 space-y-3">
              <div>
                <label
                  htmlFor="meet-room-title"
                  className="block text-xs font-semibold text-[#37433E]"
                >
                  Meeting Title
                </label>
                <input
                  id="meet-room-title"
                  type="text"
                  value={meetTitle}
                  onChange={(e) => setMeetTitle(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#DCDAD2] bg-[#FAF9F5] px-3 py-2 text-sm text-[#17211D] focus:border-[#0B6B53] focus:bg-white focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-1 gap-2 sm:flex sm:flex-wrap sm:items-center">
                <button
                  type="button"
                  onClick={() => onRequestCreateMeet(meetTitle.trim() || `${division.name} Standup`)}
                  disabled={meetLoading}
                  className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-xl bg-[#0B6B53] px-4 py-2 text-xs font-semibold text-white hover:bg-[#085441] disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Video className="h-3.5 w-3.5" />
                  {meetLoading ? 'Creating...' : 'Create Google Meet Room'}
                </button>
                <button
                  type="button"
                  onClick={onLoadMeetHistory}
                  disabled={meetLoading}
                  className="min-h-[42px] rounded-xl border border-[#DCDAD2] bg-white px-3 py-2 text-xs font-semibold text-[#37433E] hover:bg-[#F6F5F0] whitespace-nowrap shrink-0"
                >
                  Recent Conferences
                </button>
              </div>
            </div>
          ) : (
            <div className="mt-4 rounded-xl border border-dashed border-[#DFDDD5] bg-[#FAF9F5] p-4 space-y-3">
              <p className="text-xs leading-relaxed text-[#52605A]">
                Sign in with Google to generate live Google Meet links and load conference history for your standups.
              </p>
              <GoogleSignInButton
                onClick={onGoogleSignIn}
                disabled={googleAuthBusy}
                label={googleAuthBusy ? 'Connecting...' : 'Sign in with Google'}
              />
            </div>
          )}

          {meetError && (
            <div
              role="alert"
              className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
            >
              {meetError}
            </div>
          )}

          {divisionMeetSpaces.length > 0 && (
            <div className="mt-4 space-y-2 border-t border-[#F0EFEA] pt-3.5">
              <div className="text-xs font-semibold text-[#52605A]">
                Active Standup Links
              </div>
              {divisionMeetSpaces.slice(0, 3).map((space) => (
                <div
                  key={space.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-[#E6E4DD] bg-[#FAF9F5] px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold text-[#17211D]">
                      {space.title}
                    </div>
                    <div className="truncate font-mono text-[11px] text-[#0B6B53]">
                      {space.meetingUri}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard?.writeText(space.meetingUri);
                        setCopiedUri(space.meetingUri);
                        setTimeout(() => setCopiedUri(null), 2000);
                      }}
                      aria-label={`Copy link for ${space.title}`}
                      className="rounded-lg border border-[#DCDAD2] bg-white px-2 py-1 text-[11px] font-medium text-[#37433E] hover:bg-[#F3F2EC]"
                    >
                      {copiedUri === space.meetingUri ? (
                        <Check className="h-3.5 w-3.5 text-[#0B6B53]" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </button>
                    <a
                      href={space.meetingUri}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-lg bg-[#0B6B53] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#085441]"
                    >
                      Join
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                </div>
              ))}
            </div>
          )}

          {meetConferences.length > 0 && (
            <div className="mt-4 space-y-1.5 border-t border-[#F0EFEA] pt-3">
              <div className="text-xs font-semibold text-[#52605A]">
                Recent Meet Conference Records
              </div>
              {meetConferences.slice(0, 3).map((rec) => (
                <div
                  key={rec.name}
                  className="flex items-center justify-between text-xs text-[#6B7973]"
                >
                  <span className="truncate font-mono">{rec.name.split('/').pop()}</span>
                  <span className="tabular-nums">
                    {rec.startTime ? new Date(rec.startTime).toLocaleDateString() : 'Recorded'}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Real-Time Gemini Live AI Voice Interviewer (gemini-3.8-live) */}
        <section className="rounded-2xl border border-[#CBE7DC] bg-[#134E3E] p-5 text-white xl:col-span-7">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <div className="text-xs font-semibold text-emerald-200">
                Async 1-on-1 · Gemini Live Voice
              </div>
              <h2 className="mt-0.5 text-base font-bold text-white">
                AI Standup Voice Interviewer
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-emerald-100/80">
                Prefer async over a live video call? Speak naturally with StandBoard AI for 90 seconds—it interviews{' '}
                <strong className="text-white">{activeMember?.name}</strong> and captures your update in real time.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center shrink-0">
              <label htmlFor="ai-language-select" className="sr-only">
                AI Interviewer Language
              </label>
              <select
                id="ai-language-select"
                value={interviewLanguage}
                onChange={(e) => setInterviewLanguage(e.target.value as InterviewLanguage)}
                disabled={interviewStatus === 'live' || interviewStatus === 'connecting'}
                className="min-h-[38px] w-full rounded-xl border border-white/20 bg-white/10 px-2.5 py-1.5 text-xs font-medium text-white focus:outline-none sm:w-auto"
              >
                {INTERVIEW_LANGUAGES.map((lang) => (
                  <option key={lang.id} value={lang.id} className="text-[#17211D]">
                    {lang.label}
                  </option>
                ))}
              </select>

              <label htmlFor="ai-voice-select" className="sr-only">
                AI Interviewer Voice
              </label>
              <select
                id="ai-voice-select"
                value={voiceName}
                onChange={(e) => setVoiceName(e.target.value as (typeof VOICES)[number])}
                disabled={interviewStatus === 'live' || interviewStatus === 'connecting'}
                className="min-h-[38px] w-full rounded-xl border border-white/20 bg-white/10 px-2.5 py-1.5 text-xs font-medium text-white focus:outline-none sm:w-auto"
              >
                {VOICES.map((v) => (
                  <option key={v} value={v} className="text-[#17211D]">
                    Voice: {v}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {interviewError && (
            <div
              role="alert"
              className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-300/40 bg-red-950/50 px-3.5 py-2 text-xs text-red-100"
            >
              <span>{interviewError}</span>
              {!googleUser && (
                <button
                  type="button"
                  onClick={onGoogleSignIn}
                  disabled={googleAuthBusy}
                  className="rounded-lg bg-white px-2.5 py-1 text-[11px] font-semibold text-[#134E3E] hover:bg-emerald-50 disabled:opacity-60"
                >
                  {googleAuthBusy ? 'Connecting...' : 'Sign in with Google'}
                </button>
              )}
            </div>
          )}

          {interviewPostError && (
            <div role="alert" className="mt-3 rounded-xl border border-red-300/40 bg-red-950/50 px-3.5 py-2 text-xs text-red-100">
              {interviewPostError}
            </div>
          )}

          <div className="mt-4 flex flex-col items-stretch gap-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
            {interviewStatus === 'live' ? (
              <button
                type="button"
                onClick={stopVoiceInterview}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-red-500 px-4 py-2.5 text-xs font-semibold text-white hover:bg-red-600 whitespace-nowrap shrink-0"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                End Voice Interview
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void startVoiceInterview()}
                disabled={interviewStatus === 'connecting' || savingInterview}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-white px-4 py-2.5 text-xs font-semibold text-[#134E3E] hover:bg-emerald-50 disabled:opacity-60 whitespace-nowrap shrink-0"
              >
                {interviewStatus === 'connecting' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Mic className="h-3.5 w-3.5" />
                )}
                {interviewStatus === 'connecting'
                  ? 'Connecting Voice Session...'
                  : 'Start AI Voice Interview'}
              </button>
            )}

            {interviewStatus === 'live' && (
              <span className="inline-flex items-center justify-center gap-2 text-xs font-medium text-emerald-100 sm:justify-start">
                <span className="h-2 w-2 rounded-full bg-emerald-300 animate-pulse" />
                <Volume2 className="h-3.5 w-3.5" />
                Live microphone streaming · Speak naturally
              </span>
            )}

            {interviewTurns.length > 0 && (
              <button
                type="button"
                onClick={() => void saveInterviewToRoom()}
                disabled={savingInterview || interviewStatus === 'connecting'}
                aria-busy={savingInterview}
                className="min-h-[42px] rounded-xl border border-white/25 bg-white/10 px-3.5 py-2 text-xs font-semibold text-white hover:bg-white/20 disabled:opacity-60 whitespace-nowrap shrink-0 sm:ml-auto"
              >
                {savingInterview ? 'Posting...' : 'Send Interview to Room Transcript'}
              </button>
            )}
          </div>

          <div className="mt-4 max-h-36 overflow-y-auto rounded-xl bg-black/20 p-3.5 text-xs space-y-2">
            {interviewTurns.length === 0 ? (
              <p className="text-emerald-100/75">
                Live voice transcript will appear here once the interview begins. Uses real-time 16kHz input and 24kHz audio output.
              </p>
            ) : (
              interviewTurns.map((turn) => (
                <div key={turn.id} className="leading-relaxed">
                  <span className="font-semibold text-emerald-200">
                    {turn.speaker}:{' '}
                  </span>
                  <span className="text-white/95">{turn.text}</span>
                </div>
              ))
            )}
          </div>
        </section>
      </div>

      {/* Main Collaborative Workspace Split: Room Feed & Transcription (Left) + AI Extract & Drafts (Right) */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
        {/* Left: Live Room Messages & Audio Transcription Tools */}
        <section className="flex flex-col rounded-2xl border border-[#E6E4DD] bg-white xl:col-span-7">
          <div className="flex flex-col items-stretch gap-2.5 border-b border-[#F0EFEA] px-4 py-3.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-5">
            <h2 className="text-sm font-bold text-[#17211D]">
              Conversation & Audio Transcription
            </h2>
            <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
              {transcribeStatus === 'listening' || transcribeStatus === 'draining' ? (
                <button
                  type="button"
                  onClick={stopLiveTranscription}
                  disabled={transcribeStatus === 'draining'}
                  className="inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700 whitespace-nowrap shrink-0"
                >
                  <MicOff className="h-3.5 w-3.5" />
                  {transcribeStatus === 'draining' ? 'Finishing dictation...' : 'Stop Dictation'}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void startLiveTranscription()}
                  disabled={transcribeStatus === 'connecting'}
                  className="inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl border border-[#DCDAD2] bg-[#FAF9F5] px-3 py-1.5 text-xs font-semibold text-[#17211D] hover:bg-[#EFECE5] disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Mic className="h-3.5 w-3.5 text-[#0B6B53]" />
                  {transcribeStatus === 'connecting'
                    ? 'Starting...'
                    : 'Live Dictation'}
                </button>
              )}

              <input
                ref={fileInputRef}
                type="file"
                accept="audio/mp3,audio/mpeg,audio/wav,audio/webm,audio/ogg,audio/mp4,audio/m4a"
                onChange={(e) => void handleUploadAudioFile(e)}
                className="hidden"
                id="audio-upload-input"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploadingAudio}
                className="inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl border border-[#DCDAD2] bg-white px-3 py-1.5 text-xs font-semibold text-[#37433E] hover:bg-[#F6F5F0] disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                {uploadingAudio ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Upload className="h-3.5 w-3.5" />
                )}
                {uploadingAudio ? 'Transcribing...' : 'Upload Audio'}
              </button>
            </div>
          </div>

          {(transcribeError || uploadError) && (
            <div
              role="alert"
              className="mx-5 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2 text-xs text-red-700"
            >
              <span>{transcribeError || uploadError}</span>
              {transcribeError && !googleUser && (
                <button
                  type="button"
                  onClick={onGoogleSignIn}
                  disabled={googleAuthBusy}
                  className="rounded-lg bg-[#0B6B53] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#085441] disabled:opacity-60"
                >
                  {googleAuthBusy ? 'Connecting...' : 'Sign in with Google'}
                </button>
              )}
            </div>
          )}

          {postError && (
            <div role="alert" className="mx-5 mt-3 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2 text-xs text-red-700">
              {postError}
            </div>
          )}

          {/* Live Dictation Scratchpad */}
          {(transcribeStatus === 'listening' || finalTranscript || interimTranscript) && (
            <div className="mx-5 mt-3 rounded-xl border border-[#CBE7DC] bg-[#EAF7F2]/70 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#0B6B53]">
                  <FileAudio className="h-3.5 w-3.5" />
                  {transcribeStatus === 'listening'
                    ? 'Live Speech-to-Text Active'
                    : 'Transcribed Voice Update'}
                </span>
                {finalTranscript && (
                  <button
                    type="button"
                    onClick={() => void handleAppendTranscriptToRoom()}
                    disabled={transcribeStatus === 'draining' || savingTranscript}
                    aria-busy={savingTranscript}
                    className="rounded-lg bg-[#0B6B53] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#085441] disabled:opacity-50"
                  >
                    {savingTranscript ? 'Posting...' : 'Post to Room'}
                  </button>
                )}
              </div>
              <p className="mt-1.5 text-sm text-[#17211D]">
                {finalTranscript}{' '}
                <span className="italic text-[#52605A]">{interimTranscript}</span>
              </p>
            </div>
          )}

          {/* Scrollable Room Feed */}
          <div
            ref={feedContainerRef}
            className="flex-1 space-y-3 overflow-y-auto p-3.5 max-h-[320px] sm:max-h-[380px] sm:p-5"
          >
            {messages.length === 0 ? (
              <p className="rounded-xl bg-[#FAF9F5] px-4 py-8 text-center text-xs text-[#6B7973]">
                No updates in this {division.name} session yet. Post a message below or start an AI voice interview.
              </p>
            ) : (
              messages.map((msg) => (
                <div
                  key={msg.id}
                  className={`rounded-xl border px-4 py-3 ${
                    msg.role === 'ai-interviewer'
                      ? 'border-[#D2E8DF] bg-[#F1FAF6]'
                      : msg.role === 'transcript'
                      ? 'border-sky-200/80 bg-sky-50/50'
                      : 'border-[#ECEAE3] bg-[#FCFBF9]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-bold text-[#17211D]">{msg.speakerName}</span>
                    <span className="font-mono text-[11px] text-[#7A8782] tabular-nums">
                      {msg.timestamp}
                    </span>
                  </div>
                  <p className="mt-1 text-sm leading-relaxed text-[#26322D]">
                    {msg.text}
                  </p>
                </div>
              ))
            )}
          </div>

          {/* Room Message Composer */}
          {composerError && (
            <div role="alert" className="mx-5 my-3 text-xs text-red-700">{composerError}</div>
          )}
          <form
            onSubmit={(e) => void handleSendRoomMessage(e)}
            className="flex items-center gap-2 border-t border-[#F0EFEA] p-3 sm:p-4"
          >
            <input
              type="text"
              value={composerText}
              onChange={(e) => setComposerText(e.target.value)}
              placeholder={`Share an update as ${activeMember?.name ?? 'teammate'}...`}
              aria-label="Send standup room message"
              className="min-w-0 flex-1 rounded-xl border border-[#DCDAD2] bg-[#FAF9F5] px-3.5 py-2.5 text-base text-[#17211D] focus:border-[#0B6B53] focus:bg-white focus:outline-none sm:text-sm"
            />
            <button
              type="submit"
              disabled={sendingMsg || !composerText.trim()}
              aria-label="Send message"
              className="inline-flex h-11 items-center gap-1.5 rounded-xl bg-[#0B6B53] px-4 text-xs font-semibold text-white hover:bg-[#085441] disabled:opacity-50 whitespace-nowrap shrink-0 sm:h-10"
            >
              <Send className="h-3.5 w-3.5" />
              Post
            </button>
          </form>
        </section>

        {/* Right: AI Transcript-to-Draft Extractor + Draft Activities Checklist */}
        <div className="space-y-4 xl:col-span-5">
          <section className="rounded-2xl border border-indigo-200/70 bg-[#F7F6FC] p-5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-indigo-700" />
                <h2 className="text-sm font-bold text-[#1E1B4B]">
                  Turn conversation into standup items
                </h2>
              </div>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-[#4C4975]">
              Extract structured Completed items, Today&apos;s Plans, and Blockers from the room conversation and audio transcripts automatically.
            </p>
            {extractError && (
              <div
                role="alert"
                className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
              >
                {extractError}
              </div>
            )}
            <button
              type="button"
              onClick={() => void handleExtractFromTranscript()}
              disabled={extracting}
              className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl border border-indigo-300/70 bg-white px-4 py-2.5 text-xs font-semibold text-indigo-900 transition-colors hover:bg-indigo-50 disabled:opacity-50"
            >
              {extracting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Sparkles className="h-4 w-4" />
              )}
              {extracting
                ? 'Extracting structured updates...'
                : 'Extract Drafts from Transcript'}
            </button>
          </section>

          <section className="rounded-2xl border border-[#E6E4DD] bg-white p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-[#17211D]">
                Draft Activities{' '}
                <span className="ml-1 font-mono text-xs text-[#6B7973] tabular-nums">
                  {drafts.length}
                </span>
              </h2>
              <div className="flex items-center gap-3 text-xs font-semibold">
                <button
                  type="button"
                  onClick={() => setDraftFilter('all')}
                  className={
                    draftFilter === 'all'
                      ? 'border-b-2 border-[#0B6B53] pb-1 text-[#0B6B53]'
                      : 'pb-1 text-[#6B7973] hover:text-[#17211D]'
                  }
                >
                  All Team
                </button>
                <button
                  type="button"
                  onClick={() => setDraftFilter('mine')}
                  className={
                    draftFilter === 'mine'
                      ? 'border-b-2 border-[#0B6B53] pb-1 text-[#0B6B53]'
                      : 'pb-1 text-[#6B7973] hover:text-[#17211D]'
                  }
                >
                  My Notes
                </button>
              </div>
            </div>

            {draftError && (
              <div
                role="alert"
                className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
              >
                {draftError}
              </div>
            )}

            {unconfirmedDraftsCount > 0 && (
              <div
                role="status"
                className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800"
              >
                {unconfirmedDraftsCount} draft(s) marked{' '}
                <strong>Perlu konfirmasi</strong>. Assign an active {division.name}{' '}
                member before selecting or publishing.
              </div>
            )}

            <div className="mt-3.5 space-y-2 max-h-64 overflow-y-auto">
              {visibleDrafts.length === 0 ? (
                <p className="rounded-xl bg-[#FAF9F5] px-4 py-6 text-center text-xs text-[#6B7973]">
                  No draft activities in this session yet. Extract from the room transcript or add one manually.
                </p>
              ) : (
                visibleDrafts.map((draft) => {
                  const owner = draft.memberId
                    ? activeMembers.find((m) => m.id === draft.memberId)
                    : undefined;
                  const needsConfirmation = Boolean(
                    draft.needsConfirmation || !owner
                  );
                  return (
                    <div
                      key={draft.id}
                      className={`flex items-start gap-3 rounded-xl border p-3 transition-colors ${
                        needsConfirmation
                          ? 'border-amber-200 bg-amber-50/60'
                          : 'border-[#ECEAE3] bg-[#FCFBF9] hover:border-[#D2CFC5]'
                      }`}
                    >
                      <input
                        type="checkbox"
                        aria-label={`Select draft: ${draft.text}`}
                        checked={draft.selected && !needsConfirmation}
                        disabled={needsConfirmation}
                        onChange={(e) =>
                          void handleUpdateDraftItem(draft.id, {
                            selected: e.target.checked,
                          })
                        }
                        className="mt-0.5 h-4 w-4 rounded accent-[#0B6B53] disabled:cursor-not-allowed disabled:opacity-50"
                      />
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="text-xs font-semibold text-[#17211D]">
                          {draft.text}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#6B7973]">
                          <span
                            className={
                              draft.category === 'blocker'
                                ? 'font-semibold text-amber-700'
                                : draft.category === 'completed'
                                ? 'font-semibold text-[#52605A]'
                                : 'font-semibold text-[#0B6B53]'
                            }
                          >
                            {draft.category === 'plan'
                              ? 'Plan'
                              : draft.category === 'completed'
                              ? 'Completed'
                              : 'Blocker'}
                          </span>
                          {needsConfirmation && (
                            <span className="inline-flex items-center rounded-md border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                              Perlu konfirmasi
                            </span>
                          )}
                          <select
                            aria-label={`Owner for draft: ${draft.text}`}
                            value={owner?.id ?? ''}
                            onChange={(e) => {
                              if (e.target.value) {
                                void handleUpdateDraftItem(draft.id, {
                                  memberId: e.target.value,
                                });
                              }
                            }}
                            className="rounded-lg border border-[#DCDAD2] bg-white px-2 py-0.5 text-[11px] font-medium text-[#17211D] focus:border-[#0B6B53] focus:outline-none"
                          >
                            {!owner && (
                              <option value="" disabled>
                                Pilih pemilik ({division.name})...
                              </option>
                            )}
                            {activeMembers.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {showManualDraft ? (
              <form
                onSubmit={(e) => void handleAddManualDraft(e)}
                className="mt-3 space-y-2 rounded-xl border border-[#E2E0D8] bg-[#FAF9F5] p-3"
              >
                <div className="flex flex-col gap-2 sm:flex-row">
                  <select
                    aria-label="Draft category"
                    value={manualDraftCategory}
                    onChange={(e) =>
                      setManualDraftCategory(
                        e.target.value as LiveDraftActivity['category']
                      )
                    }
                    className="min-h-[38px] rounded-lg border border-[#DCDAD2] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#17211D]"
                  >
                    <option value="plan">Plan</option>
                    <option value="completed">Completed</option>
                    <option value="blocker">Blocker</option>
                  </select>
                  <input
                    type="text"
                    value={manualDraftText}
                    onChange={(e) => setManualDraftText(e.target.value)}
                    placeholder="Add standup item..."
                    className="min-w-0 flex-1 rounded-lg border border-[#DCDAD2] bg-white px-2.5 py-2 text-sm text-[#17211D] focus:border-[#0B6B53] focus:outline-none sm:py-1.5 sm:text-xs"
                  />
                </div>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowManualDraft(false)}
                    className="text-xs font-medium text-[#6B7973] hover:text-[#17211D]"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="rounded-lg bg-[#0B6B53] px-3 py-1 text-xs font-semibold text-white hover:bg-[#085441]"
                  >
                    Add
                  </button>
                </div>
              </form>
            ) : (
              <button
                type="button"
                onClick={() => setShowManualDraft(true)}
                className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-[#D6D3CA] py-2.5 text-xs font-semibold text-[#0B6B53] hover:bg-[#FAF9F5]"
              >
                <Plus className="h-3.5 w-3.5" />
                Add Manual Draft
              </button>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};
