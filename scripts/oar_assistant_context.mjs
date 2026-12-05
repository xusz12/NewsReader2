import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const assistantPromptVersion = 1;

export function validPromptFields(request) {
  if (request.task !== 'personal_assistant') {
    return request.system_instructions === undefined && typeof request.prompt === 'string' && Boolean(request.prompt.trim());
  }
  const input = request.prompt ?? request.resume_prompt;
  return (request.prompt === undefined || request.resume_prompt === undefined) &&
    typeof input === 'string' && Boolean(input.trim()) &&
    typeof request.system_instructions === 'string' && Boolean(request.system_instructions.trim()) &&
    typeof request.state_dir === 'string' && path.isAbsolute(request.state_dir);
}

export async function assistantInstructionBinding(request, nativeId, instructions) {
  if (request.task !== 'personal_assistant') return;
  const invalid = request.runtime === 'codex' ? 'codex_session_invalid' : 'oar_invalid_session';
  if (Boolean(nativeId) !== (request.resume_prompt !== undefined)) throw new Error(invalid);
  const file = path.join(request.state_dir, 'instructions.sha256');
  const fingerprint = id => createHash('sha256').update(JSON.stringify([assistantPromptVersion, id, instructions])).digest('hex');
  if (nativeId) {
    let saved;
    try { saved = await fs.readFile(file, 'utf8'); }
    catch (error) { if (!['ENOENT', 'EISDIR'].includes(error.code)) throw error; }
    if (saved !== fingerprint(nativeId)) throw new Error(invalid);
    return;
  }
  return async id => {
    const temporary = file + '.tmp';
    await fs.writeFile(temporary, fingerprint(id), {mode: 0o600});
    await fs.rename(temporary, file);
  };
}

export function assistantContext(request, runtime, installation, session) {
  if (request.task !== 'personal_assistant') return;
  const capabilities = runtime.sessionCapabilities?.(installation);
  if (capabilities?.manualCompaction?.kind !== 'supported' || !capabilities.contextUsage?.tokens ||
      !capabilities.contextUsage.contextWindow || typeof session.compact !== 'function') return;
  return {
    async prepare(resumed, emit, signal) {
      if (!resumed || !request.compact_before_turn) return;
      emit({type: 'oar_progress', phase: 'compacting'});
      try {
        const result = await session.compact({timeoutMs: 45000, signal});
        if (result.kind !== 'completed') throw new Error('assistant_compaction_failed');
      } catch {
        throw new Error('assistant_compaction_failed');
      } finally {
        emit({type: 'oar_progress', phase: 'thinking'});
      }
    },
    due() {
      const usage = session.contextUsage().value;
      return Number.isFinite(usage?.tokens) && Number.isFinite(usage.contextWindow) &&
        usage.contextWindow > 0 && usage.tokens >= 0.8 * usage.contextWindow;
    },
  };
}

export function decodeSessionMapping(data) {
  try {
    const mapping = JSON.parse(data);
    if (mapping && typeof mapping.id === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(mapping.id)) return mapping;
  } catch {}
  throw new Error('oar_invalid_session');
}
