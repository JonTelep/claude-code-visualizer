// lib/parser.js
//
// Pure, dependency-free parser for Claude Code transcript JSONL lines.
// No I/O: this module never touches fs, ~/.claude, or the network.
//
// Public API:
//   parseLine(rawLine) -> parsed object | null
//   class SessionGraph

/**
 * Parse a single raw JSONL line into its JS object form.
 * Never throws: blank lines and lines that fail JSON.parse become null.
 * @param {string} rawLine
 * @returns {object|null}
 */
export function parseLine(rawLine) {
  if (typeof rawLine !== 'string') return null;
  const trimmed = rawLine.trim();
  if (trimmed === '') return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * Normalize a tool_result `content` field to a single string.
 * - string passes through
 * - array: each {"type":"text"} block contributes its text; every other
 *   block (image, or any unknown type) contributes "[<type> block]"
 * - anything else is JSON.stringify'ed
 * Never throws.
 * @param {*} content
 * @returns {string}
 */
function normalizeToolResultContent(content) {
  try {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((block) => {
          if (block && typeof block === 'object') {
            if (block.type === 'text') {
              return typeof block.text === 'string' ? block.text : '';
            }
            if (typeof block.type === 'string') {
              return `[${block.type} block]`;
            }
          }
          return '[unknown block]';
        })
        .join('');
    }
    return JSON.stringify(content);
  } catch {
    return '';
  }
}

/**
 * Concatenate all text blocks of a message content array.
 * @param {Array} content
 * @returns {string}
 */
function concatTextBlocks(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
}

export class SessionGraph {
  constructor(sessionId) {
    this.sessionId = sessionId;
    this.title = null;
    this.events = [];
    // toolUseId -> tool name, populated as tool_start events are emitted.
    this._toolNameById = new Map();
    // agentId -> true, for idempotent registerAgent.
    this._registeredAgents = new Set();
  }

  /**
   * Apply one parsed transcript entry (from the main transcript or a
   * subagent transcript) and return the normalized events it produces.
   * @param {{kind:'main'}|{kind:'agent', agentId:string}} source
   * @param {object} entry
   * @returns {Array<object>}
   */
  applyEntry(source, entry) {
    if (!entry || typeof entry !== 'object') return [];
    const sourceStr = source && source.kind === 'agent' ? source.agentId : 'main';
    const ts = typeof entry.timestamp === 'string' ? entry.timestamp : null;

    const emitted = [];

    switch (entry.type) {
      case 'ai-title': {
        const title = entry.aiTitle;
        this.title = title;
        emitted.push({ type: 'session_title', source: sourceStr, ts: null, title });
        break;
      }

      case 'user': {
        const message = entry.message || {};
        const content = message.content;

        if (typeof content === 'string') {
          emitted.push({
            type: 'prompt',
            source: sourceStr,
            ts,
            uuid: entry.uuid,
            text: content,
          });
        } else if (Array.isArray(content)) {
          const toolResultBlocks = content.filter((b) => b && b.type === 'tool_result');
          if (toolResultBlocks.length > 0) {
            for (const block of toolResultBlocks) {
              const toolUseId = block.tool_use_id;
              const name = this._toolNameById.has(toolUseId)
                ? this._toolNameById.get(toolUseId)
                : null;
              emitted.push({
                type: 'tool_end',
                source: sourceStr,
                ts,
                toolUseId,
                name,
                isError: block.is_error === true,
                result: normalizeToolResultContent(block.content),
              });
            }
          } else {
            const text = concatTextBlocks(content);
            emitted.push({
              type: 'prompt',
              source: sourceStr,
              ts,
              uuid: entry.uuid,
              text,
            });
          }
        }
        break;
      }

      case 'assistant': {
        const message = entry.message || {};
        const content = Array.isArray(message.content) ? message.content : [];

        const text = concatTextBlocks(content);
        if (text !== '') {
          const assistantTextEvent = {
            type: 'assistant_text',
            source: sourceStr,
            ts,
            uuid: entry.uuid,
            text,
          };
          const u = message.usage;
          if (u !== null && typeof u === 'object') {
            const toCount = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
            assistantTextEvent.usage = {
              input: toCount(u.input_tokens),
              output: toCount(u.output_tokens),
              cacheRead: toCount(u.cache_read_input_tokens),
              cacheCreate: toCount(u.cache_creation_input_tokens),
            };
          }
          emitted.push(assistantTextEvent);
        }

        for (const block of content) {
          if (block && block.type === 'tool_use') {
            this._toolNameById.set(block.id, block.name);
            emitted.push({
              type: 'tool_start',
              source: sourceStr,
              ts,
              uuid: entry.uuid,
              toolUseId: block.id,
              name: block.name,
              input: block.input,
            });
          }
        }
        break;
      }

      default:
        // Silently ignore every other type, including types never seen
        // before (system, mode, permission-mode, last-prompt,
        // file-history-snapshot, attachment, summary, future types, ...).
        break;
    }

    if (emitted.length > 0) {
      this.events.push(...emitted);
    }
    return emitted;
  }

  /**
   * Register a subagent discovered via its meta.json file. Idempotent per
   * agentId: re-registering the same agentId emits nothing.
   * @param {{agentId:string, agentType:string, description:string, toolUseId:string}} meta
   * @returns {Array<object>}
   */
  registerAgent({ agentId, agentType, description, toolUseId }) {
    if (this._registeredAgents.has(agentId)) return [];
    this._registeredAgents.add(agentId);
    const event = {
      type: 'agent_spawn',
      source: 'main',
      ts: null,
      agentId,
      agentType,
      description,
      parentToolUseId: toolUseId,
    };
    this.events.push(event);
    return [event];
  }

  /**
   * @returns {{sessionId: string, title: string|null, events: Array<object>}}
   */
  snapshot() {
    return {
      sessionId: this.sessionId,
      title: this.title,
      events: this.events.slice(),
    };
  }
}
