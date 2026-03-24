#!/usr/bin/env npx tsx
/**
 * SDK-based background worker that sends messages to Letta via
 * Letta Code SDK.
 * Gives the Subconscious agent client-side tool access (Read, Grep, Glob, etc.).
 *
 * Spawned by send_messages_to_letta.ts as a detached process.
 * Falls back gracefully if the SDK is not available.
 *
 * Usage: npx tsx send_worker_sdk.ts <payload_file>
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const uid = typeof process.getuid === 'function' ? process.getuid() : process.pid;
const TEMP_STATE_DIR = path.join(os.tmpdir(), `letta-claude-sync-${uid}`);
const LOG_FILE = path.join(TEMP_STATE_DIR, 'send_worker_sdk.log');

interface SdkPayload {
  agentId: string;
  conversationId: string;
  sessionId: string;
  message: string;
  stateFile: string;
  newLastProcessedIndex: number;
  cwd: string;
  sdkToolsMode: 'read-only' | 'full';
}

function log(message: string): void {
  const dir = path.dirname(LOG_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const timestamp = new Date().toISOString();
  fs.appendFileSync(LOG_FILE, `[${timestamp}] ${message}\n`);
}

async function sendViaSdk(payload: SdkPayload): Promise<boolean> {
  log(`Loading Letta Code SDK...`);

  const { resumeSession } = await import('@letta-ai/letta-code-sdk');

  const readOnlyTools = ['Read', 'Grep', 'Glob', 'web_search', 'fetch_webpage'];
  const blockedTools = ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode'];

  const sessionOptions: Record<string, unknown> = {
    disallowedTools: blockedTools,
    permissionMode: 'bypassPermissions',
    cwd: payload.cwd,
    skillSources: [],
    systemInfoReminder: false,
    sleeptime: { trigger: 'off' },
  };

  if (payload.sdkToolsMode === 'off') {
    sessionOptions.disallowedTools = [...blockedTools, ...readOnlyTools, 'Bash', 'Edit', 'Write', 'Task', 'Glob', 'Grep', 'Read'];
  } else if (payload.sdkToolsMode === 'read-only') {
    sessionOptions.allowedTools = readOnlyTools;
  }

  const toolsLabel = payload.sdkToolsMode === 'off' ? 'none' : payload.sdkToolsMode === 'read-only' ? readOnlyTools.join(', ') : 'all';
  log(`Creating SDK session for conversation ${payload.conversationId} (mode: ${payload.sdkToolsMode})`);
  log(`  agent: ${payload.agentId}`);
  log(`  cwd: ${payload.cwd}`);
  log(`  allowedTools: ${toolsLabel}`);

  const session = resumeSession(payload.conversationId, sessionOptions);

  const STREAM_TIMEOUT_MS = 120_000; // 2 minutes

  try {
    log(`Sending message (${payload.message.length} chars)...`);
    await session.send(payload.message);

    let assistantResponse = '';
    let messageCount = 0;

    const streamWithTimeout = async () => {
      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error(`Stream timed out after ${STREAM_TIMEOUT_MS / 1000}s`)), STREAM_TIMEOUT_MS);
      });

      const streamPromise = (async () => {
        for await (const msg of session.stream()) {
          messageCount++;
          if (msg.type === 'assistant' && msg.content) {
            assistantResponse += msg.content;
            log(`  Assistant chunk: ${msg.content.substring(0, 100)}...`);
          } else if (msg.type === 'tool_call') {
            log(`  Tool call: ${(msg as any).toolName}`);
          } else if (msg.type === 'error') {
            log(`  Error: ${(msg as any).message}`);
          }
        }
      })();

      await Promise.race([streamPromise, timeoutPromise]);
    };

    await streamWithTimeout();

    log(`Stream complete: ${messageCount} messages, assistant response: ${assistantResponse.length} chars`);

    return true;

  } finally {
    session.close();
    log('SDK session closed');
  }
}

async function main(): Promise<void> {
  const payloadFile = process.argv[2];

  if (!payloadFile) {
    log('ERROR: No payload file specified');
    process.exit(1);
  }

  log('='.repeat(60));
  log(`SDK Worker started with payload: ${payloadFile}`);

  try {
    if (!fs.existsSync(payloadFile)) {
      log(`ERROR: Payload file not found: ${payloadFile}`);
      process.exit(1);
    }

    const payload: SdkPayload = JSON.parse(fs.readFileSync(payloadFile, 'utf-8'));
    log(`Loaded payload for session ${payload.sessionId}`);

    const success = await sendViaSdk(payload);

    if (success) {
      const state = JSON.parse(fs.readFileSync(payload.stateFile, 'utf-8'));
      state.lastProcessedIndex = payload.newLastProcessedIndex;
      // Atomic write: write to temp file then rename to avoid corruption on concurrent access
      const tmpFile = `${payload.stateFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2));
      fs.renameSync(tmpFile, payload.stateFile);
      log(`Updated state: lastProcessedIndex=${payload.newLastProcessedIndex}`);
    }

    fs.unlinkSync(payloadFile);
    log('Cleaned up payload file');
    log('SDK Worker completed successfully');

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    log(`ERROR: ${errorMessage}`);
    if (error instanceof Error && error.stack) {
      log(`Stack: ${error.stack}`);
    }
    process.exit(1);
  }
}

main();
