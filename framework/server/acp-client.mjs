// ACP connections come from the AgentApps framework v2 (agentapps_framework/, a git submodule):
// its AcpClient speaks JSON-RPC 2.0 over the agent's stdio, answers permission and fs requests through
// the callbacks given here, and fails pending requests with the agent's stderr tail when it exits.
// h2g2 keeps its own agent list (framework/agents.json + Settings overrides); this module only starts one.
import { AcpClient, AcpError, PROTOCOL_VERSION, REQUEST_TIMEOUT } from '../../agentapps_framework/acp_framework/ts/agents/protocol/acp-client.ts';

export { AcpClient, AcpError, PROTOCOL_VERSION, REQUEST_TIMEOUT };

export const INIT_TIMEOUT_MS = 60_000;
export const NEW_SESSION_TIMEOUT_MS = 120_000;
const CLIENT_INFO = { name: 'h2g2', version: '0.1.0' };

/**
 * Starts an agent from its h2g2 definition ({ command, args, env }).
 * onPermission(request) resolves to an optionId, or null to cancel; fs holds readTextFile / writeTextFile
 * handlers (omit one and the agent is told it isn't available).
 */
export function startAgent(agent, { cwd, onPermission, fs } = {}) {
  return new AcpClient({
    command: agent.command,
    args: agent.args || [],
    cwd,
    env: agent.env || {},
    onPermission: onPermission || (async () => null),
    fs,
    clientInfo: CLIENT_INFO,
  }).start();
}

/** initialize with h2g2's timeout; throws when the agent speaks another protocol version. */
export async function handshake(client, agentName = 'The agent') {
  const init = await client.initialize({ timeoutMs: INIT_TIMEOUT_MS });
  if (init?.protocolVersion !== PROTOCOL_VERSION) {
    throw new Error(`${agentName} speaks ACP protocol v${init?.protocolVersion}; h2g2 supports v${PROTOCOL_VERSION}`);
  }
  return init;
}

export function newSession(client, cwd) {
  return client.newSession(cwd, [], { timeoutMs: NEW_SESSION_TIMEOUT_MS });
}

/** Text of an agent_message_chunk / agent_thought_chunk content block. */
export const textOf = (content) => (content && content.type === 'text' ? content.text : '');
