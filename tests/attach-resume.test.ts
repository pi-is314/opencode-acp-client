import { describe, expect, it } from 'vitest';
import { bridgeResumeFields } from '../src/index.js';
import { AcpError, errorDetails } from '../src/acp/client.js';

describe('resuming while attached to a running bridge', () => {
  // ★ The bug this pins, measured on a clean machine: `oc-acp-client -s <id>` produced TWO agents.
  // `attachThroughService` asks the service to load the session (one writer), and the launcher then
  // built its own BridgeServer with the resume fields — which spawned a second agent for the same
  // session. The service's load was refused, and the TUI points at the service, so the user saw
  // "could not load this session" while an invisible agent had actually succeeded.
  it('gives the local bridge NO resume work when the session belongs to a remote bridge', () => {
    expect(
      bridgeResumeFields({ attached: true, resolvedSession: 'ses_agent_side', visibleSessionId: 'ses_visible' }),
    ).toEqual({});
  });

  it('still hands the resume to the local bridge when this process owns it', () => {
    expect(
      bridgeResumeFields({ attached: false, resolvedSession: 'ses_agent_side', visibleSessionId: 'ses_visible' }),
    ).toEqual({ resumeSession: 'ses_agent_side', resumeVisibleSessionId: 'ses_visible' });
  });

  it('falls back to the stored resume session, and omits an absent visible id', () => {
    expect(bridgeResumeFields({ attached: false, resumeAgentSession: 'ses_stored' })).toEqual({
      resumeSession: 'ses_stored',
    });
  });
});

describe("the agent's own explanation", () => {
  // dsh answers `session/load` with `message: "Internal error"` and the real reason in
  // `error.data.details`. Keeping only the message left our notices guessing at a cause.
  it('reads `data.details` from the wire error', () => {
    expect(
      errorDetails({
        message: 'Internal error',
        data: { details: 'stored log is corrupt: first frame is not exactly one header line' },
      }),
    ).toBe('stored log is corrupt: first frame is not exactly one header line');
  });

  it('accepts a plain string payload, and invents nothing when absent', () => {
    expect(errorDetails({ data: 'the store is read-only' })).toBe('the store is read-only');
    expect(errorDetails({ data: { irrelevant: 1 } })).toBeUndefined();
    expect(errorDetails(new Error('Internal error'))).toBeUndefined();
  });

  it('carries the detail on the error the bridge sees', () => {
    const err = new AcpError('Internal error', -32603, 'stored log is corrupt');
    expect(err.details).toBe('stored log is corrupt');
    expect(err.message).toBe('Internal error');
  });
});
